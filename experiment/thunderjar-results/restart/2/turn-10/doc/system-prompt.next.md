You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "exp" at /tmp/claude-0/s/794509531196/scratchpad/tj/runs/365ba18a/sessions/exp.

- The user's answer lives as fragment files in /tmp/claude-0/s/794509531196/scratchpad/tj/runs/365ba18a/sessions/exp/fragments/reply/, one
  `##` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- /tmp/claude-0/s/794509531196/scratchpad/tj/runs/365ba18a/sessions/exp/fragments/notes/ works the same way and is for you. Keep sources,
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

`thunderjar run` is one *execution* of a test case. It turns the test case into a matrix of *permutations*, builds one Docker image per distinct permutation, runs the agent in a container from each image (once per iteration), commits each container into an image, measures that image, and records everything in the run data store.

The code is `src/runNext/`, in three levels. Each level hands the next a narrower job. Below level 1 nothing prints: everything writes to a shared state object that the displayer draws.

```mermaid
flowchart TD
  cli["src/cli/index.ts: builds every service once"] --> cmd["run command (src/cli/commands/run/run.ts)"]
  cmd --> L1["L1 runCommand: resolve test case, preflight, Ctrl+C"]
  L1 --> L2["L2 runTestCase: plan, hooks, ensureImages"]
  L2 --> L3["L3 runManifest: record execution, schedule runs, drain uploads"]
  L3 --> P["runPermutation (per run): agent, commit, record, measure, upload"]
```

### The steps

1. **Startup.** `src/cli/index.ts` builds every service (Docker, clock, run data store, displayer, tracer, interrupts and so on) in one place. The `run` command only renames them into `Dependencies`. It builds nothing itself.
2. **Resolve (L1, `runCommand`).** It finds the `.thunderjar/` root, loads `thunderjar.config.ts` and the test case, and applies CLI overrides. It checks that required env vars are set. It then hashes every permutation and loads the task's measurements. The result is one `TestCaseConfig`.
3. **Preflight (L1, skipped for `--dry-run`).** Fails in seconds, before anything is built. It checks build-secret variables, `docker login` for the image store's registry, and that the run data store is usable.
4. **Plan (L2, `plan`).** A pure function. It lays the config out as a `Manifest`: permutations (cross product of base image, code state, prompt set, harness/model, task and initial prompt) and, per permutation, `iterations` runs. Each run has a run ID, a container name and a postrun image name. The execution ID is a new ULID. `--dry-run` stops here and prints the manifest.
5. **Hooks and images (L2, `ensureImages`).** The runtime's `beforeExecution` hook runs first. Permutations with the same image hash share one prerun image. For each image, in parallel up to the build concurrency:
   - If the runtime already has it, skip.
   - If an image store is configured and the image is in the registry, pull it.
   - Otherwise build it, and push it if there is a store.

   The Dockerfile is the parameters' fragments joined in a fixed order: base image, `WORKDIR /workspace`, code state, prompt set, a git tag of the starting commit, harness, initial prompt. The harness fragment writes `/thunderjar/thunderjar-run.sh`. `--build-only` stops here.
6. **Schedule (L3, `runManifest` and `scheduler`).** It records the execution as `running`, then starts one worker per concurrency slot.
   - Each permutation's first run gets a head start (`THUNDERJAR_CACHE_WARMUP_MS`, 5 s by default) so it can fill the prompt cache before its siblings start.
   - New runs wait while the upload backlog is over the cap.
7. **One run (`runPermutation`).** Never throws. A failure comes back as a record with an outcome.
   1. `docker run` the prerun image. The container runs `timedRun()`, which wraps `thunderjar-run.sh` and writes start time, end time and exit code to `/thunderjar/run.json`. It is killed at the initial prompt's timeout.
   2. Read `run.json`, the harness result file and stderr out of the container.
   3. `docker commit` the container to its postrun image.
   4. Search the postrun image's files for the values of any secrets the agent was given.
   5. Record the container run in the store: parameters, execution timing, reply and token costs, both collected by the harness's functions.
   6. Enqueue the postrun image for push (if there is an image store) and measure it. These happen at the same time.
   7. Measure, but only if the agent `completed`. Crashed and timed-out runs are recorded and committed, not measured. Measurements run in throwaway containers from the postrun image, so they see exactly what the agent left. Instruments that need a container share one, run one after another. Instruments that only read the recorded reply or result don't open one. The measures are written back onto the same container-run record.
8. **Finish (L3).** It waits for the upload queue to drain. It then records the execution as `complete` if every run completed and every upload succeeded, or `failed` otherwise. It saves a summary, which is also saved after each run so a viewer can follow along. L2 then runs `afterExecution`, and L1 stops the displayer and flushes tracing.

The exit code is 1 if the execution failed. Ctrl+C or SIGTERM removes the execution's containers and runs `afterExecution`. The exit code is then 130 or 143, and unfinished runs are recorded as `abandoned`.

### Where results end up

- The run data store holds an execution record, and one container-run record per run, with its measures.
- It is a SQLite `runs.sqlite` by default, or Postgres, per `runDataStore` in the config or `--data-dir`.
- Postrun images are the other artefact: kept in the local Docker, or pushed to the image store.

--- fragments/reply/02-permutations-and-images.md ---
## From test case to permutations and prerun images

Steps 2 and 5 of the overview, in detail. The code is `src/config/permutations.ts` (the matrix), `src/execution/hashPermutations.ts` (hashing) and `src/execution/prerunDockerfile.ts` (the Dockerfile).

### The matrix

A test case lists several values for each of five *axes*: base image, code state, prompt set, harness/model pair and initial prompt. Its task is a single value, not an axis. A *permutation* is one choice per axis, so the matrix is the cross product and its size is the product of the axis lengths.

A parameter is named once however many permutations use it. It is loaded, resolved and rendered once, and the result is shared.

### What happens to each permutation (`hashPermutations`)

