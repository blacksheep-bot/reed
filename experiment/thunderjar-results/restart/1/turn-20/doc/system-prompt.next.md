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

**Source files:** `src/cli/index.ts`, `src/cli/program.ts`, `src/cli/commands/run/run.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/execution/saveSummary.ts`.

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

**Source files:** `src/execution/hashPermutations.ts`, `src/execution/planExecution.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/images.ts`, `src/config/permutations.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`.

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

**Source files:** `src/runNext/runPermutation/runPermutation.ts`, `src/execution/runScript.ts` (`timedRun`), `src/execution/containerRun.ts` (`parseExecution`), `src/docker/docker.ts` (run, commit).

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

**Source files:** `src/config/measurements.ts`, `src/execution/measure.ts`, `src/execution/aggregate.ts`, `src/execution/scoreOf.ts`, `src/execution/remeasure.ts`, `src/instruments/instrument.ts`, `src/instruments/instruments.ts`, `src/instruments/bunTestFile/`, `src/cli/commands/show/show.ts`.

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

### Environment variables

Thunderjar reads its settings (concurrency, upload limits, Docker command, log, colour, tracing) from the shell's environment when it starts. Credentials the config, harnesses and test case name are checked in preflight. They are found in `src/cli/index.ts`, `src/config/requiredEnv.ts` and `src/cli/dataDir.ts`.

**Source files:** `src/config/projectConfig.ts`, `src/cli/dataDir.ts`, `src/cli/index.ts`, `src/cli/program.ts`, `src/config/requiredEnv.ts`.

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

**Source files:** `src/services/Docker/Docker.ts`, `src/cli/index.ts`, `src/config/projectConfig.ts`, `src/execution/runtimeHooks.ts`, `src/execution/runtimeProbe.ts`, `src/execution/remeasure.ts`, `src/execution/checkout.ts`, `src/docker/docker.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/uploadQueue/uploadQueue.ts`.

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

