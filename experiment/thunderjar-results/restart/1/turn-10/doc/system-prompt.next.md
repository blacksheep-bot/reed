You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "exp" at /tmp/claude-0/s/794509531196/scratchpad/tj/runs/c36de723/sessions/exp.

- The user's answer lives as fragment files in /tmp/claude-0/s/794509531196/scratchpad/tj/runs/c36de723/sessions/exp/fragments/reply/, one
  `##` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- /tmp/claude-0/s/794509531196/scratchpad/tj/runs/c36de723/sessions/exp/fragments/notes/ works the same way and is for you. Keep sources,
  assumptions and anything the next session needs, one topic per fragment.
  Your context is cleared after every reply; anything not in a fragment is
  lost.
- Your chat reply is one line saying what changed. Never put the answer in
  chat.

Every fragment follows, as of the start of this turn. They are NOT in
document order (long-unchanged fragments come first); the document order is
listed at the end.

--- fragments/reply/01-overview.md ---
# How a thunderjar run works

## Overview: from `thunderjar run <test case>` to recorded results

`thunderjar run` is a pipeline in four stages. It resolves the test case, builds the images, runs the agent in a container for each run, then measures and records each one. The code is in `src/runNext/`, with helpers from `src/execution/`, `src/config/` and `src/services/`.

```mermaid
flowchart TD
  A["cli/index.ts: build services, parse argv"] --> B["runCommand (level 1): resolve test case, preflight"]
  B --> C["runTestCase (level 2): plan manifest, hooks"]
  C --> D["ensureImages: pull or build prerun images"]
  D --> E["runManifest (level 3): record execution, schedule runs"]
  E --> F["runPermutation: agent, commit, record"]
  F --> G["measure in postrun container, record again"]
  F --> H["upload queue: push postrun image"]
  E --> I["record execution complete or failed, save summary"]
```

### 1. Start-up (`src/cli/`)

- `index.ts` builds every service once: clock, env, Docker, run data store, displayer, tracer and the rest. Commands don't build their own.
  - It builds two Docker services. `hostDocker` is this machine. `runtimeDocker` is where containers run, which is the config's `runtime` or else the host.
  - The run data store opens lazily.
- `program.ts` is the Commander program. Its `preAction` hook sets up the diagnostic log, by default `.thunderjar/logs/<time>-run.log`.
- `commands/run/run.ts` turns the flags into `RunOptions`, then calls `runCommand`. The flags are `--dry-run`, `--build-only`, `--concurrency`, `--json`, `--timings`, `--iterations` and the override options.

### 2. Level 1: `runCommand`

- Starts the displayer, either interactive or JSON, and the Ctrl+C listener. It also opens a root tracing span.
- `resolveTestCase` finds the `.thunderjar` root and loads the project config. It then loads `test-cases/<name>.ts` with the overrides applied, and checks the required environment variables. `planExecution` hashes each permutation's parameters, and the task's measurements are loaded.
  - The result is a `TestCaseConfig`. All reading from the project happens here, except the files an image build needs.
- `preflight` runs unless the run is a dry run. It fails early if a build secret's variable is unset, Docker has no login for the image store's registry, or the run data store can't be used.
- The exit code is 1 if the execution failed or errored. It is 130 or 143 after Ctrl+C.

### 3. Level 2: `runTestCase`

1. `plan` is pure. It lays out a `Manifest`: a fresh ULID execution ID, one planned permutation per combination of parameters, and one planned run per permutation per iteration.
   - Each run gets an ID, a container name and a postrun image name.
   - `--dry-run` stops here, and the displayer shows the manifest.
2. The runtime's `beforeExecution` hook runs.
3. `ensureImages` does the following for each distinct image hash, with `buildConcurrency` at once:
   - it reuses the image if the runtime already has it;
   - with an image store, it pulls it from the registry if it's there;
   - otherwise it builds it, and pushes it if there's an image store.
   - A build assembles a temp context, each parameter's Dockerfile fragment in order (base image, code state, promptset, harness, initial prompt), and the `files/` folders.
   - `--build-only` stops here.
4. `runManifest` runs.
5. The `afterExecution` hook runs in `finally`, whatever happened.

### 4. Level 3: `runManifest` and the scheduler

- It records the execution as `running` in the run data store and marks every run `queued`.
- The scheduler starts one worker per concurrency slot. Runs go in manifest order.
  - A permutation's first run gets `cacheWarmupMs` (5s by default) alone, so it writes the prompt cache before its other iterations start.
  - New runs wait while the upload backlog is above the cap.
- At the end it drains the upload queue and records the execution as `complete` or `failed`.
  - It is `complete` only if every run completed, nothing was interrupted and no upload failed.
- A summary is saved to the store after each container run is recorded and once more at the end.

### 5. One run: `runPermutation`

It never throws. Failures come back as a `RunRecord` with an outcome.

1. `docker.run` starts a container from the prerun image, running the timed script `sh /thunderjar/thunderjar-run.sh`. The harness fragment wrote that script when the image was built. The agent works in `/workspace`. The timing, exit code and result file go to `/thunderjar/`.
   - Env vars and secrets are passed in by name. There is a timeout.