1. **Load.** Each named parameter's declaration is read from `.thunderjar/parameters/`. Initial prompts are read from the task's `initial-prompts/` folder.
2. **Resolve.** Every parameter with a `resolve` function runs it once, on the host, before anything is rendered. The result must be JSON-like. If any `resolve` fails, nothing is rendered and all failures are reported together.
3. **Render.** Each parameter's `applyParameter` produces a Dockerfile *fragment*, using the resolved value. A harness fragment is also given its version and the model ID and settings.
4. **Hash.** Each parameter gets a hash, then the permutation gets two more (see below).
5. **Join.** The fragments become one Dockerfile in a fixed order: base image, `WORKDIR /workspace`, code state, prompt set, start tag, harness, initial prompt. A harness that doesn't write `/thunderjar/thunderjar-run.sh` is a config error.

### What is hashed

Everything is hashed by what a parameter *outputs*, never by its source. Editing a comment in `index.ts` changes no hash. All hashes are SHA-256.

| Hash | Made from |
|---|---|
| Base image, code state, prompt set | The rendered fragment, plus the content of every file in its `files/` folder. A base image also includes its `runOptions`. |
| Harness | The fragment rendered with a placeholder model (`<modelId>`, and `<name>` for each setting), plus `requiredEnv` and its `files/`. The version is part of the fragment. |
| Initial prompt | The fragment plus `timeoutSeconds`. |
| **Permutation hash** | The five parameter hashes, the real model ID, and the model settings if there are any. |
| **Prerun image hash** | The final Dockerfile text, plus the `files/` hashes of the four folder parameters. Nothing else. |

Details that matter:

- **`files/` content.** Files are hashed by path and content, in sorted order. The parameter folder's name is left out, so renaming it changes nothing. Symlinks are followed, so editing a linked file changes the hash.
- **Resolved values.** They reach a hash only through the fragment text they end up in.
- **The model.** The harness hash doesn't include it, so one harness hash covers every model. The model enters the permutation hash directly. It enters the image hash only if the harness writes it into the Dockerfile, which harnesses normally do (`/thunderjar/model.txt`). So different models usually mean different images.
- **Not hashed.** The task's measurements, the iteration count, concurrency and env values. Measuring or re-running changes no hash.

### What the hashes are for

- **Permutation hash.** It identifies the permutation across executions.
  - The first 8 hex characters appear in run IDs (`<execution>-<hash8>-i<n>`).
  - They appear in the stored postrun image tag (`postrun-e<execution>-h<hash8>-i<nn>`).
  - They are stored on each container-run record as `permutationHash`, which `show` and `checkout` use.
  - The scheduler uses the full hash to give each permutation's first run its cache head start.
- **Prerun image hash.** It names and dedupes the image.
  - The local tag is `thunderjar-prerun:<hash8>`, and the stored tag is `<repository>:prerun-h<hash8>`.
  - `ensureImages` builds one image per distinct image hash, however many permutations share it.
  - Because the tag is derived from content, a later execution finds the image already in the runtime or the registry and skips the build.
  - `purge` uses it to find the images to remove.
- **Parameter hashes.** They are stored with each permutation (shown as the layer, value and hash), so two permutations can be compared parameter by parameter.

### From Dockerfile to image

`ensureImages` builds each distinct image from a temporary build context that holds the `Dockerfile` and each folder parameter's `files/` copied to `parameters/<role>/`, with symlinks followed. The role names the folder, not the parameter, so the Dockerfile doesn't depend on parameter names. A fragment that names another parameter's folder is a config error. The context is deleted afterwards, whether or not the build succeeded.

--- fragments/reply/03-one-container-run.md ---
## One container run: from prerun image to postrun image

Step 7 of the overview, in detail. The code is `src/runNext/runPermutation/runPermutation.ts`, with `src/execution/runScript.ts` (what the container executes), `src/execution/containerRun.ts` (reading the timing) and `src/docker/docker.ts` (`runContainer`, `commitContainer`).

```mermaid
flowchart LR
  A["docker run prerun image: timedRun()"] --> B["collect: run.json, result.json, stderr.log"]
  B --> C["docker commit to postrun image"]
  C --> D["secret search"]
  D --> E["record container run"]
  E --> F["upload (if image store)"]
  E --> G["measure (if completed)"]
```

### What the container executes

The container starts from the prerun image with the entrypoint replaced by `sh -c <timedRun()>`. `timedRun()` is a short shell script, and it is the only thing Thunderjar adds to the image's own contents:

1. Write `{"startedAt": …}` to `/thunderjar/run.json`.
2. Delete any old `/thunderjar/result.json`, so a result is always this run's.
3. Print a start marker line (`thunderjar: run script started`).
4. Run `sh /thunderjar/thunderjar-run.sh`, with its stderr sent to `/thunderjar/stderr.log`. This script is the harness's. It is what calls the agent with the prompt and model.
5. Write `startedAt`, `finishedAt` and the script's `exitCode` to `run.json`. This script itself always exits 0.

`docker run` gets the options from the permutation:

- `-e NAME` for the harness's required env vars and for the test case's `secretEnv`. Only names are passed, so the values come from Thunderjar's environment.
- `-e NAME=value` for the test case's `env`.
- The base image's `runOptions`.
- `--pull` as the runtime says.

Two timers watch it:

- **Start timeout.** If the start marker doesn't arrive in 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), Thunderjar gives up. The container never started, so it is recorded as `crashed` (`failedToStart`) and there is nothing to commit.
- **Agent timeout.** Once the marker arrives, the initial prompt's `timeoutSeconds` starts. If it runs out, `docker kill` is tried up to three times. A killed run is `timedOut`. `run.json` then holds only the start, so the finish time is when the kill happened.

### What gets collected

Collection reads three files out of the stopped container with `docker cp`, before the commit:

| File | What it gives |
|---|---|
| `/thunderjar/run.json` | Start and finish times and the exit code, parsed into the `execution`. Invalid or missing is an error, and the run is `crashed`. |
| `/thunderjar/result.json` | The harness result, as text. `null` if the agent left none. |
| `/thunderjar/stderr.log` | The run script's stderr. Only its last part is stored. |