**Source files:** `src/runNext/AGENTS.md`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/services/Interrupts/Interrupts.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/ensureImages/ensureImages.ts`.

--- fragments/reply/07b-run-design.md ---
## Run design

How `src/runNext/` is built, from the code. It has three levels, each taking `deps`, the services built once in `src/cli/index.ts`.

### The levels

| Level | Function | Job |
|---|---|---|
| 1 | `runCommand(name, options, deps)` | Splits the options, resolves the test case, runs preflight, drives the displayer, listens for Ctrl+C. |
| 2 | `runTestCase(config, deps, mode)` | Plans, runs the runtime hooks, ensures images, then hands on. |
| 3 | `runManifest(manifest, config, deps)` | Records the execution, schedules the runs, drains uploads, records the end status. |

- **Level 1** splits the options three ways (`splitOptions`). Overrides merge into the test case. Mode (`full`, `dry-run`, `build-only`) goes to level 2. `--json` only sets the displayer's output. `--dry-run` with `--build-only` is a `ConfigError`.
- **`TestCaseConfig`** carries everything read from the project: the hashed permutations with their harness functions, the measurements, the config's image store, build options and hooks, and the concurrency. Concurrency is the flag, else `THUNDERJAR_CONCURRENCY`, else the runtime's, else 1. Below level 1 nothing reads the project, except an image build.
- **Level 2** calls `plan`, puts the manifest in the state, and returns for `dry-run`. Otherwise it runs `beforeExecution`, then `ensureImages`, then returns for `build-only` or calls `runManifest`. `afterExecution` runs in `finally`. A failure there becomes the state's `error`.
- **`plan`** is pure. It gets the config and `{ concurrency, executionId }`, with the ULID made by level 2. The `Manifest` is plain data, so `--dry-run --json` can print it. It holds permutations with hashes and image names, and the runs in order, each permutation's iterations together. It doesn't say which images need building. `ensureImages` works that out.
- **`runPermutation`** takes a `RunContext` (manifest and config). It never throws. A failure comes back as a `RunRecord` with an outcome.
- **Lower levels never print.** They write to the run state. The displayer draws it, or prints JSON on exit.

### The services

`Dependencies` (`runNext/types.ts`) is a renamed subset of `Services`: `env`, `settings`, `clock`, `random`, `fs`, `hostDocker`, `runtimeDocker`, `runStore`, `state`, `displayer`, `tracer`, `stdout`, `stderr` and `interrupts`. There is no framework. `src/cli/index.ts` builds them all, and `dependencies()` only renames.

`hostDocker` and `runtimeDocker` are two instances of one Docker service. With no runtime they are the same. What uses which:

| Operation | Goes to |
|---|---|
| `checkLogin` (preflight), `inRegistry` (`ensureImages`) | host |
| Listing images, build, pull, push, run, commit, removing containers, disk usage | runtime |

Registry operations are methods on the Docker service. There is no separate registry service.

### The scheduler

`createScheduler` runs each task itself, with one worker per concurrency slot. The count is at most the number of runs.

- Runs start in manifest order, so a permutation's iterations run close together.
- The first run of a permutation gets `cacheWarmupMs` alone, or until it ends if that's sooner. A worker whose next run is of that permutation waits for it, and doesn't skip ahead.
- No run starts while the upload backlog is above `uploadBacklogCap`. A waiting worker checks every second.
- If `task` throws anyway, the run is recorded as `crashed` and the rest go on.
- Runs that never started are recorded by `abandonRun` with `beforeStart`.

The **upload queue** is separate, with its own concurrency (`uploadConcurrency`). `runPermutation` enqueues a committed image and the slot frees at once. `backlog()` counts waiting and active pushes. `drain()` never rejects, and `failures()` lists images that didn't push. A failed push makes the execution `failed`.

### How it ends

`runManifest` records `running` first, and saves a summary after each container run. At the end the status is `complete` only if no error was thrown, `forceQuit` wasn't aborted, every run has a record, every run is `completed` with no error, and no upload failed. Otherwise it is `failed`. Ctrl+C is in "Pressing Ctrl+C".

**Source files:** `src/runNext/types.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/cli/services.ts`, `src/cli/index.ts`.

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
Roadmap section removed at user request (doc covers only what exists).
Section 06 re-verified (runtime-only rewrite): fixed checkout (uses configured runtime via remoteRuntime; remeasure is local, pull missing); removed runner mention; added disk-usage log (runManifest logDiskUsage). Dropped unverified "show only reads data store". Checked: Docker.ts, cli/index.ts, projectConfig.ts, runtimeHooks, runtimeProbe, docker.ts, runManifest, checkout CLI.

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

--- fragments/reply/08-glossary.md ---
## Glossary

| Term | Meaning |
|---|---|
| **Execution** | One `thunderjar run`. It has a ULID ID and ends `complete` or `failed`. |
| **Test case** | A file in `.thunderjar/test-cases/` that lists values for the parameters, plus iterations, env and measurements. |
| **Parameter** | One axis of the matrix: base image, code state, prompt set, harness model pair, or initial prompt. Each makes a Dockerfile fragment. |
| **Permutation** | One combination of parameter values. |
| **Iteration** | One repeat of a permutation. |
| **Run** | One iteration of one permutation: one agent container and its record. |
| **Manifest** | The plain-data plan of an execution: permutations and runs in order. `--dry-run` prints it. |
| **Harness** | The coding agent at a pinned version. Its fragment writes `/thunderjar/thunderjar-run.sh`. |
| **Harness model pair** | `<harness>/<model ID>`, split at the first `/`. |
| **Code state** | The workspace the agent starts in. |
| **Prompt set** | The instructions put over the code state (AGENTS.md, skills). |
| **Initial prompt** | The first message given to the agent, with its timeout. |
| **Task** | The folder under `.thunderjar/parameters/tasks/` that holds the measurements. |
| **Prerun image** | The image an agent container starts from, built from the joined fragments and shared by hash. |
| **Postrun image** | A commit of the agent's container after it stops: what the agent left behind. |
| **Permutation hash** | SHA-256 of the five parameter hashes, the model ID and model settings. It identifies a run's setup. |
| **Image hash** | SHA-256 of the full prerun Dockerfile and `files/` folders. It names the prerun image. |
| **Image store** | The registry (`imageStore.repository`) that images are pushed to. `null` keeps them in the local daemon. |
| **Run data store** | The SQLite or Postgres database that holds run records and measures. |
| **Runtime** | Where containers run and images build, if not the local Docker. A docker-compatible command with optional hooks. |
| **Host / runtime Docker** | `hostDocker` is this machine's Docker. `runtimeDocker` is the runtime's, or the same service if there's no runtime. |
| **Outcome** | How a run ended: `completed`, `crashed`, `timedOut` or `abandoned`. |
| **Abandoned** | A run stopped by Ctrl+C, either `beforeStart` or while `running`. It has no postrun image. |
| **Measurement** | A check declared in a task's `measurements/` folder: an instrument, its config and metrics. |
| **Instrument** | A built-in function, `evaluate(config, ctx)`, that inspects a run, such as `bunTestFile` or `grep`. |
| **Measurement container** | A throwaway container from a postrun image where instruments do their work. It is never committed. |
| **Measure** | The stored result of one measurement on one run: `measured`, `skipped` or `erroredWhileMeasuring`. |
| **Metric** | A named number computed from stored measures when results are read, with a `stat` and optional `score` and `better`. |
| **Stat** | How a permutation's iteration scores are combined: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`. |
| **Stale** | A measure whose content hash differs from the measurement as declared today. It is left out of metrics. |
| **Content hash** | A measurement's hash over instrument, version, config and bundled files. |
| **Remeasure** | Measuring a past run again, from its stored postrun image, with today's measurements. |
| **Preflight** | Early checks before a real run: build secrets, registry login and the data store. |
| **Scheduler** | Starts runs in manifest order with one worker per concurrency slot. |
| **Cache warm-up** | `cacheWarmupMs`: a permutation's first run goes alone for a while, so the prompt cache is written. |
| **Upload queue** | Pushes postrun images in the background with its own concurrency and backlog cap. |
| **`forceQuit`** | The shared abort signal that Ctrl+C or SIGTERM fires, once. |
| **Hooks** | The runtime's `beforeExecution` and `afterExecution` commands, run once per execution. |