2. It reads the timing, the harness result file and stderr back from the container.
3. `docker.commit` makes the **postrun image**, a snapshot of exactly what the agent left behind.
4. If the agent was given env vars, it searches the postrun image's files for their values.
5. `recordContainerRun` writes the first record to the run data store. It holds the parameters, harness, model, execution timing, outcome, the extracted reply and token costs.
6. In parallel from the commit:
   - The postrun image is queued for upload when there's an image store.
   - If the agent completed and the task has measurements, it measures.
     - Each instrument runs in a throwaway container from the postrun image. Instruments that only need the recorded run don't open a container.
     - Results are stored per measurement, with the instrument and a content hash.
     - `recordContainerRun` is called again with the results filled in.
7. In `finally` the agent's container is removed.

Outcomes are `completed`, `crashed`, `timedOut` or `abandoned`. Only `completed` runs are measured. A measuring failure leaves the run `completed`, with the reason in `error`.

### Ctrl+C

Ctrl+C or SIGTERM quits at once. The execution's containers are removed and unstarted runs are recorded as `abandoned`. `afterExecution` still runs, once.

*Later sections can go deeper on instruments, the data store and the displayer.*

--- fragments/reply/02-permutations-images.md ---
## From test case to permutations and prerun images

All of this happens in `hashPermutations` (`src/execution/hashPermutations.ts`), called while the test case is resolved. Nothing is built or run yet.

### The matrix

A test case lists values for five parameters: base image, code state, prompt set, harness model pair, and initial prompt. A **permutation** is one combination of them, so the matrix is the cross product (`expandPermutations`, the last axis varying fastest). `iterations` then repeats each permutation. A harness model pair is `<harness>/<model ID>`, split at the first `/`.

### Steps

1. **Load** each parameter's declaration from `.thunderjar/parameters/`. Each is loaded once, however many permutations use it.
2. **Resolve.** A parameter's `resolve` runs once per execution, before anything is rendered. It may run host commands, such as git. Its result must be JSON-like. If any `resolve` fails, nothing is rendered.
3. **Render** each parameter's Dockerfile fragment with what it resolved to, and hash it.
4. **Join** the fragments into the permutation's prerun Dockerfile, in this order: base image, `WORKDIR /workspace`, code state, prompt set, a tag of the start commit, harness, initial prompt. The harness fragment must write `/thunderjar/thunderjar-run.sh`, or the permutation is rejected.
5. **Hash** the permutation and its image.

### What gets hashed

Hashes use SHA-256 over what a parameter outputs, never its source. Editing a comment in a declaration changes nothing.

| Hash | Input |
|---|---|
| Base image, code state, prompt set | rendered fragment, the content of every file in its `files/` folder, and for the base image its `runOptions` |
| Harness | rendered fragment (with the harness version, and a placeholder model ID), `requiredEnv`, and `files/` |
| Initial prompt | rendered fragment and `timeoutSeconds` |
| **Permutation hash** | the five parameter hashes, the model ID, and the model's settings if it has any |
| **Image hash** | the full prerun Dockerfile, with the harness rendered for the real model, plus every folder parameter's `files/` |

- `files/` is hashed as a sorted list of paths and content hashes. Symlinks are followed and the folder's own name is left out.
- The harness parameter hash uses a placeholder model ID, so the model isn't in it. The model appears in the permutation hash on its own, and in the image hash through the rendered Dockerfile.
- The image hash covers only what the image is built from. The permutation hash also covers things that affect the run but not the image, such as `runOptions` and `timeoutSeconds`, through the parameter hashes.

### What the hashes are for

- **Prerun image name and sharing.** The image is tagged `thunderjar-prerun:<first 8 hex of image hash>`. With an image store it is `<repository>:prerun-h<8 hex>`. Permutations with the same image hash share one image, and so does every later execution. `ensureImages` builds each distinct hash once. It skips the image if the runtime has it, or pulls it from the store if it's there.
- **Identity of a run's setup.** The permutation hash goes into every run record, with each parameter's name and hash. It is also in the run ID (`<execution>-<8 hex>-i<n>`), the stored postrun tag, and the scheduler's cache warm-up, which is per permutation.
- **Comparing runs.** Equal hashes mean equal setups, so runs from different executions can be compared.
- **Purge.** `purge` finds prerun images by image hash.

The execution's postrun images aren't named by the image hash. They're `thunderjar-postrun:<execution>-<permutation number>-<iteration>`.

--- fragments/reply/03-container-run.md ---
## One container run in detail

`runPermutation` (`src/runNext/runPermutation/`) starts one container from a permutation's prerun image. This section covers the agent's container, from start to postrun image. Measuring comes after.

### What the container executes

`docker run` starts the container with `--entrypoint sh`, so the image's own entrypoint is ignored. The command is a small timed wrapper (`timedRun` in `src/execution/runScript.ts`).

1. It records the start time in `/thunderjar/run.json`.
2. It deletes any old `/thunderjar/result.json`, so a result is always from this run.
3. It prints a start marker line, `thunderjar: run script started`.
4. It runs `sh /thunderjar/thunderjar-run.sh`, which the harness fragment wrote at build time. Its stderr goes to `/thunderjar/stderr.log`.
5. It rewrites `run.json` with the start time, finish time and exit code.

The wrapper always exits 0, so the agent's real exit code is only in `run.json`.

`docker run` also gets:
- `env` and `secretEnv`, passed by name (`-e NAME`), so Docker copies the value and it is never on a command line.
- The test case's `env`, passed with values (`-e NAME=value`), since it isn't secret.
- The permutation's `runOptions`.