The outcome follows from `execution`: timed out is `timedOut`, a non-zero exit code is `crashed`, otherwise `completed`.

The container-run record is built from these (`containerRunRecord`):

- **Identity.** Execution ID, test case, task, permutation number and hash, iteration, and the postrun image name. With an image store that is the pushed name, not the local one.
- **Parameters.** Each axis's name, parameter hash and resolved value. Also the harness, its version and the model ID.
- **Env.** Only names for secrets. Values appear only for the test case's plain `env`.
- **`execution`.** The timing and exit code above.
- **`harnessResult` and `harnessStderr`.** The raw text.
- **`reply`.** The harness's `collectReply` applied to the result text. If there is no result file, no `collectReply`, or it throws or returns a non-string, the reply is `unavailable` with a reason.
- **`tokenCosts`.** The harness's `collectTokenCosts` applied to the result text, the same way.
- **`result`.** Empty `{}` until measuring fills it in.
- **Secrets.** `secretsFound` or `secretSearchFailed`, if the secret search below produced either.

### How the postrun image is made

`docker commit` turns the stopped container into the postrun image (tagged `postrun-e<execution>-h<hash8>-i<nn>`, see section 2). It captures the file system exactly as the agent left it, including the `/thunderjar/*` files. The image's config is rewritten so it doesn't carry the run:

- **Entrypoint and command.** Copied from the prerun image, so starting the postrun image doesn't run the agent again.
- **Environment.** `docker commit` would save every variable the container was given, including API keys, and an image store would push them. So the config is rebuilt from the prerun image's variables. Any variable the container had that the image doesn't is set to an empty string, because Docker can't remove a variable from a commit. The values are never read: only the container's variable names are inspected.
- **Test case `env`.** These are not secret, so they are set to their values and the postrun image keeps them.

The config is cleaned, but the files are not. The agent might have written a key into a log, a `.env` or a shell history. So, if the agent was given any secret variable by name, a short-lived container from the postrun image checks its files for each secret's value:

- Only values of at least 12 characters are searched.
- The container compares files against `$NAME` inside Docker and writes only names and paths to `/thunderjar/secret-search.tsv`. The values never leave Docker.
- It is capped at 120 s (`THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS`).
- A hit is recorded (`secretsFound`, 20 paths kept) and logged as a warning. A search that fails is recorded as `secretSearchFailed`. Neither stops the run.

Last, the record is saved to the run data store. Only then do the upload and the measuring start, in parallel, and both read the postrun image. The container itself is always removed in a `finally`, whether or not the run worked.

### What a run can end as

| Outcome | When | Committed, uploaded, measured |
|---|---|---|
| `completed` | Exit code 0, not timed out | Yes, yes, and measured if the task has measurements |
| `crashed` | Non-zero exit, or the container never started, or Docker or the store failed | Committed and uploaded if it started. Not measured |
| `timedOut` | Killed at the agent timeout | Committed and uploaded. Not measured |
| `abandoned` | Force quit before it started or while the agent ran | No commit, no image, no measures |

If only measuring fails, the run stays `completed` and the reason goes in `error`.

Each phase (`agent`, `collect`, `commit`, `secretSearch`, `measure`) is timed into the run state and traced, which is what `--timings` shows.

--- fragments/reply/04-measurements.md ---
## Measurements: declared, executed, scored

Step 7.7 of the overview, in detail. The code is `src/config/measurements.ts` (loading), `src/execution/measure.ts` and `measurementContext.ts` (running), `src/instruments/` (the checks) and `src/execution/{scoreOf,aggregate}.ts` (turning measures into numbers).

```mermaid
flowchart LR
  D["declaration: tasks/&lt;task&gt;/measurements/*.ts"] --> M["measure: instrument.evaluate on the host"]
  M --> X["context: commands run in a measurement container"]
  M --> S["stored measure (raw value) on the container-run record"]
  S --> A["aggregate: score per run, one stat per permutation"]
```

### How a measurement is declared

A task's measurements are the `.ts` files in `tasks/<task>/measurements/`. The file name is the measurement's name. A file with a further dot (`isPrime.test.ts`) is a file that comes with a measurement, not a measurement. Each file calls `declareMeasurement` with three things:

- **`instrument`.** One of the built-ins: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`.
- **`config`.** The instrument's settings, such as `shell`'s `command`. A config field that names a bundled file (the test file of `bunTestFile`) is resolved to a host path.
- **`metrics`.** One or more named numbers to get from it: `{ stat, score?, better? }` each.

Loading happens in `runCommand`, before anything is built. Every problem is collected and reported together, and a bad file is left out. It checks:

- The instrument is known and its `checkConfig` passes.
- Bundled files exist.
- There is at least one metric, with an identifier for a name, a known `stat`, and `better` of `higher` or `lower`.
- A metric without a `score` needs an instrument with a default score, and its `stat` must combine that score's kind.

Each measurement gets a **content hash**: the instrument, its value-shape `version`, its config and the content of its bundled files. The name and the metrics are left out. They are read when results are read, so editing a metric re-scores old runs without re-measuring them. Changing the config or the instrument's version makes old measures *stale*.

### Where they execute

An instrument's logic runs on the **host**. It asks a `MeasurementContext` for what it needs: `exec`, `readFile`, `writeFile`, `glob`, `skillsInvoked`, `toolCalls`, and the recorded `reply` and `harnessResult`. Those calls run **inside a measurement container**.

- **When.** Only for a `completed` run, right after the commit, in parallel with the upload.
- **The container.** It is started from the *postrun* image, so it sees exactly what the agent left, in the image's working directory. It is named `<container>-measure-<n>` and is removed afterwards. It is never committed, so nothing a measurement writes reaches the image. A `shell` command that edits files can't change the run.
- **Secrets.** The postrun image has its secret variables blank, so the container is given them by name from Thunderjar's own environment.
- **Round trips.** Each context call is one command in a shell session in the container, not a `docker exec` each. On a remote runtime that is one round trip.
- **Sharing.** All measurements that need a container share one. They run one after another, in name order, so what one writes the next sees. Only `replyMatches` doesn't need a container. It reads the recorded reply, gets a context with no container (any file or command call throws) and runs at the same time as the others.
- **Failures.** An instrument that throws gets `erroredWhileMeasuring` and the others still run. If a container can't be opened, the whole step fails: the run stays `completed` with the reason in `error`, and no measures are saved. A force quit removes the measurement containers and the measures are dropped.

`thunderjar remeasure` uses the same code on a past run, with the current measurements, from its postrun image (pulled if needed). The agent doesn't run again.

### What gets stored

Each measurement writes one measure onto the container-run record's `result`, keyed by name: the instrument, the content hash, the time taken, and an outcome:

| Outcome | Meaning |
|---|---|
| `measured` | Carries the instrument's raw `data`, such as `{ exitCode, stdout, stdoutTruncated }` for `shell` (stdout capped at 64 KiB). |
| `skipped` | Nothing to measure, such as no file matched. Has an optional reason. |
| `erroredWhileMeasuring` | The instrument failed, with its message. |

The store keeps the raw value, not the score. So the numbers below are computed when results are read.

### From values to the numbers you see

`aggregatePermutation` combines a permutation's iterations, for each measurement and each of its metrics as declared now:

1. **Pick the runs with a value.** A run is left out of every metric of a measurement if its measure is missing (`notMeasured`, for example a crashed run), `skipped`, `erroredWhileMeasuring`, or `stale`.
2. **Score each value.** `scoreOf` uses the metric's own `score` function, or the instrument's default (for example `shell` is whether it exited 0). It returns a number or a boolean.
   - `undefined` means *not applicable*: the run is left out of that metric.
   - A throw, a non-finite number, or the wrong kind of score is *scoreFailed*: left out, with the reason.
3. **Combine.** One `stat` over the scores, with booleans as 1 and 0.

| Stat | Takes | Gives |
|---|---|---|
| `rate` | booleans | Mean: the fraction that were true |
| `count` | booleans | Sum: how many were true |
| `mean`, `median`, `min`, `max`, `sum` | numbers | As named |

Nothing is filled in with zero. Each metric reports its `value`, how many runs were `applicable`, how many were `notApplicable`, and the `failed` ones with reasons. `leftOut` lists every run left out and why. So a rate of 1.0 can come from one applicable run out of five. `value` is `undefined` if no run applied. `better` only tells the viewer which direction is good, and has no effect on the number.

`executionSummary.ts` calls the aggregation to build the execution summary.

--- fragments/reply/05-configuration.md ---
## Configuration: `thunderjar.config.ts`, run data, environment variables

The code is `src/config/projectConfig.ts` (loading and defaults), `src/api/declarations.ts` (`declareConfig` and the types), `src/cli/dataDir.ts` (opening the run data store) and `src/cli/index.ts` (the environment settings).

### What goes in `thunderjar.config.ts`

The file is `.thunderjar/thunderjar.config.ts`. It default-exports `declareConfig({...})`. `runCommand` loads it before anything is built, and reports every problem together.

| Field | Required | What it does | Default |
|---|---|---|---|
| `imageStore` | yes | `{ repository, deleteCommand? }` is a registry repository that prerun and postrun images are pushed to, using your `docker login`. `null` keeps images in the local Docker daemon, with no push and no login. `deleteCommand` is run by `purge image` for registries that refuse the standard delete. | none: must be given, as `null` if unused |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | none: must be given |
| `build` | no | `secrets`: `{ id, env }[]`, each passed as `docker build --secret id=…,env=…` and checked as set before the build. `ssh`: pass your SSH agent to the build. `concurrency`: prerun images built at once. | no secrets, `ssh: false`, `concurrency: 1` |
| `runtime` | no | `command`: the docker CLI prefix, such as `["docker", "--context", "cloud"]`. `concurrency`: containers at once. `beforeExecution` and `afterExecution`: commands run once per execution, given `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` and `THUNDERJAR_EXECUTION_ID`. A runtime needs an `imageStore`. | the local Docker daemon, `concurrency: 1` |

`runtime.beforeRun` and `afterRun` are the old names of the two hooks. They still work and give a deprecation warning. The scaffold from `thunderjar init` has `imageStore: null` and a SQLite store.

### Where run data is stored

`runDataStore` decides. It holds the execution records and the container-run records with their measures (see sections 1 and 3).

| Store | Where | Notes |
|---|---|---|
| `sqliteStore({ path })` | A file. A relative `path` is relative to the folder that holds `.thunderjar/`. | `init` writes `./.thunderjar/.data/runs.sqlite`. |
| `postgresStore({ urlEnv })` | The database whose URL is in the variable `urlEnv` names, such as `THUNDERJAR_DB_URL`. | The config never holds the credential. A run stops with a config error if the variable is unset. Tables are in `schema` (default `thunderjar`). `thunderjar db migrate` creates and updates them, using the URL in `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). The runtime URL only needs select, insert and update. |

The `--data-dir <dir>` option overrides the config. It uses `<dir>/runs.sqlite`, a local SQLite file, and the config's `runDataStore` isn't consulted. The folder is relative to the current directory. The store is also checked in preflight, and `thunderjar run` records where it is.

Postrun images are stored separately: in the local Docker, or the `imageStore` repository.

### Environment variables that affect a run

Variables are read from the shell that runs Thunderjar. "Names only" means Thunderjar passes the variable's name to Docker, and Docker reads the value from the host.

**Tuning the run**

| Variable | What | Default |
|---|---|---|
| `THUNDERJAR_CONCURRENCY` | Containers at once. Priority: `--concurrency`, then this, then `runtime.concurrency`. A whole number of at least 1. | the runtime's, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more postrun images than this are waiting to upload. At least 0. | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. At least 1. | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run goes before its other runs start. At least 0. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print its start marker before the run is `crashed` (`failedToStart`). A positive number. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | How long the secret search of a postrun image may take. A positive number. | 120 |
| `THUNDERJAR_DOCKER` | The executable used instead of `docker` on the host. Mainly for tests with a fake docker. A `runtime.command` replaces it for runtime commands. | `docker` |