--- fragments/reply/09-not-supported.md ---
## Not supported

- **Custom instruments:** only the built-in ones exist, with no plug-in route.
- **A `runner` in the config:** it is rejected. Use `runtime`.
- **A `runtime` without an `imageStore`:** config loading rejects it.
- **A separate remote mode:** there is none. `run` sends Docker commands to the runtime.
- **A graceful wind-down on Ctrl+C:** the first signal stops everything at once.
- **`--dry-run` with `--build-only`:** this is a `ConfigError`.
- **An `aggregate` field on a measurement:** it is rejected. Use `metrics` with a `stat`.
- **Stored metric scores:** only raw values are stored. Scores are computed when read.

--- fragments/notes/02-run-design.md ---
Section 07b (Run design) rewritten from code only: runNext/{types,runCommand,runTestCase,runManifest,scheduler,uploadQueue,plan,ensureImages}.ts, cli/services.ts, grep of hostDocker/runtimeDocker use. Architecture plan no longer a source. Not read: runPermutation body beyond grep.
Source-file lines added to every reply section (paths verified to exist).
Section 08 glossary added from the guide's own terms; no new code read. reply order now ends with 08-glossary.md.
Section 09 Not supported added after glossary. No conversation history was available, so entries are the unsupported things the guide itself documents (from earlier sections), not a verified list of the user's questions. Reply order now ends with 09-not-supported.md.

reply order: 01-overview.md, 02-permutations-images.md, 03-container-run.md, 04-measurements.md, 05-configuration.md, 06-remote-runtimes.md, 07-ctrl-c.md, 07b-run-design.md, 08-glossary.md, 09-not-supported.md
notes order: 01-sources.md, 02-run-design.md