### Timeout and start failures

- The timeout runs from when the start marker arrives on `docker run`'s output, not from `docker run`. A slow container start doesn't use up the agent's time.
- If the timeout passes, the container is stopped with `docker kill` and left in place, like one that finished.
- If the marker never arrives, or `docker run` fails first, the run is `crashed`. It is recorded with `failedToStart` and the reason. There is nothing to commit.

### What is collected

After the container stops, three files are read from it with `docker.readFile`:

| File | Used for |
|---|---|
| `/thunderjar/run.json` | The execution: start, finish, exit code, `timedOut`. If the agent was killed, the file only holds the start. The finish time is then the kill time, and the exit code is null. An invalid file fails the run. |
| `/thunderjar/result.json` | The harness result. It may be missing, and is then null. The reply and token costs are extracted from it using the harness's own functions. |
| `/thunderjar/stderr.log` | The harness's stderr, stored in shortened form. |

The outcome follows from the execution: `timedOut`, then `crashed` for a non-zero exit, otherwise `completed`.

### How the postrun image is made

`docker.commit` turns the stopped container into the image `thunderjar-postrun:<execution>-<permutation>-<iteration>`. It runs for every outcome, including a crash or timeout, but not when the container never started.

- The image holds everything the agent left: `/workspace`, plus `/thunderjar/` with `run.json`, `result.json` and `stderr.log`.
- The entrypoint and cmd are copied from the prerun image.
- **Environment variables are reset.** A plain `docker commit` would save every variable the container was given, API keys included, in the image config, which is later pushed. Instead the image gets the prerun image's own variables. Only variable names are read from the container. The test case's non-secret `env` is set back to its values.

### After the commit

1. If the agent was given env vars, the image's files are searched for their values. Only names and paths of matches are recorded, never values.
2. The run is recorded in the run data store with the execution, harness result, stderr, reply, token costs and any secrets found. The `postrunImage` it holds is the pushed name when there's an image store.
3. The image is queued for upload, and measuring starts at the same time. Both only read the image.

The container is removed in `finally`, so only the postrun image is kept. If Docker fails during any of these steps, the run is `crashed` with the reason in `error`.

--- fragments/reply/04-measurements.md ---
## Measurements: declared, executed, turned into numbers

### How they're declared

A task's measurements are the files `.thunderjar/parameters/tasks/<task>/measurements/*.ts`. Each default-exports `declareMeasurement({ instrument, config, metrics })`. The file name is the measurement's name. A file with a further dot in its name, like `isPrime.test.ts`, is a helper that comes with a measurement and is not loaded as one.

```ts
export default declareMeasurement({
  instrument: "bunTestFile",
  config: { subject: "**/isPrime.ts", test: "./isPrime.test.ts" },
  metrics: { passRate: { stat: "mean" } },
});
```