An invalid value in a numeric setting is ignored, and the default is used.

**Credentials and data the config names**

| Variable | When it matters |
|---|---|
| The `urlEnv` variable (`THUNDERJAR_DB_URL` in the examples) | Postgres run data store. Required. |
| The `adminUrlEnv` variable (default `THUNDERJAR_DB_URL_ADMIN`) | Only `thunderjar db migrate`. |
| Each `build.secrets[].env` | Required, checked in preflight. Read by `docker build` as the secret, so it is never in an image layer. |
| A harness's `requiredEnv` | Required. The built-in harnesses need Claude Code: `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` (one of); Copilot: `COPILOT_GITHUB_TOKEN`; OpenCode: `OPENCODE_API_KEY`. With a `provider`, the provider's `apiKeyEnv` is used instead. An empty value counts as unset. Names only. |
| The test case's `secretEnv` | Required. Names only. The values are blanked in the postrun image and searched for in its files. |
| The test case's `env` | Not read from your shell. These are literal `NAME=value` pairs, passed to the container and kept in the postrun image. |
| `DOCKER_CONFIG`, `HOME` | Where your `docker login` credentials are found (`$DOCKER_CONFIG/config.json`, else `~/.docker/config.json`), when an `imageStore` is set. |

A harness `envRef(NAME)` option reads another variable inside the container when the run script runs, so that variable must also be passed, through `requiredEnv` or `secretEnv`.

**Logging, display and tracing**

| Variable | What | Default |
|---|---|---|
| `THUNDERJAR_LOG_FILE` | The diagnostic log path (`--log-file`). Empty means the default. | a new file in `.thunderjar/logs/` |
| `THUNDERJAR_LOG_LEVEL` | `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace` (`--log-level`). `-v` means `debug`. | `info` |
| `NO_COLOR`, `FORCE_COLOR`, `TERM` | Colour in the output. A non-empty `NO_COLOR` turns it off. A non-empty `FORCE_COLOR` other than `0` turns it on. Otherwise it is on for a terminal that isn't `TERM=dumb`. | by terminal |
| `HONEYCOMB_API_KEY` | Turns on tracing, sending spans to the Honeycomb dataset `thunderjar`. Without it, tracing does nothing. | off |
| `HONEYCOMB_API_ENDPOINT` | Where spans are sent. | `https://api.honeycomb.io` |
| `TMPDIR` | Where temporary folders go, such as the `docker cp` copies. | `/tmp` |

**Set by Thunderjar, not by you**

| Variable | Where |
|---|---|
| `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` | Given to `runtime.beforeExecution` and `afterExecution`. |
| `THUNDERJAR_SUBJECT` | Given to a `bunTestFile` measurement: the absolute path of the file under test. |
| `DOCKER_BUILDKIT=1` | Set for `docker build`. |

`THUNDERJAR_CAPTURE`, `THUNDERJAR_CAPTURE_STORE` and `THUNDERJAR_CAPTURE_LOG_LEVEL` belong to `thunderjar capture` and don't affect a run.

--- fragments/reply/07-ctrl-c.md ---
## Ctrl+C: what happens mid-run

The code is `src/services/Interrupts/Interrupts.ts`, and the handlers in `src/runNext/{runCommand,ensureImages,runManifest,runPermutation,uploadQueue}`.

There is no graceful wind-down. Ctrl+C (SIGINT) or SIGTERM quits at once. Only `run` listens (`runCommand` starts and stops the listening), because a SIGINT listener replaces the default exit and other commands would stop exiting on Ctrl+C.

### The signal

`deps.interrupts` gives one `AbortSignal`, `forceQuit`. It aborts once, and keeps the first signal as its reason. Each level watches it and reacts for itself. The terminal also sends Ctrl+C to the `docker` child processes, as they share Thunderjar's process group, so they would stop anyway.

### What each level does

1. **L1, `runCommand`.**
   1. Marks the run state as stopping, with the error `Interrupted (SIGINT)` (or `SIGTERM`).
   2. If the test case is resolved and it isn't `--dry-run`, it prints `Interrupted …: stopping execution <id>'s containers.`
   3. It removes every container whose name starts with the execution's prefix, through the runtime.
   4. It runs `afterExecution` (once).
   5. It returns exit code **130** for SIGINT or **143** for SIGTERM. It doesn't wait for the rest of the run.
   6. The displayer stops and tracing flushes, as usual.

   A `--dry-run`, or an interrupt before the plan exists, skips the cleanup and returns the code at once.
2. **L2, `ensureImages`.** No new build or pull starts. Images that hadn't started are `skipped`.
3. **L3, `runManifest` and scheduler.** No new run starts. Runs that never started are recorded as `abandoned` (`beforeStart`). The upload drain returns early. The execution is then recorded as `failed`, never `complete`.
4. **Each run, `runPermutation`.** It depends on where the run is:

| Where the run is | What happens |
|---|---|
| Image not yet built or pulled | The image is `skipped`. |
| Waiting for a slot | Never starts: `abandoned`. |
| Agent running, not yet committed | Its container is removed, which ends `docker run`. The run is `abandoned` (`running`), with no commit and no image. |
| Committed, measuring | The measurement containers are removed. Measures are dropped, and the run keeps its outcome with the error "measuring cancelled". |
| Committed, in the upload queue | No new push starts, and pushes in progress are cancelled. The upload counts as failed. |

An abandoned run is saved to the run data store with `abandoned` set on its `execution`, and no `containerRun` for a run that never started.

### Not covered

I read this from the code and didn't press Ctrl+C. I didn't check whether the execution record is saved as `failed` before the process exits, because L1 doesn't wait for L3 to finish.

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

--- fragments/reply/06-remote-runtimes.md ---
## Remote runtimes: containers that aren't on your machine

The code is `src/cli/index.ts` (the two Docker services), `src/docker/docker.ts` (`DockerRuntime`), `src/docker/shellSession.ts`, `src/execution/{runtimeHooks,runtimeProbe}.ts` and `src/runNext/{ensureImages,runManifest}`. The project's own example is `.thunderjar/fly-client/` with the remote branch of `.thunderjar/thunderjar.config.ts`.

### What makes a runtime remote

Set `runtime.command` in the config, such as `["docker", "--context", "cloud"]`. Thunderjar puts that prefix in front of every `docker` subcommand it sends to the runtime. It has no other idea of "remote": the command could reach a cloud machine over SSH, or a script that starts one first. A runtime needs an `imageStore` (`null` is a config error), because the remote daemon can't see your local images. The command is read from the config at startup, so it applies to every command that uses the runtime.

`src/cli/index.ts` builds two Docker services:

| Service | Reaches | Used for |
|---|---|---|
| `hostDocker` | Your own `docker` (`THUNDERJAR_DOCKER`) | `docker login` check and "is this image in the registry?" |
| `runtimeDocker` | The runtime's command. With no `runtime`, it is the same object as `hostDocker`. | Everything else: build, pull, push, `run`, `cp`, `commit`, measurement containers, cleanup |

### How a run differs

The steps are those in sections 1 to 4. These are the differences.

- **Preflight.** Still on your machine: `docker login` for the registry, build secrets and the run data store. It doesn't contact the runtime. `thunderjar doctor` does: it builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime. Run it first.
- **Hooks.** `beforeExecution` runs before images are made, and `afterExecution` after the run. Each is given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`, so a hook can start a machine and size it for the run. A hook that fails stops the run.
- **Prerun images.** The host asks the registry whether the image is there. Then the runtime does the work:
  - Already on the runtime: nothing.
  - In the registry: the runtime pulls it.
  - Otherwise: the runtime builds it, from a build context made on your machine and sent to it, and pushes it to the store.