- The `instrument` is one of the built-in ones: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`. There is no plug-in route.
- `config` is checked by the instrument's `checkConfig`. Config fields that name a file shipped with the measurement (`bunTestFile`'s `test`) are resolved relative to the measurement file and must exist.
- `metrics` are one or more named numbers, each with a `stat`, an optional `score` function and an optional `better` (`higher` or `lower`).
- Loading (`config/measurements.ts`) happens in `resolveTestCase`. Any problem fails the run before anything is built. A leftover `aggregate` field is rejected.
- Each measurement gets a **content hash**. It covers the instrument, the instrument's `version`, the config and the content of its bundled files. It doesn't cover the name or the metrics.

### Where they execute

Measuring happens after the agent's container has been committed, and only for `completed` runs. See "One run".

- **The logic runs on the host.** Each instrument is a TypeScript function, `evaluate(config, ctx)`, in Thunderjar's own process.
- **The work runs in a measurement container.** It is a throwaway container started from the run's **postrun image**, so it sees exactly what the agent left. `ctx` is a thin wrapper over a shell session in it: `exec`, `readFile`, `writeFile` and `glob`. Each call is one command in the session, not a new `docker exec`, which matters on a remote runtime.
  - Nothing written there reaches the postrun image. The container is removed afterwards and never committed.
  - The run's secret variables are passed in by name, because the postrun image has them blank. Secrets are safe here for that reason.
  - Paths and commands start in the image's working directory, `/workspace` unless a later `WORKDIR` changed it.
- **One container per run, not per measurement.** `measureContainerRun` opens one container for all the measurements that need it. It runs them one after another, in declared order, so what one writes the next sees. `bunTestFile` cleans up its own `.thunderjar-measure/` folder for that reason.
- **Some need no container.** `replyMatches` is marked `usesContainer: false`. It reads only what was recorded: the reply and the harness result. It gets a context where file and command calls throw, and runs alongside the container ones.
- `skillInvoked` and `toolCalled` do use the container. They call the harness's own `collectSkillsInvoked` or `collectToolCalls` against the files the agent left there. A harness without one gives `unavailable`.
- `bunTestFile` shows the pattern. It globs for the subject, writes the bundled test file into the container, and runs `bun test` with a JUnit report. It reads the report back and returns `{ passed, total }`.
- `remeasure` uses the same code on a past run. It starts a measurement container from that run's stored postrun image, pulling it if needed, and takes the task's measurements as declared now. The agent isn't run again.

### What is stored

Each instrument returns one of three outcomes per run:

| Outcome | Meaning |
|---|---|
| `measured` | A value (`data`), whose shape belongs to the instrument. For example `bunTestFile` gives `{ passed, total }` and `shell` gives `{ exitCode, stdout, … }`. |
| `skipped` | Nothing to measure, such as no file matching the glob. It has a reason. |
| `erroredWhileMeasuring` | The instrument failed. Its message is stored. |

A throw inside an instrument is caught and stored as `erroredWhileMeasuring`. The other measurements still run. The run stays `completed`. Per measurement the store keeps the instrument, the content hash, the time measured and the outcome. **Only the raw value is stored. The metric scores aren't.**

`run` shows these values on the run's line as `<name>: <value>`.

### From stored values to numbers

Metrics are computed when results are read, from the stored values and the metrics as declared **today**. That is why you can edit a metric and see new numbers without measuring again. It is also why the content hash leaves metrics out. The code is in `execution/aggregate.ts` and `scoreOf.ts`, used by `show`.

1. **Score.** `scoreOf` turns one run's value into a score for one metric. It uses the metric's own `score` function, or the instrument's default score if it has one. The score must be a number or a boolean, matching what the `stat` combines. `bunTestFile`'s default is the pass rate, `passed / total`. `shell`'s is whether the exit code was 0.
   - `undefined` means the metric doesn't apply to that run, for example a test file with zero tests.
   - A throw, a non-finite number or the wrong type means the score failed, with a reason.
2. **Combine.** The scores of one permutation's iterations are combined by the metric's `stat`, with booleans counted as 1 and 0:
   - Boolean scores: `rate` (mean) or `count` (sum).
   - Number scores: `mean`, `median`, `min`, `max` or `sum`.
   - A `stat` that doesn't fit the score's kind is rejected at load time when the default score is used.
3. **Leave out, never zero-fill.** An iteration is left out of a measurement's metrics if its measure was `skipped`, `erroredWhileMeasuring`, never taken, or **stale** (its content hash differs from today's). It is left out of a single metric if the score doesn't apply or failed. Each of these is counted, with the reason, and listed in `show`. A recorded measure for a measurement the task no longer declares is ignored.

### What you see in `show`

- **Per execution:** one row per permutation, with `runs` (`iterations done/planned`) and one column per metric, headed `<measurement>.<metric>`, with ↑ or ↓ from `better`.
  - `rate` shows as `passed/applicable`, such as `3/4`. `count` shows as an integer. The other stats show to one decimal place.
  - `–` means no applicable score.
  - A yellow `*` means fewer iterations contributed than ran. The left-out runs are listed below the table with why.
- **Per run:** each metric's score for that run, or `no measure`, `stale`, `not applicable` or `score failed`.
- Number colour and the `better` arrows are display only. They don't change the stored data.

--- fragments/reply/05-configuration.md ---
## Configuration: the config file, run data, environment variables

### `.thunderjar/thunderjar.config.ts`

It default-exports `declareConfig({...})` and is loaded by `loadProjectConfig` (`src/config/projectConfig.ts`) during `resolveTestCase`. Any problem fails the run before anything is built. The file is TypeScript, so it can read `Bun.env` itself to pick between setups.

```ts
export default declareConfig({
  imageStore: null,
  runDataStore: sqliteStore({ path: "./.thunderjar/.data/runs.sqlite" }),
});
```

| Field | Required | Meaning | Default |
|---|---|---|---|
| `imageStore` | yes | `{ repository, deleteCommand? }`, or `null`. With a repository, prerun and postrun images are pushed to it, using your `docker login`. `null` keeps images in the local Docker daemon. `repository` is a Docker name without a tag, e.g. `ghcr.io/acme/thunderjar-images`. `deleteCommand` is a command `purge image` runs for a registry that refuses the standard delete. | none |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | none |
| `runtime` | no | Where containers run and images build instead of the local daemon: `{ command, concurrency?, beforeExecution?, afterExecution? }`. `command` is a docker-compatible CLI, e.g. `["docker", "--context", "cloud"]`. It needs an `imageStore`, because the runtime pulls images from it. The hooks run once per execution, and get `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` and `THUNDERJAR_EXECUTION_ID`. `beforeRun` and `afterRun` are deprecated names. `runner` is rejected. | local Docker, concurrency 1 |
| `build` | no | `{ secrets?: [{ id, env }], ssh?, concurrency? }`. Each secret is passed as `docker build --secret id=<id>,env=<env>`, so a fragment can use it at build time without it entering a layer. `ssh: true` passes the host's SSH agent. `concurrency` is how many images build at once. | no secrets, no SSH, 1 |

### Where run data is stored

`openStore` (`src/cli/dataDir.ts`) picks the store in this order:

1. **`--data-dir <dir>`**: a SQLite file `runs.sqlite` in that folder, ignoring the config.
2. **`sqliteStore({ path })`**: a file. A relative path is resolved against the project folder, the one holding `.thunderjar/`, not against where you ran the command. The template's path is `./.thunderjar/.data/runs.sqlite`. SQLite creates its own tables.
3. **`postgresStore({ urlEnv })`**: a shared database. The connection URL is read from the variable named by `urlEnv`. If it's unset, the command fails with a message, and suggests `--data-dir`.
   - `schema` defaults to `thunderjar`.
   - `thunderjar db migrate` (alias `db setup`) creates the schema and tables. It uses the URL in `adminUrlEnv`, default `THUNDERJAR_DB_URL_ADMIN`. The `urlEnv` URL then only needs to select, insert and update.

The store opens lazily, so commands that don't touch run data don't need the URL. Postrun images are stored separately, in the Docker daemon, or in the `imageStore`.

Other files go under `.thunderjar/`: the diagnostic log, by default `.thunderjar/logs/<time>-<command>.log`.

### Environment variables that affect a run

Values come from the shell that runs `thunderjar`. An empty value counts as unset for the credential checks.

| Variable | Read by | Effect |
|---|---|---|
| `THUNDERJAR_DOCKER` | start-up | The docker executable for the host. Default `docker`. A config `runtime.command` replaces it for building and running containers. |
| `THUNDERJAR_CONCURRENCY` | start-up | How many containers run at once. A whole number, 1 or more. The `--concurrency` flag wins over it, and it wins over `runtime.concurrency`. Default 1. |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | start-up | How many postrun uploads may be waiting before new runs wait. A whole number, 0 or more. Default 4. |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | start-up | How many postrun images upload at once. 1 or more. Default 2. |
| `THUNDERJAR_CACHE_WARMUP_MS` | start-up | How long a permutation's first run goes alone, so it writes the prompt cache. 0 or more. Default 5000. |
| `THUNDERJAR_LOG_FILE` | `--log-file` | Where the diagnostic log goes. An empty value means the default. |
| `THUNDERJAR_LOG_LEVEL` | `--log-level` | `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace`. |
| `HONEYCOMB_API_KEY` | start-up | Turns tracing on, sending spans to the Honeycomb dataset `thunderjar`. Without it, tracing is off. |
| `HONEYCOMB_API_ENDPOINT` | start-up | Replaces `https://api.honeycomb.io`. |
| `NO_COLOR` / `FORCE_COLOR` | displayer | Non-empty `NO_COLOR` turns colour off. Non-empty `FORCE_COLOR` other than `0` turns it on. Otherwise colour is on for a terminal, unless `TERM=dumb`. |
| The variable named by `postgresStore`'s `urlEnv` | store | The Postgres URL. Required when the config uses Postgres and `--data-dir` isn't given. |
| The variable named by `adminUrlEnv` | `db migrate` | Default `THUNDERJAR_DB_URL_ADMIN`. Not read by `run`. |
| Each `build.secrets[].env` | preflight | Must be set, or `run` stops before building. Passed to `docker build` as a secret. |
| Each harness's `requiredEnv` | preflight | Must be set, or `run` stops. A `{ oneOf: [...] }` entry needs any one, and only the first set one reaches the container. Passed by name (`-e NAME`). For example `OPENROUTER_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` for `claudeCode()`. |
| Each test case `secretEnv` name | preflight | Must be set. Passed by name to the agent's container and to measurement containers. |
| A test case's `env` | the test case | Not read from the shell. Its values are written in the test case and passed to the container. |

Notes:
- After a run, the postrun image is searched for the values of the variables the agent was given. Only the names and paths of matches are recorded.
- The `docker` process inherits the environment, so Docker's own variables such as `DOCKER_HOST` or `DOCKER_CONTEXT` presumably apply too. I didn't check this.
- Not covered: `THUNDERJAR_CAPTURE*`, which only affects `thunderjar capture`, `SUPABASE_*` for `view`, and test-only switches such as `THUNDERJAR_DOCKER_TESTS`. This repo's own config also reads `THUNDERJAR_REMOTE`, `THUNDERJAR_RUN_DATA` and `THUNDERJAR_IMAGE_REPOSITORY`. Those belong to that file, not to Thunderjar.

--- fragments/reply/07-ctrl-c.md ---
## Pressing Ctrl+C in the middle of a run

There is no graceful wind-down. The first Ctrl+C (or SIGTERM) stops everything at once. The exit code is 130 for Ctrl+C and 143 for SIGTERM.

### How the signal travels

- `runCommand` starts listening for SIGINT and SIGTERM when it begins (`interrupts.listen()`), and stops in `finally`. Other commands don't listen, so Ctrl+C still ends them by default.
- A signal aborts one shared `AbortSignal`, `forceQuit` (`src/services/Interrupts/`). It aborts once. A later signal does nothing, and the first one's reason sets the exit code.
- Each level watches `forceQuit` and reacts itself. Lower levels print nothing. They write to the run state, and the displayer draws it.
- The terminal also sends the signal to the `docker` child processes, since they share Thunderjar's process group. They'd stop anyway.

### What each part does

| Where the run is | What happens |
|---|---|
| Setup, before the manifest exists, or a dry run | Exits at once with 130 or 143. There is nothing to clean up. |
| Image not yet built or pulled | The image is `skipped`. No build or pull starts. Ones in progress are cancelled. |
| Run waiting for a slot | Never starts. It is recorded `abandoned`, "before it started". |
| Agent running, not yet committed | Its container is removed. The run is `abandoned`, "running". There is no commit and no postrun image. |
| Committed, being measured | The measurement containers are killed. The run's measures aren't saved, and it is left with the error "Measuring it was cancelled". The first record, written at the commit, stays. |
| Committed, waiting for or in upload | No push starts and pushes in progress are cancelled. `drain()` returns at once. |

An abandoned run gets a record in the run data store, with `abandoned` set to `beforeStart` or `running`. `checkout` and `remeasure` refuse such a run, because it has no postrun image.

### What `runCommand` does on top