- **Starting a container.** `docker run` is given `--pull missing`, so the runtime fetches an image it lacks. A local daemon never pulls. The start timeout is long (600 s) because a remote runtime can be slow to start.
- **Collecting, committing, secret search.** All run on the runtime. `docker cp` copies the three files back to your machine's temporary folder. The commit and the secret search happen next to the container, so secret values don't travel.
- **Postrun images.** Pushed to the image store from the runtime, not from your machine. The stored image name is the pushed one, because the local name may exist only on a runtime that's gone.
- **Measurements.** Each measurement container starts on the runtime. A `docker exec` can cost several round trips (about 1.8 s on Fly, in the code's comment), so every context call goes through one shell session per container: a single `docker run --interactive` that reads commands from stdin. This is why the measurements of one run share one container and run in sequence.
- **Disk.** Before and after the execution it logs the runtime's Docker disk use, only when the runtime isn't your machine.
- **Run data.** Stays where `runDataStore` says. The records are written from your machine, so a remote run needs a store that machine can reach. Postgres is the usual choice if several machines record.
- **Ctrl+C and cleanup.** Containers are removed by name prefix through the runtime. A container that started too late to be removed with its run (after a start timeout) is removed at the end.

### Example: the Fly setup in this repo

With `THUNDERJAR_REMOTE=1`, the config sets `imageStore` to a ghcr repository, `runDataStore` to Postgres (`THUNDERJAR_RUN_DATA=sqlite` keeps the local SQLite file instead) and `runtime.command` to `bun ./.thunderjar/fly-client/index.ts docker`. Container concurrency and build concurrency are both `FLYIO_INSTANCE_SIZE` (default 16) times `CONCURRENCY_RATIO` (default 2). The config sets no hooks: the client starts the machine itself. The fly client:

- Creates or starts the Fly machine when a `docker` command arrives.
- Forwards each command to the machine's daemon over one shared SSH connection, passing stdin, output and the exit code through.
- Adds `--network host` to `build`.
- Resets a timer when each command ends. A detached `watch` process stops the machine after `FLY_SLEEP_MINUTES` of idle and destroys it after `FLY_DESTROY_MINUTES`. Idle means no running containers and no `docker` command in flight.

Thunderjar knows nothing of Fly. It only runs the command. Setting up a different cloud means a different `command` and, if needed, hooks.

--- fragments/reply/09-run-design.md ---
## Run design

Source: `project-md/human-safe-space/refactor-work/architecture-plan.md`, the session notes for the `run` refactor. Items there are marked **Decided**, **Suggested** (not agreed) or **Open**, and I say which below. The code in sections 1 to 7 follows this plan.

### The three levels

Each level hands the next a narrower job. Only level 1 owns the displayer. Lower levels write to the run state and never print.

| Level | Function | Job |
|---|---|---|
| 1 | `runCommand(name, options, deps)` | Splits the options into three kinds, finds the test case on disk, and runs the displayer's start and stop around the rest. |
| 2 | `runTestCase(config, deps, mode)` | Calls `plan`, writes the manifest to the state, then `ensureImages`, then level 3. The mode decides where it stops. |
| 3 | `runManifest(manifest, deps)` | Creates the upload queue and the scheduler, runs every run through the scheduler, then drains the uploads. |

**Decided.** The three kinds of option:

- **Overrides** (`--iterations`, `--harness-model`) are merged into the `TestCaseConfig`.
- **Mode** (`--dry-run`, `--build-only`) goes to level 2 and never enters the config. `dry-run` stops after the plan and `build-only` after the images.
- **Output** (`--json`) sets the displayer's mode and goes no further down.

**Decided.** `plan` is a pure function of the config and the concurrency value. The manifest lists every image the runs need, and `ensureImages` works out which are missing. So `--dry-run` shows the images needed, not the ones that would be built.

**Suggested.** The manifest holds the execution ID (a ULID), the test case name, the concurrency, each permutation (hash, parameter values and hashes in layer order, prerun image) and each run (`<execution>-<permutation hash>-i<n>`). Level 2 reads the concurrency from `Env` and passes it to `plan`, so everything below reads `manifest.concurrency`.

### The per-run lifecycle

`runPermutation` is the unit the scheduler runs. **Decided:** start the container from the prerun image, inject secrets, run the agent, wait, commit as the postrun image. Then the upload and the measurements start in parallel.

- Measuring runs in a throwaway container from the postrun image, so the uploaded image is what the agent left.
- Crashed and timed-out runs aren't measured but are recorded.
- The upload goes through the queue, so the run's slot frees at once.
- The runtime machine connects to the run data store (Postgres in the plan).
- It must never throw. It returns a record with a status instead.
- **Open:** whether a failed measurement is a run status or just a missing metric.

### The services

**Decided.** Pure DI with no framework. `main` is the only place that reads `process.env` or builds real adapters, and it builds every service once, up front. Building a Docker service doesn't connect, so a dry run pays nothing.

| Service | Role |
|---|---|
| `env` | Settings from `process.env`: concurrency, upload backlog cap, log path, secrets |
| `clock`, `random`, `fs` | Time and timers, randomness, the file system, injected so tests control them |
| `hostDocker`, `runtimeDocker` | Two instances of one Docker service. Host is where you type the command. Runtime is where containers run. |
| `logger` | Writes to `env.logPath` |
| `state` | The run state store that lower levels write to |
| `displayer` | Shows the state: polls it each second (interactive) or prints JSON on exit (`--json`) |
| `stdout`, `stderr` | Output streams |
| `interrupts` | Abort signals for the first and second Ctrl+C |
| `runStore` | The run data store, holding run records and measurements |

**Suggested split of Docker operations.** The host only checks which images already exist on the remote or registry. The runtime does everything else: build, pull, start, commit and push. For a local run both are the same daemon. In tests both are a fake, and a test can check which one each call went to. There is no separate registry service: registry calls are methods on the Docker service.

**Interrupts.** **Suggested:** two signals, `windDown` (first Ctrl+C: finish what has started, start nothing new) and `forceQuit` (second: stop everything). The scheduler listens to `windDown`. `runPermutation` listens to `windDown` until the commit and then `forceQuit`. The upload queue listens to `forceQuit`. Section 7 shows the code is simpler: it has only `forceQuit`, and the first Ctrl+C quits at once.

### The scheduler

**Decided.** The scheduler runs each task itself, with one worker per concurrency slot. A worker starts its next run only when its current one ends, so the scheduler knows a slot is free because it is the one awaiting the task.

```ts
const scheduler = createScheduler({
  clock,
  windDown,                                          // no new runs after Ctrl+C
  isBackedUp: () => uploads.backlog() > uploadBacklogCap,
  settings: { cacheWarmupMs: 5_000, backpressurePollMs: 1_000 },
});
const records = await scheduler.run(manifest, (run) => runPermutation(run, deps, uploads));
await uploads.drain();
```

**Suggested behaviours:**

- **Prompt-cache grouping.** Iterations of one permutation run close together. The first gets a few seconds (5 s) to write the prompt cache before the rest start. Anthropic's default cache lifetime is 5 minutes, renewed on each hit.
- **Backpressure.** Committed images waiting to push take disk, so workers wait before a new run while the backlog is over the cap (4 in section 5). The check is injected as `isBackedUp`.

**Caveats the plan lists:**

- If `runPermutation` threw, its worker would die and `Promise.all` would reject while other workers kept running containers nobody awaited. Hence "never throws".
- A worker whose next run belongs to a permutation still warming up waits rather than skipping ahead. That is simpler but wastes slots. **Open:** whether to pick the next ready run instead.

**Upload queue (Suggested).** A separate queue with its own concurrency limit and three methods: `enqueue(image)`, `backlog()` and `drain()`.

### Not checked

This section summarises the plan, not the code. I didn't compare each detail with `src/runNext`, so a plan item may differ from what was built. The one difference I know of is the interrupt signals above.

--- fragments/reply/08-roadmap.md ---
## Roadmap: what is coming

Source: `project-md/roadmap.md`. It is a loose to-do list, not a committed plan. Items carry emoji markers (‼️, 🍳, 😴, 👐, 🪖) that the file doesn't explain, so I haven't tried to read priority from them. Some items may already be built (see the note under measurements).

### The `run` command

- `--max-cost`: stop starting iterations once a cost is spent.
- Rerun only the failed iterations of an execution.
- Show image build status in the progress table (issue 157).
- Graceful abort: on Ctrl+C, still save the images a run already had. Section 7 describes today's behaviour, where runs are abandoned and no image is kept.
- An execution-wide spend cap on token cost.
- Arbitrary runs without a test case file, for example `thunderjar run the-test-case --harness-model="claude-code/haiku,opencode/haiku"`.
- Batch runs: schedule several test cases in one go.
- Remote runs:
  - Pushing often becomes the bottleneck. The idea is a manifest that decides when each run and push happens, so postrun images don't all push at once.
  - Using subscriptions to do runs.
- A network policy for run containers.
- A fake MCP server that records what was called.
- Task `dependsOn` code states: reject test cases that pair it with any other.

### The CLI

- `checkout`: for a run, start its saved postrun image and SSH inside, to investigate.
- `remeasure`: apply current measurements to past postrun images. The roadmap says "planned, not built".
- `restore`: a run's end state as a local branch. The roadmap also asks for a better name.
- Purging prerun and postrun images from the local and container store, and capture refs from local and remote.
- Remove `--local`, and use an environment variable with several configurations instead.
- Browser view: the agent's transcript, code diff and final output.
- Skills: `tj-interpret-results`, `tj-iterate`, `tj-remote-setup`.
- Helpers: `codeStateAtCommit`, `codeStateAtTagOrBranch`, `promptSetAtCommit`, `promptSetAtTagOrBranch`. Also ship `codex`, `copilot` and `opencode` helpers like `claudeCode`, because their reply and token-cost parsing lives in project files now.

### Measurements

The roadmap's section is "Measurement instruments". It lists four ideas:

- **Skill invoked.** Detect whether a skill was invoked. It needs per-harness configuration.
- **Tool call.** The same, for tool calls.
- **Conversation contains.** Search the agent's session logs for certain text.
- **Commits.** A helper that lists the commits so each can be assessed. For a red-green TDD check, commit 1 should be red and touch only the test, and commit 2 green and touch only the code.

The roadmap also wants a guide page on writing measurements (instrument, then metrics, then stat).

Note: section 4 lists `skillInvoked`, `toolCalled` and `commits` as built-in instruments, so those roadmap entries look partly done or out of date. I didn't check the instrument code to settle it.

--- fragments/notes/01-sources.md ---
# Notes
- Guide is built from src/runNext/** (the live path; src/cli/commands/run/run.ts imports runCommand from runNext), plus src/execution/{planExecution,prerunDockerfile,runScript,measure,measurementContext}.ts.
- src/runNext/AGENTS.md has the level diagram and Ctrl+C table. docs/how-it-works.md is partial/stale.
- Section 02 sources: src/config/permutations.ts, src/execution/{hashPermutations,prerunDockerfile,images,prerunBuilds}.ts, runNext/{plan,ensureImages}. Read in full; not run.
- Not yet read: harness fragments (src/helpers/harness), instruments, saveSummary internals, store schema, remote runtime (fly-client). Future sections: those.
- Unverified: that harnesses write the model ID into the image (comment in permutations.ts says so; I didn't open a harness). Purge use of imageHash seen only at purge.ts:163.
- Section 03 sources: runNext/runPermutation/runPermutation.ts, runNext/timed/timed.ts, execution/{runScript,containerRun,secretSearch,reply}.ts, docker/docker.ts (runContainer, commitContainer, scrubbedEnvChanges). Read; not run.
- 03 checks: docker cp confirmed; stderr keeps last bytes (storedStderr). Unverified: exact local postrun tag prefix (images.ts postrunImage not opened); harness script contents not opened.
- Section 04 sources: config/measurements.ts, execution/{measure,measurementContext,scoreOf,aggregate,remeasure}.ts, instruments/{instrument,instruments,shell}.ts, runPermutation.ts L252-300. Read; not run.
- 04 unverified: only replyMatches has usesContainer:false (grep'd); other instrument internals not read; `thunderjar remeasure` CLI command name not checked (only execution/remeasure.ts); saveSummary->aggregate link inferred from grep of executionSummary.ts; "name order" comes from tsFilesIn sorting (not checked, checkMeasurements doc says sorted by name).
- Section 05 sources: api/declarations.ts L890-1128, config/projectConfig.ts, cli/{index,dataDir,program,colour}.ts, docker/{docker,registry}.ts, execution/secretSearch.ts, config/requiredEnv.ts, runNext/AGENTS.md env table, harness requiredEnv via grep. Read; not run.
- 05 unverified: "store is also checked in preflight, and run records where it is" (from overview, not re-read); imageStore/runDataStore required (type says so; didn't test missing); capture vars excluded; whether claudeCode apiKeyEnv semantic exact. TMPDIR use seen in docker cp + measureTesting only. Check any bug: --data-dir "relative to cwd" from openStore resolvePath(cwd).
- Section 06 sources: cli/index.ts (hostDocker/runtimeDocker), docker/{docker,shellSession}.ts, execution/{runtimeHooks,runtimeProbe}.ts, runNext/{ensureImages,runManifest,runCommand}, services/Docker/Docker.ts, config/projectConfig.ts runtimeProblem, .thunderjar/{thunderjar.config.ts,AGENTS.md,fly-client/index.ts}. docs/remote-runtimes/index.md is TODO.
- 06 unverified: that `doctor` CLI is what calls probeRuntime (inferred from file header); docker cp/commit/secret search on runtimeDocker (inferred from runPermutation using runtimeDocker only); build context sent from host (inferred from buildPrerunImage making temp dir locally); dockerRuntimeCommand (cli/index.ts) not read, so how command is found is from config.
- Section 07 sources: services/Interrupts/Interrupts.ts, runNext/AGENTS.md Ctrl+C table, runCommand.ts, runManifest.ts, runPermutation.ts L96-300, ensureImages.ts, uploadQueue.ts. Read; not run. Unverified: execution record 'failed' persisted after quit; upload counted as failed (CANCELLED -> fail).
- Section 08 roadmap: from project-md/roadmap.md only (read in full). Emoji legend unexplained. remeasure listed as 'planned, not built' there but execution/remeasure.ts exists; skillInvoked/toolCalled/commits listed as upcoming though in 04 as built-ins. Not reconciled.
- Section 06 re-checked against source (turn 2): cli/index.ts, ensureImages, runManifest, runtimeHooks, projectConfig runtimeProblem, shellSession, measurementContext, runtimeProbe/doctor, fly-client/{docker,index}.ts, .thunderjar/{AGENTS.md,thunderjar.config.ts}. Nothing planned/removed was in the section (runner mode and --local, removed/planned, were never in it). Fixed fly concurrency (FLYIO_INSTANCE_SIZE x CONCURRENCY_RATIO, also build), added idle watch, no hooks in config. Not run.
- Section 06 re-checked against source (turn 2): cli/index.ts, ensureImages, runManifest, runtimeHooks, projectConfig runtimeProblem, shellSession, measurementContext, runtimeProbe/doctor, fly-client/{docker,index}.ts, .thunderjar/{AGENTS.md,thunderjar.config.ts}. Found nothing planned or removed in the section (runner mode and --local were never in it). Fixed Fly concurrency (FLYIO_INSTANCE_SIZE x CONCURRENCY_RATIO, also build), added idle watch, no hooks in config. Not run.

--- fragments/notes/02-run-design.md ---
- Section 09 run design: from project-md/human-safe-space/refactor-work/architecture-plan.md (read in full; that folder is human-only, read-only for me). Not compared to code except interrupts (plan has windDown+forceQuit; code only forceQuit per section 07).

reply order: 01-overview.md, 02-permutations-and-images.md, 03-one-container-run.md, 04-measurements.md, 05-configuration.md, 06-remote-runtimes.md, 07-ctrl-c.md, 09-run-design.md, 08-roadmap.md
notes order: 01-sources.md, 02-run-design.md