1. It marks the state as stopping and sets the error `Interrupted (SIGINT)` or `(SIGTERM)`.
2. It writes a line to stderr: `Interrupted (...): stopping execution <id>'s containers.`
3. It asks the runtime to remove every container whose name starts with the execution's prefix. This catches containers that were starting.
4. It runs the runtime's `afterExecution` hook once. A failure is printed but changes nothing.
5. It returns the exit code. It doesn't wait for the rest of `runTestCase` to finish winding down.

`runManifest` still finishes in the background. It removes containers that started too late, drains the upload queue, and records the execution as `failed`, never `complete`, because `forceQuit` was aborted. The displayer shows a final frame with the abandoned runs.

### Not checked

I didn't run it. This is from reading the code and `src/runNext/AGENTS.md`. Whether a second Ctrl+C kills the process faster isn't something I confirmed. The signal does nothing after the first, but I didn't read `Io.onStop`.

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

--- fragments/reply/06-remote-runtimes.md ---
## Remote runtimes: when the containers aren't on your machine

A remote runtime is a `runtime: { command }` in `thunderjar.config.ts`, e.g. `["docker", "--context", "cloud"]`. Thunderjar itself still runs on your machine. It only changes which Docker daemon the commands go to. There is no separate remote mode: `run` sends each Docker command to the runtime.

### Two Docker services

`cli/index.ts` builds `hostDocker` (your `docker`, or `THUNDERJAR_DOCKER`) and `runtimeDocker` (the runtime's command, created with `remote: true`). Without a runtime they are the same service. The difference is the pull policy:

- A local service starts containers with `--pull never`.
- A remote one uses `--pull missing`, so the runtime fetches an image it lacks from the image store.

Only two things always use the host: `checkLogin` and `inRegistry`, which ask whether the registry has an image. Everything else goes to the runtime.

### Why an image store is required

The runtime can't see your local images, so it pulls from a registry. Config loading rejects a `runtime` with no `imageStore`. Your `docker login` must cover the registry, and the runtime must be able to reach it and log in to it too.

`thunderjar doctor` checks this before a long run. It builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime.

### What happens in a run

| Step | Where it happens |
|---|---|
| Resolve, plan, hash | Host. Nothing touches Docker. |
| `beforeExecution` hook | Host process, once. It gets `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` (the run count), so it can start and size the runtime. |
| Prerun images | Host asks the registry (`inRegistry`) and the runtime lists what it has (`imagesIn`). If the runtime has the image, nothing happens. If the registry has it, the runtime pulls it. Otherwise the runtime builds it, with the build context sent from the host and your build secrets and SSH agent, and pushes it. |
| Agent container | `docker run` on the runtime. `env` and `secretEnv` go by name, so values come from your shell and the Docker client sends them. The timeout starts at the start marker, so a slow remote start doesn't cost the agent time. A start-up wait of up to `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600) is allowed. |
| Result files, commit, secret search | Runtime (`docker cp`, `docker commit`, a search container). Files are copied back to the host to be read. |
| Postrun upload | The runtime pushes the postrun image to the image store, in the background. The run's record names the pushed name, because the local name may exist only on a runtime that's gone. |
| Measuring | One container per run on the runtime, from the postrun image. A shell session in it carries every command over one connection. That avoids paying a remote round trip per command. |
| Disk | Before and after the execution, the runtime's Docker disk usage is written to the diagnostic log. Only for a runtime, never for local Docker. |
| Data store | Host writes to it. Run data never lives on the runtime. |
| `afterExecution` hook | Host, once, in `finally`, so it can release the runtime. A failure is reported but doesn't change the result. |

On Ctrl+C the runtime's containers whose names start with the execution's prefix are removed with `docker rm --force`, then `afterExecution` runs.

### After the run

The runtime may be gone, so the record's postrun image is the registry copy.

- `checkout` goes through the configured runtime, with `--pull missing`, so it can reach a postrun image on a remote host. With no runtime it uses the local Docker, also pulling a missing image.
- `remeasure` always uses the local Docker, not the runtime, with `--pull missing`. It pulls the postrun image from the image store when your daemon lacks it.

### Settings that matter

- `runtime.concurrency` sets how many containers run at once, unless `THUNDERJAR_CONCURRENCY` or `--concurrency` is given.
- Upload backlog and concurrency (`THUNDERJAR_UPLOAD_*`) matter more here, because every postrun image crosses the network.
- A runtime that kills a stuck `docker run` leaves its stderr open: output is read for at most 5 seconds more.

--- fragments/reply/07b-run-design.md ---
## Run design

From `project-md/human-safe-space/refactor-work/architecture-plan.md`, a session-notes plan for the `run` refactor. Its items are marked **Decided**, **Suggested** or **Open**. I say which below where it matters. I didn't compare it with the code beyond the one difference noted at the end.

### The levels

Three functions, each with one job. Each takes `deps`, the services built once in `main`.

| Level | Function | Job |
|---|---|---|
| 1 | `runCommand(name, options, deps)` | Splits the options, finds the test case on disk, owns the displayer. |
| 2 | `runTestCase(config, deps, mode)` | Plans, ensures images, then hands on. |
| 3 | `runManifest(manifest, deps)` | Creates the upload queue and scheduler, runs every planned run, drains uploads. |

- **Level 1** (decided) splits the options three ways. Overrides (`--iterations`, `--harness-model`) merge into the config. Mode (`--dry-run`, `--build-only`) goes to level 2 and never enters the config. Output (`--json`) only sets the displayer's mode.
- **Level 2** (decided) calls `plan`, writes the manifest to the state, and stops there for `dry-run`. Otherwise it calls `ensureImages`, stops there for `build-only`, and then calls `runManifest`.
- **`plan`** (decided) is a pure function of the resolved config and the concurrency value. Level 2 passes the concurrency in, so `plan` never reads the environment.
- **The manifest** lists the permutations and runs, each with its hash and image. "Needs building" stays out (decided), so `plan` stays pure. `ensureImages` works out what's missing, and `--dry-run` shows needed images, not ones it would build.
- **`runPermutation`** (decided) is the per-run lifecycle: start the container, inject secrets, run the agent, wait, commit. Upload and measurement then start in parallel from the commit. It must never throw. It returns a `RunRecord`, with a crashed status on failure.
- Lower levels never print. They write to the run state, and level 1's displayer draws it, polling each second, or printing JSON on exit.

### The services

Plain dependency injection, no framework (decided). `main` is the only place that reads `process.env` or builds real adapters. It builds every service up front, which is cheap because constructing a Docker service doesn't connect.

- `env`, `clock`, `random`, `fs`, `logger`, `stdout`, `stderr`: the usual ambient things, injected.
- `state` and `displayer`: the run state store and what shows it.
- `interrupts`: abort signals for Ctrl+C.
- `runStore`: the run data store, which the plan describes as Postgres, reached from the runtime machine.
- `hostDocker` and `runtimeDocker`: two instances of one Docker interface (decided). The host is where you type the command. The runtime is where containers run. A local run points both at the same daemon. In tests both are fakes, so a test can check which one got each call.

The suggested split of Docker operations:

| Operation | Goes to |
|---|---|
| Check which images exist on the remote or registry | host |
| Build, pull, start, commit, push | runtime |

There is no separate registry service. Registry operations are methods on the Docker service (suggested).

### The scheduler

- Decided: it runs each task itself, one worker per concurrency slot. A worker starts its next run only when its current one finishes. It knows a slot is free because it is the one awaiting the task.
- Suggested: **prompt-cache grouping**. The iterations of one permutation run close together, and the first gets `cacheWarmupMs` (5 s in the plan) alone to write the cache.
- Suggested: **backpressure**. Workers wait before starting a run while `uploads.backlog()` is over `uploadBacklogCap`, because committed images waiting to push take up disk. It re-checks every `backpressurePollMs` (1 s).
- Why `runPermutation` must never throw: a throw would kill its worker, and `Promise.all` would reject early while other workers kept running containers nobody awaited.
- Open: during warm-up a worker waits for the permutation instead of taking the next ready run. That is simpler but wastes slots.

The **upload queue** (suggested) is separate, with its own concurrency limit. It has `enqueue`, `backlog` and `drain`. Uploads go through it so the run's slot frees at once.

### Interrupts in the plan

Ctrl+C is injected as `Interrupts`, with two signals: `windDown` (first Ctrl+C: finish what started, start nothing new) and `forceQuit` (second: stop everything). The scheduler listens to `windDown`. `runPermutation` listens to `windDown` until the commit and `forceQuit` after it. The upload queue listens to `forceQuit`. Abandoned runs, including ones that never started, are recorded in the run data store (decided).

**This differs from the code I read.** The plan says committed runs carry on to finish measuring and uploading after the first Ctrl+C. The "Pressing Ctrl+C" section says the code has only `forceQuit`, and the first Ctrl+C stops everything.

### Still open in the plan

- Whether a failed measurement is a run status or only a missing metric.
- What the JSON output holds: the final state, the run records, or a new result shape.
- Where the logs live: `Env` or the config.

--- fragments/reply/08-roadmap.md ---
## Roadmap: what's planned for `run`, the CLI and measurements

From `project-md/roadmap.md`. It's a loose to-do list, and the emoji markers (‼️, 🍳, 😴, 👐, 🪖) aren't explained in it, so I haven't read priority into them. Some items look out of date against the code I read in the sections above. Those are marked.

### `run`

- `--max-cost`: stop starting iterations once a set amount is spent.
- Rerun only the failed iterations of an execution.
- Show image build status in the table (issue #157).
- Arbitrary runs from the command line, e.g. `thunderjar run the-test-case --harness-model="claude-code/haiku,opencode/haiku"`.
- A spend cap for a whole execution, by token cost.
- Graceful abort. After Ctrl+C a run should still save the images it already had. Section "Pressing Ctrl+C" describes today's behaviour: runs that haven't been committed are abandoned and have no image.
- Remote runs:
  - Faster pushing, which is often the bottleneck. The idea is a manifest that decides when each run happens, so not every postrun image pushes at once.
  - Using subscriptions to do runs.
  - Batch runs: several test cases in one go.

### Rest of the CLI

- Remove `--local`, and use an env var with several configurations instead.
- Purging prerun and postrun images from the local and container stores, and capture refs from local and remote.
- `checkout`: start a run's saved postrun image and get inside it. The roadmap lists it without a status, but it exists (see "Remote runtimes").
- `remeasure`: apply current measurements to past postrun images. The roadmap says "planned, not built", but it exists in the code I read (section "Measurements").
- `restore`: a run's end state as a local branch. Planned, and the roadmap wants a better name.

### Measurements

- Instruments planned:
  - Skill invoked, with per-harness configuration.
  - Tool call, the same way.
  - Conversation contains: search the agent's session logs for text.
  - Commits: a helper that lists the commits so each can be checked. The example is a red-green TDD check: commit 1 is red and only touches the test, commit 2 is green and only touches the code.
- Of these, `skillInvoked`, `toolCalled` and `commits` are already in the instrument list I read. Only "conversation contains" has no matching instrument. I didn't check how complete the built ones are.
- Related: a fake MCP server that records the calls made to it, so MCP calls can be measured.
- Docs to write: a guide to writing measurements (instrument, then metrics, then stat).

### Not in the three areas

The roadmap also covers docs (a README and getting started), skills such as `tj-interpret-results`, `tj-iterate` and `tj-remote-setup`, helper functions like `codeStateAtCommit`, real agent tests for Codex, Copilot and OpenCode, a browser view, and a network policy for run containers.

--- fragments/notes/01-sources.md ---
Overview written from: src/cli/{index,program}.ts, cli/commands/run/run.ts, src/runNext/** (AGENTS.md, runCommand, runTestCase, plan, ensureImages, runManifest, scheduler, runPermutation, hooks), execution/{runScript,measure,saveSummary,prerunBuilds,prerunDockerfile}.ts.
Not read: uploadQueue internals, Docker service, store schema/migrations, config/testCase.ts, instruments, displayer. Do not claim detail there.
Note: older src/execution/ holds helpers; runNext is what `run` uses.
Next sections planned: parameters/images, instruments, data store, displayer.
Section 02 from: execution/{hashPermutations,planExecution,images,prerunDockerfile}.ts, config/permutations.ts, runNext/plan/plan.ts, runNext/ensureImages. Grepped use of permutationHash/imageHash (purge, scheduler, run records). Not verified: how `show`/aggregate compare runs by hash (claim "comparing runs" is inferred from the hash doc comments only).
Section 03 from: runNext/runPermutation/runPermutation.ts, execution/runScript.ts, execution/containerRun.ts (parseExecution), docker/docker.ts (runContainer, commitContainer docs). Not read: scrubbedEnvChanges body, secretSearch, storedStderr (claim "shortened" inferred from name), collectReply/collectTokenCosts.
reply order: 01, 02, 03, 04-measurements.md
Section 04 from: config/measurements.ts, execution/{measure,measurementContext,aggregate,scoreOf,remeasure}.ts, instruments/{instrument,instruments,bunTestFile,shell(partial)}.ts, api/declarations.ts (measurement types), runPermutation.ts lines ~250-285, cli/commands/show/show.ts (table/metricLines), cli/format.ts showStat. Not read: other instruments' evaluate bodies (shell default score "exit code 0" inferred from its boolean defaultScore type, not read), runNext recordContainerRun, Displayer showMeasures use in `run` beyond showMeasures.ts. Noted: runNext passes replies:[reply] (single turn); remeasure uses recorded turns.
Section 05 from: config/projectConfig.ts, cli/dataDir.ts, cli/index.ts (setting(), env), cli/program.ts, db/db.ts, config/requiredEnv.ts, colour.ts, api/declarations.ts (config types). Not verified: Docker's own DOCKER_* vars inherited (stated as presumed); default logs dir; cli --image-prefix. runCommand: concurrency = flag ?? THUNDERJAR_CONCURRENCY ?? runtime ?? 1.
Section 06 from: services/Docker/Docker.ts (remote flag, host-only checkLogin/inRegistry), cli/index.ts, execution/{runtimeHooks,runtimeProbe,images,remeasure(pull missing),checkout}.ts, ensureImages, runCommand force quit, docker/docker.ts (run, shellSession, start timeout), config/projectConfig.ts runtimeProblem, uploadQueue (push via runtimeDocker). Not verified: remeasure/checkout CLI actually passes remote pull (read remeasureRuntime = local command, pull missing); docker cp behaviour on remote; show reads only the data store (not checked in code).
Section 07 from: runNext/AGENTS.md (Ctrl+C), runCommand.ts, runManifest.ts, runPermutation.ts (abandonRun, measuring), Interrupts.ts, uploadQueue, ensureImages. Not read: Io.onStop, scheduler detail. Not run.
Section 08 from: project-md/roadmap.md only (whole file). Status of checkout/remeasure/skillInvoked etc. compared with earlier sections, not re-verified in code.
Section 06 re-verified (runtime-only rewrite): fixed checkout (uses configured runtime via remoteRuntime; remeasure is local, pull missing); removed runner mention; added disk-usage log (runManifest logDiskUsage). Dropped unverified "show only reads data store". Checked: Docker.ts, cli/index.ts, projectConfig.ts, runtimeHooks, runtimeProbe, docker.ts, runManifest, checkout CLI.

--- fragments/notes/02-run-design.md ---
Section 07b (Run design) from project-md/human-safe-space/refactor-work/architecture-plan.md (whole file). Did not read interrupts.md. Plan vs code Ctrl+C difference noted from section 07.

reply order: 01-overview.md, 02-permutations-images.md, 03-container-run.md, 04-measurements.md, 05-configuration.md, 06-remote-runtimes.md, 07-ctrl-c.md, 07b-run-design.md, 08-roadmap.md
notes order: 01-sources.md, 02-run-design.md
