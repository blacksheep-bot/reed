<!--
🤖
This file was created with AI

Harness: Claude Code
Model: claude-sonnet-5-5
Supervising engineer: (git config user.name is unset)

Humans: add your notes here
-->

# How a Thunderjar run works

Written from the code in this repo at `daf9c8a`. Paths are relative to the repo root. This is the overview. Later sections can go deeper on each stage.

## One-paragraph version

`thunderjar run <test case>` loads a test case from `.thunderjar/test-cases/`. It expands the test case into permutations (the cross product of its parameter lists), and hashes each one. It builds one Docker **prerun image** per distinct image hash, with the agent, code, prompts and run script baked in. Then, for each iteration of each permutation, it starts a container from that image and lets the agent run. It `docker commit`s the container into a **postrun image**. It takes the task's measurements in throwaway containers started from that postrun image, and writes everything to the run data store (SQLite by default, or Postgres).

## The pipeline

```mermaid
flowchart TD
  cli["CLI: createRunCommand<br/>src/cli/commands/run/run.ts"] --> L1
  L1["Level 1: runCommand<br/>resolve the test case, preflight, Ctrl+C"] --> L2
  L2["Level 2: runTestCase<br/>plan, hooks, ensureImages"] --> L3
  L3["Level 3: runManifest<br/>record execution, schedule runs, drain uploads"] --> RP
  RP["runPermutation (once per run)<br/>agent, commit, record, measure"]
  RP -.->|"on commit"| UQ["uploadQueue<br/>push postrun image"]
  RP --> DS[("run data store")]
```

The code that does this lives in `src/runNext/`, in three levels. `src/runNext/AGENTS.md` describes them. Lower levels never print. They write to the application state (`src/services/ApplicationState/`), and the displayer draws that state, either live or as `--json`.

Two things about the code layout are not obvious:

- Despite the name, `runNext` is what `thunderjar run` runs today. `run.ts` says so in its header comment.
- Much of the mechanism is still in `src/execution/`: hashing, Dockerfile rendering, image builds, measuring, token costs and the container script. `runNext` imports it.

## Stage by stage

### 0. Wiring: `src/cli/index.ts`

`main` builds every service once: Docker (host and runtime), the run data store (opened lazily), clock, random, state, displayer, tracer, interrupts and `runSettings`. It passes them to `createProgram`. `createRunCommand` (`src/cli/commands/run/run.ts`) renames a few of them into `Dependencies` (`src/runNext/types.ts`) and calls `runCommand`. Nothing below builds a service itself.

`runSettings` comes from environment variables (the full list is in [Environment variables](#environment-variables)):

| Variable | Meaning | Default |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | containers at once | the runtime's concurrency, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | new runs wait while more images than this await upload | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | postrun images pushed at once | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | head start for each permutation's first run | 5000 |

### 1. Level 1: `runCommand` (`src/runNext/runCommand/runCommand.ts`)

1. `splitOptions` separates three things: the overrides (lists and iterations given on the command line), the mode (`full`, `--dry-run` or `--build-only`) and the output format (interactive or `--json`).
2. It starts the displayer and a root tracing span. It listens for Ctrl+C and SIGTERM through `interrupts`.
3. `resolveTestCase` does all the reading from the project, so nothing below this level reads project files except to build an image:
   - finds `.thunderjar/` and loads `thunderjar.config.ts`;
   - `loadTestCase` loads and validates the test case and the declarations it names, with overrides applied;
   - `checkRequiredEnv` checks that the variables the harnesses and test case need are set;
   - `planExecution` calls `hashPermutations`, which runs each parameter's `resolve`, renders each `applyParameter` fragment into a Dockerfile, and computes the hashes;
   - `loadMeasurements` loads the task's measurements;
   - all of that goes into one `TestCaseConfig`.
4. `preflight` runs unless it's a dry run, so a bad setup fails in seconds rather than after the agents have run. It checks that build secrets are set, that `docker login` exists for the image store's registry, and that the run data store can be used.

### 2. Level 2: `runTestCase` (`src/runNext/runTestCase/runTestCase.ts`)

1. `plan` is pure. It turns the config into a `Manifest`: every permutation and every run, with their image names and IDs. The execution ID is a ULID passed in from `deps.random`. A run ID is `<execution id>-<short permutation hash>-i<n>`. A `--dry-run` stops here, and the displayer shows the manifest.
2. The runtime's `beforeExecution` hook runs. An `afterExecution` hook is guaranteed in `finally`.
3. `ensureImages` runs. `--build-only` stops after it.
4. `runManifest` runs.

### 3. Images: `ensureImages` (`src/runNext/ensureImages/ensureImages.ts`)

Permutations that share an image hash share one prerun image. For each distinct image:

- With no image store, it builds the image unless the runtime already has it.
- With an image store, it first checks whether the runtime already has the stored tag. If not, it pulls the tag from the registry if it exists there. Otherwise it builds the image and pushes it.
- Builds run `buildConcurrency` at a time.

A build (`src/execution/prerunBuilds.ts`) assembles a temporary context folder: the Dockerfile plus each folder parameter's `files/` directory. It builds the image, then deletes the folder. The Dockerfile and the image hash are made earlier, in level 1: see [From test case to prerun images](#from-test-case-to-permutations-and-prerun-images).

### 4. Level 3: `runManifest` (`src/runNext/runManifest/runManifest.ts`)

- It creates the upload queue and the scheduler.
- It writes the execution record with status `running` to the store.
- It runs the scheduler over `manifest.runs`, calling `runPermutation` for each.
- It waits for uploads to drain.
- In `finally` it writes the final execution record: `complete` only if every run completed, nothing was interrupted and no upload failed. Otherwise it's `failed`.
- It saves a summary (`saveSummary`) after every recorded container run and once at the end. A page that can't score measures itself, such as one reading Supabase, can show it.

The scheduler (`src/runNext/scheduler/scheduler.ts`) runs one worker per concurrency slot. Workers take the next run in plan order, and:

- **Warm-up:** the first run of a permutation goes ahead of that permutation's other runs. The others wait until it has started plus the warm-up delay, or until it ends. This lets it write the prompt cache.
- **Backpressure:** a worker waits while the upload backlog is above the cap, so unpushed images don't pile up on disk.
- **Interrupts:** after Ctrl+C no new run starts. The runs left over are recorded as `abandoned`.

### 5. One run: `runPermutation` (`src/runNext/runPermutation/runPermutation.ts`)

It never throws. Failures become an outcome: `completed`, `crashed`, `timedOut` or `abandoned`.

1. **Agent.** `docker run --entrypoint sh <prerun image> -c <timedRun script>` (`src/docker/docker.ts`, `src/execution/runScript.ts`).
   - The wrapper script records the start time in `/thunderjar/run.json`, runs `sh /thunderjar/thunderjar-run.sh` with stderr going to `/thunderjar/stderr.log`, then records the end time and exit code.
   - The container gets the harness's required env vars by name, the test case's `env` with values, `secretEnv` by name, and the base image's `runOptions`.
   - Thunderjar waits for a start marker on stdout, then starts the timeout clock. The marker timeout is separate: 600s, or `THUNDERJAR_START_TIMEOUT_SECONDS`. If the container never starts, the run is `crashed` with a `failedToStart` reason. If the agent outlives `timeoutSeconds`, the container is killed and the run is `timedOut`.
2. **Collect.** It reads `run.json`, the harness's result file and the stderr log out of the stopped container with `docker.readFile`.
3. **Commit.** `docker commit` turns the container into the postrun image. It keeps the entrypoint and cmd, and scrubs environment variables that were passed in by name, so secrets don't end up in the image.
4. **Secret search.** If the agent was given any secrets, the postrun image's files are searched for their values. Only the names and paths are recorded.
5. **Record.** It builds a `ContainerRunRecord` and writes it with `runStore.recordContainerRun`. The record holds:
   - the parameters with their hashes;
   - the harness, version and model;
   - timing, the raw harness result and the stderr tail;
   - the reply (from the harness's `collectReply`) and the token costs (from `collectTokenCosts`);
   - `result: {}`, which is empty until the run is measured.
6. **Upload and measure, in parallel.** Both only read the postrun image.
   - If there's an image store, the image goes to the upload queue, which pushes it with its own concurrency. The run's slot is free from the commit on.
   - If the run completed and the task has measurements, `measureContainerRun` (`src/execution/measure.ts`) runs them. Container-using instruments share one throwaway container started from the postrun image. Instruments that only read the record (`usesContainer === false`) read the recorded reply or result. Each instrument's logic runs on the host, and what it asks of the container runs inside it. Measurement containers are removed afterwards and never committed, so measuring can't change the artifact.
   - The record is rewritten with `result` filled in, one `RecordedMeasure` per measurement. Each carries the measurement's `contentHash`, so a later `remeasure` can tell when a measure is stale.
7. **Cleanup.** In `finally` the agent container is removed.

A run that doesn't complete is still recorded, but it isn't measured. `abandonRun` records a run that was interrupted or never started.

Each step is detailed in [Inside one container run](#inside-one-container-run).

### 6. Recording: the run data store

`src/services/RunDataStore/RunDataStore.ts` has two tables, `executions` and `container_runs`. Each row is a JSON record keyed by execution ID, and for container runs also by permutation and iteration. The backend is SQLite at `.thunderjar/.data/runs.sqlite` by default, or `--data-dir`. It can be a shared Postgres database if `thunderjar.config.ts` says so, and `db migrate` creates its tables.

An execution therefore leaves:
- one execution record, with its status, the matrix shape and any overrides;
- one container run record per iteration, with measures;
- one postrun image per run, kept in the local daemon and, with an image store, in the registry.

## From test case to permutations and prerun images

This all happens in level 1, inside `resolveTestCase`, before anything is built. The work is in `src/execution/hashPermutations.ts` (called through `planExecution`), with the matrix in `src/config/permutations.ts`.

### Step 1: expand the matrix

A test case has five list-valued axes, in this order (`AXES`): `baseImage`, `codeState`, `promptSet`, `harnessModel`, `initialPrompt`. `task` and `iterations` are single values, not axes. `expandPermutations` takes the cross product, with the last axis varying fastest. Permutations are numbered from 1 in that order. A `harnessModel` entry is a pair like `claude-code-2.1.311/claude-opus-5-5`: `parsePair` splits it at the first `/` into the harness folder and the model ID.

The number of runs is permutations × `iterations`. Iterations of a permutation share everything below, including its image.

### Step 2: load, resolve, render, hash

`hashPermutations` works in four passes. Each parameter is loaded, resolved and rendered once, however many permutations name it.

1. **Load.** Each named declaration is imported from `.thunderjar/parameters/`. Failures are collected as problems.
2. **Resolve.** Each parameter's optional `resolve(config, { exec })` runs on the host, once per execution, before anything is rendered. It's how a code state pins a git tag to a commit. The result must be JSON-like. A throw or a bad value is a `ConfigError` naming the parameter, and nothing is rendered. What it returned is recorded on each run, in `parameters[axis].resolved`.
3. **Render.** Each parameter's `applyParameter(config, ctx)` returns a Dockerfile fragment (a string), given `ctx.resolved` and, for folder parameters, `ctx.dir`. `renderFragment` (`src/execution/prerunDockerfile.ts`) rejects a fragment that isn't a string, a base image that doesn't start with `FROM`, and a fragment that names another parameter's folder in the build context.
4. **Hash.** Described below.

`joinFragments` then joins the permutation's fragments into its Dockerfile, skipping empty ones:

```text
base image       (starts with FROM)
WORKDIR /workspace
code state       (gets the code into /workspace)
prompt set
start tag        (tags the starting commit as refs/thunderjar/start, if /workspace is a git repo)
harness          (installs the agent, writes /thunderjar/thunderjar-run.sh and model.txt)
initial prompt   (writes /thunderjar/prompt.txt, may set WORKDIR)
```

A permutation whose Dockerfile never mentions `/thunderjar/thunderjar-run.sh` is rejected: the harness must write the run script, e.g. with `writeRunScript`.

### What is hashed

Hashes are SHA-256 over the parameter's output, never its source. Editing a comment, or reformatting a parameter's `index.ts`, changes nothing as long as the fragment and files come out the same.

| Hash | Computed from | Notes |
| --- | --- | --- |
| Base image, code state, prompt set (parameter hash) | rendered fragment, its `files/` folder, and for a base image also `runOptions` | `files/` is every file's path and content hash, sorted by path. The folder's own name is left out, so renaming it keeps the hash. Symlinks are followed, so editing a linked file changes it. |
| Harness (parameter hash) | fragment, `requiredEnv`, `files/` | The fragment is rendered with a placeholder model ID (`<modelId>`) and placeholder settings. So the harness hash says what the harness does with a model, not which model. The version is part of the fragment. |
| Initial prompt (parameter hash) | fragment, `timeoutSeconds` | |
| **Permutation hash** | the five parameter hashes, the real model ID, and the model's settings if it has any | Identifies the permutation. It leaves out the Dockerfile text, the iteration and the task. |
| **Image hash** | the full Dockerfile (with the harness fragment rendered for the actual model), plus each folder parameter's `files/` | Identifies what the prerun image is built from, and nothing else. |

Three consequences follow from that split:

- **Two permutations can share an image.** The image hash depends only on the Dockerfile text and files. Permutations that render the same Dockerfile and files share one. In practice the harness writes the model ID into the image and the initial prompt writes the prompt, so permutations that differ in either usually get their own image.
- **A model with settings changes the permutation hash.** A model without settings keeps the hash it had before settings existed.
- **Resolved values affect hashes only through text.** A `resolve` result matters only if `applyParameter` puts it in the fragment. For example, a moved tag changes the hash because the pinned commit is now in the `git checkout` line.

### What the hashes are used for

**Image hash: naming, sharing and finding prerun images.**
- The local name is `<prefix>-prerun:<first 8 hex of image hash>` (`prerunImage` in `src/execution/images.ts`). With an image store it's pushed as `<repository>:prerun-h<8 hex>`.
- `ensureImages` de-duplicates permutations by image hash and builds each image once. It decides to skip, pull or build by looking for that tag in the runtime or registry. This is why a second run of an unchanged test case builds nothing.
- `thunderjar purge` uses the image hashes of a test case's permutations to find the prerun images to delete (`src/cli/commands/purge/purge.ts`).
- Because the tag has only 8 hex characters, the check is on a short prefix.

**Permutation hash: identifying a permutation's runs.**
- It's the run ID's middle part: `<execution id>-<first 8 hex>-i<n>`.
- It's stored in full on every `ContainerRunRecord` as `permutationHash`, and appears abbreviated in the stored postrun image tag (`postrun-e<execution>-h<8 hex>-i<NN>`) and in `show`'s output.
- The scheduler groups by it so that a permutation's first run gets its prompt-cache warm-up before the others start.
- It's the key for asking whether a permutation is the same one across executions. I found nothing in `src/` that currently compares permutation hashes across executions, so that comparison is by whoever queries the store.

**Parameter hashes: recording what each run was made of.**
- They're stored per axis on each run record, as `parameters[axis].parameterHash`, alongside the parameter's name and what it resolved to. So you can see which axis changed between two runs of the "same" parameter name. They're shown by `show`.

**Measurement content hash (a separate thing).**
- Each measurement has its own `contentHash`, covering its instrument's version, its config and the files the instrument brings. It's stored on each measure.
- Reading results compares it with the measurement's current hash. A measure with a different hash is reported as stale (`src/execution/aggregate.ts`), and `remeasure` is how to retake it.

## Inside one container run

The code is `runContainer` in `src/runNext/runPermutation/runPermutation.ts`, with Docker work in `src/docker/docker.ts` and the helpers in `src/execution/`.

```mermaid
flowchart LR
  pre[("prerun image")] -->|"docker run"| C["container:<br/>timed wrapper, then run script"]
  C -->|"docker cp"| F["run.json, result.json, stderr.log"]
  C -->|"docker commit, env scrubbed"| post[("postrun image")]
  post --> S["secret search"]
  post --> M["measurement containers"]
  post --> U["upload queue"]
  F --> R["ContainerRunRecord"]
  S --> R
```

### What the container executes

`docker run --name <container> --pull <never|missing> <-e options> --entrypoint sh <prerun image> -c <script>`. The script is Thunderjar's wrapper, `timedRun()` in `src/execution/runScript.ts`:

```sh
start=$(now_ms)
echo '{"startedAt":'$start'}' > /thunderjar/run.json
rm -f /thunderjar/result.json
echo 'thunderjar: run script started'
sh /thunderjar/thunderjar-run.sh 2> /thunderjar/stderr.log
code=$?
end=$(now_ms)
echo '{"startedAt":...,"finishedAt":...,"exitCode":'$code'}' > /thunderjar/run.json
```

(`now_ms` is a small shell function: `date +%s%3N`, falling back to whole seconds.) The wrapper adds only the timing. Everything the agent needs is already in the prerun image.

- **The run script** `/thunderjar/thunderjar-run.sh` was written into the image by the harness's fragment (`writeRunScript`). It runs in the image's working directory, as the image's user. The last `WORKDIR` among the fragments is where the agent works. For Claude Code the script is essentially `claude -p "$(cat /thunderjar/prompt.txt)" --model "$(cat /thunderjar/model.txt)" --output-format json --dangerously-skip-permissions > /thunderjar/result.json`. The prompt and model come from files so quoting survives.
- **Contract with the harness:** the script must leave the agent's result at `/thunderjar/result.json`. The reply, token costs, tool calls and skills are all read from it later.
- **Environment** (`docker run` flags, built in `src/docker/docker.ts`):
  - the harness's `requiredEnv` variables, passed by name (`-e NAME`), so values never appear in the command line;
  - the base image's `runOptions`, first;
  - the test case's `env`, as `-e NAME=value`;
  - the test case's `secretEnv`, by name.
- **`--pull`:** `never` for the local daemon, which only has images built here. `missing` for a remote runtime, which pulls from the image store.
- **Start marker.** The wrapper prints `thunderjar: run script started`. Thunderjar watches stdout for it. Until then it only allows `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600) for the container to start, because a remote runtime may be pulling an image. After the marker, the agent's own timeout (`timeoutSeconds`, from the initial prompt) starts.
- **Ways it can end** (`docker.run` returns or throws):
  - *`notStarted`:* no marker in time, or `docker run` failed before the marker. Recorded with `failedToStart`, with nothing to commit. The run is `crashed`.
  - *`timedOut`:* the timer fired and `docker kill` was tried up to 3 times (2s apart). If kills keep failing, the `docker run` child process is killed instead. The run is `timedOut`.
  - *Normal exit:* the wrapper's last command is an `echo`, so the container exits 0 even when the agent fails. The agent's exit code is in `run.json`, not the container's.
  - *`docker run` itself exits non-zero after starting:* `docker.run` throws, `runContainer`'s `catch` marks the run `crashed`, and no commit is made.

### What gets collected

After the container has stopped, three files are read from it with `docker cp` (`readContainerFile`), through a temp folder on the host. A missing file is `undefined`, not an error.

| File | Written by | Becomes |
| --- | --- | --- |
| `/thunderjar/run.json` | the wrapper | `execution`: `startedAt`, `finishedAt`, `exitCode`, `timedOut`, `timeoutSeconds` |
| `/thunderjar/result.json` | the agent, via the run script | `harnessResult` (raw text, or `null`), and from it `reply` and `tokenCosts` |
| `/thunderjar/stderr.log` | the run script's stderr redirect | `harnessStderr`: its last 16 KiB |

How each is processed:

- **`parseExecution`** (`src/execution/containerRun.ts`) validates `run.json`: times must be plausible epoch milliseconds. If the run timed out, `exitCode` is `null` and `finishedAt` is the kill time, which is never before the start. A missing or invalid `run.json` throws, and the run is `crashed` with that reason.
- **Reply:** `collectReply(harness.collectReply, harnessResult)` (`src/execution/reply.ts`). It returns `{ outcome: "collected", text }`, or `unavailable` with a reason: no result file, no collector, or the collector threw or returned a non-string.
- **Token costs:** the harness's `collectTokenCosts` is run on the result text. Its output is checked for shape. A harness with none, a missing file, or a malformed return is `unavailable` with a reason (`notReported`, `absent` or `unparseable`). An unparseable result is logged at warn.
- **Not read at this point:** skills invoked and tool calls. These are read later, during measuring, by the harness's collectors from inside a measurement container.

### How the postrun image is made

1. **`docker commit`** (`commitContainer`, `src/docker/docker.ts`). It runs even if the agent exited non-zero or timed out. Only a container that never started has nothing to commit. The commit carries `--change` flags so that:
   - **Entrypoint and cmd are copied from the prerun image.** Starting the postrun image doesn't re-run the agent's script, and measurement containers can start it as an ordinary image.
   - **Environment is scrubbed** (`scrubbedEnvChanges`). `docker commit` would otherwise save every variable the container was given, such as an API key, into the image config, which is then pushed. Thunderjar reads only the *names* of the container's variables. Any that the prerun image doesn't itself define is set to the empty string, because a commit can set a variable but not remove it. Variables the prerun image does define get its value back. The test case's non-secret `env` is then set to its values, so the image keeps those.
2. **The image keeps the container's filesystem as the agent left it.** That includes `/workspace`, the three files above, and anything the agent wrote.
3. **Name:** `<prefix>-postrun:<execution id>-<permutation>-<iteration>` locally. With an image store it's pushed as `<repository>:postrun-e<execution>-h<8 hex>-i<NN>`, and that stored name is what the record keeps as `postrunImage`.
4. **Secret search**, if the agent was given any secrets whose values in Thunderjar's own environment are at least 12 characters, one line, and with a valid name (`searchableSecrets`). Before the push, a short-lived container starts from the postrun image, gets each secret by name, and greps the image's files for its value (`find ... | xargs grep -lF`). It writes only variable names and paths to a file, which Thunderjar reads. Values never leave Docker. Results go on the record as `secretsFound` (names and up to 20 paths each), or `secretSearchFailed` with a reason. The search has a timeout (`THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS`, default 120). A finding is logged at warn. The run still completes.
5. **Record**, then **upload and measure**, as in stage 5 above. They run in parallel, and both only read the postrun image.
6. **The agent container is removed** in `finally`, whatever happened.

The postrun image is thus the run's durable artifact. It is the exact filesystem the agent produced, with an environment that carries none of the run's secrets. Measurements read it, and `checkout` can reach it from the record.

## Measurements

A measurement is a check on a finished run. It is declared once per task, executed per run against the postrun image, and turned into numbers only when results are read.

```mermaid
flowchart LR
  D["declaration:<br/>tasks/&lt;task&gt;/measurements/&lt;name&gt;.ts"] -->|"level 1: loadMeasurements"| M["Measurement<br/>(config, contentHash)"]
  M -->|"per run, after commit"| X["instrument.evaluate<br/>(host logic, container I/O)"]
  X -->|"RecordedMeasure<br/>(raw value)"| DB[("container run record")]
  DB -->|"on read: score, then stat"| A["aggregatePermutation"]
  A --> S["executionSummary"] --> O["show, view, saved summary"]
```

### How they're declared

One file per measurement in `.thunderjar/parameters/tasks/<task>/measurements/<name>.ts`. The name is the file name, and a name with another dot in it (e.g. `isPrime.test.ts`) is a support file, not a measurement. A measurement has three parts (`declareMeasurement`, `src/api/declarations.ts`):

```ts
export default declareMeasurement({
  instrument: "grep",                                   // which built-in
  config: { glob: "src/**/*.ts", pattern: "@ts-ignore" }, // the instrument's own config
  metrics: { tsIgnores: { stat: "mean", better: "lower" } }, // how to turn its value into numbers
});
```

- **Instrument.** One of eleven built-ins (`src/instruments/instruments.ts`): `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`. There's no user-defined instrument. Custom checks go through `shell`, which runs any command.
- **Config.** Each instrument has its own, checked at load time (`checkConfig`). An instrument can name `bundledFiles`, config fields that are files shipped beside the measurement, e.g. `bunTestFile`'s `test`. They are resolved relative to the measurement, checked to exist, and handed to the instrument as absolute host paths.
- **Metrics.** A named set of `{ stat, score?, better? }`. This is where a stored value becomes a number:
  - `score` is a function from the instrument's value to a number or boolean, or `undefined` for "doesn't apply". It can be omitted when the instrument has a default score (for `shell`, "exit code is 0"; for `fileCreated`, the boolean itself; for `bunTestFile`, passed / total).
  - `stat` is how scores combine across iterations: `rate` and `count` for booleans, and `mean`, `median`, `min`, `max` and `sum` for numbers. The type checker rejects a stat that doesn't fit the score, and `checkMetrics` re-checks it at load time.
  - `better` (`higher` or `lower`) is only a hint for display (an arrow in the column header).

At load (`checkMeasurements`, `src/config/measurements.ts`), each measurement gets a **`contentHash`**: SHA-256 of the instrument name, the instrument's `version`, the config, and the contents of its bundled files. It deliberately leaves out the measurement's name and its metrics. Changing a metric's `score` or `stat` therefore doesn't invalidate stored measures, because they're read through the metrics as declared now. Changing the config, the bundled test, or the instrument's value shape (its `version`) does.

Measurements load in level 1 (`resolveTestCase`) with the rest of the config, so a bad one fails before anything is built. They are sorted by name.

### Where they execute

Each run is measured after its commit, in `runPermutation` (see "Inside one container run"). `measureContainerRun` (`src/execution/measure.ts`) splits the task's measurements in two:

| Kind | Which | Where |
| --- | --- | --- |
| Container | every instrument except `replyMatches` | one **measurement container**, shared by all of that run's container measurements, which run one after another in name order |
| Record-only | `replyMatches` (`usesContainer: false`) | the host, over the recorded reply: no container |

The two groups run concurrently with each other. A failure to open or run either group rejects the whole run's measuring, and the run is reported with `Measuring it failed: ...`. A failure inside one instrument's `evaluate` is different: it's caught and stored as `erroredWhileMeasuring` for that measurement only.

**Instrument logic runs on the host. Only the commands it issues run in the container.** The instrument is given a `MeasurementContext` (`exec`, `readFile`, `writeFile`, `glob`, plus `harnessResult`, `reply`, `skillsInvoked()` and `toolCalls()`), built by `openMeasurementContext` (`src/execution/measurementContext.ts`):

- The container comes from the **postrun image**, so it sees the filesystem exactly as the agent left it. It starts with `docker run --rm --interactive --entrypoint sh <postrun image> -c <session script>`: one long-lived shell, driven over stdin/stdout. Each `exec` is one framed request on that connection (command bytes, stdin bytes, then exit code and output lengths and output). On a remote runtime this costs one round trip rather than a `docker exec` per command. `src/docker/shellSession.ts` has the protocol.
- Commands run in the image's working directory, so `workdir` is wherever the agent worked (the last `WORKDIR`). `glob` runs `find` in the container and matches the pattern on the host.
- The container gets the agent's secret variables by name (the harness's `requiredEnv` and the test case's `secretEnv`). The postrun image has them blank, because they were scrubbed at commit, and a measurement can need them, e.g. a test hitting an API. The container is removed on close and never committed, so nothing it receives can reach an image.
- **Measurements in one run share a container**, so they could see each other's writes. For example `bunTestFile` writes its test into `.thunderjar-measure/`. None of it reaches the postrun image, but order and cleanliness are the instrument's responsibility.
- `skillsInvoked()` and `toolCalls()` run the harness's `collectSkillsInvoked` and `collectToolCalls` with `exec`/`readFile` against the container. Some harnesses keep session files inside the container rather than in the result file. A collector that is missing or fails gives `unavailable` with a reason, not a crash.
- Runs are measured only if they `completed`. A crashed or timed-out run is recorded but not measured. A run with no measurements declared skips this step.

Each instrument returns one of:

| Outcome | Meaning |
| --- | --- |
| `measured` with `data` | the instrument's value, e.g. `{ exitCode, stdout }` for `shell`, or `{ passed, total }` for `bunTestFile` |
| `skipped` with optional `reason` | nothing to measure, e.g. no file matched |
| `erroredWhileMeasuring` | it threw: stored as its message |

What is stored, per measurement name on the run record's `result`, is a `RecordedMeasure`: `{ instrument, contentHash, measuredAt, outcome }`. **No score is stored, only the raw value.** `shell` caps `stdout` at 64 KiB and records whether it was cut.

`thunderjar remeasure <test case | execution>` runs this same step again on past runs, using the current declarations and a new container from each stored postrun image. It skips runs that never started, were abandoned, or whose image was purged. It keeps the old measures in `earlierResults` beside the new `result`.

### How results become the numbers you see

Scoring and combining happen at read time, not at run time, in `src/execution/aggregate.ts`, `src/execution/scoreOf.ts` and `src/execution/executionSummary.ts`. `show`, `view` and the summary saved to the store (`saveSummary`) all use the same `summariseExecution`, so they agree.

For each permutation, `aggregatePermutation` takes its iterations' records and, **for each measurement**:

1. **Pick iterations with a usable value.** An iteration is left out of every metric of that measurement, with a recorded reason, if its stored measure is:
   - absent (`notMeasured`: includes runs that crashed, timed out or were interrupted);
   - `skipped`;
   - `erroredWhileMeasuring`;
   - **`stale`**: its `contentHash` differs from the measurement's current one, so it was taken by a different config, bundled file or instrument version.
   
   A recorded measure that the task no longer declares is ignored.
2. **Score each remaining value, per metric** (`scoreOf`). The score comes from the metric's `score`, else the instrument's default. There are three outcomes:
   - a score of the right kind (a boolean for `rate` and `count`, a finite number for the rest);
   - `undefined`: *not applicable*, counted but left out, e.g. a pass rate for a test file with zero tests;
   - a failure: `score` threw, returned a non-finite number, or returned the wrong kind. It is left out and the reason is kept.
3. **Combine with the stat.** Booleans count as 1 and 0, so `rate` is a mean and `count` is a sum. `median` of an even count is the mean of the middle two. If no iteration has a score, the value is `undefined`.

**Nothing is ever zero-filled.** A run that didn't produce a value shrinks the denominator rather than counting as a fail. Each metric reports how many iterations were `applicable`, `notApplicable` or `failed`.

`show` formats them (`showStat`, `src/cli/format.ts`): a `rate` as `passes/applicable` (e.g. `4/5`), a `count` as an integer, anything else to one decimal place, and `–` if there is no value. An asterisk marks a metric with fewer applicable iterations than the permutation has runs, with a "Left out" list below the table giving each omitted run and why (`skipped`, `errored while measuring`, `not measured`, `stale`, `not applicable`, `score failed`). Column headers read `<measurement>.<metric>`, with `↑` or `↓` from `better`. The table also has per-permutation duration, tokens and cost. These are mean/min/max over the runs that have them, and a run without token costs is excluded rather than counted as zero.

`show <run>` shows one run instead: each stored value and each metric's score.

Two consequences:
- You can change how a metric scores or combines, then re-read old results, with no rerun and no `remeasure`. You only need `remeasure` when the config, a bundled file or the instrument's version changes.
- Stale measures are visible, not silently mixed in.

## Configuration

Configuration lives in four places: `.thunderjar/thunderjar.config.ts` (project-wide), the test case file, command-line flags, and environment variables.

### `thunderjar.config.ts`

`declareConfig({...})`, loaded by `loadProjectConfig` (`src/config/projectConfig.ts`) at the start of every command that needs it. Every field is validated, and a bad one is a `ConfigError` naming the file and field. The fields:

| Field | Required | Meaning | Default |
| --- | --- | --- | --- |
| `imageStore` | yes | `{ repository, deleteCommand? }` or `null`. `repository` is a Docker repository without a tag, e.g. `ghcr.io/acme/thunderjar-images`. When set, prerun and postrun images are pushed there with your `docker login`. `deleteCommand` is a command `purge` runs per image (reference appended as the last argument) when the registry refuses the standard delete. | `null` keeps images in the local daemon only |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See the next subsection. | none |
| `runtime` | no | Where containers run: `{ command, concurrency?, beforeExecution?, afterExecution? }`. | local Docker daemon |
| `build` | no | `{ secrets?, ssh?, concurrency? }`: what prerun image builds are given. | no secrets, no SSH agent, 1 build at a time |

**`runtime`** (`RuntimeConfig`, `src/api/declarations.ts`):
- `command` is any command taking the `docker` CLI's arguments, put in front of each Docker subcommand: `["docker", "--context", "cloud"]`, `["docker", "-H", "ssh://me@host"]`, `["podman", "--remote"]`. Images are built on it and pushed from it.
- It requires an `imageStore`, because the runtime pulls the images it runs from it. The registry login is set up on the runtime, not by Thunderjar. `thunderjar doctor` checks it.
- `concurrency` is how many containers run at once on it.
- `beforeExecution` and `afterExecution` are commands run once per execution, the second however it ended and only if the first didn't fail. They are for starting and stopping the runtime. They get `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` in their environment. `--dry-run` doesn't run them. `beforeRun` and `afterRun` are deprecated names and give a warning.
- `runner` was removed and is an error.

**`build`**:
- `secrets: [{ id, env }]` pass `docker build --secret id=<id>,env=<env>`, for a fragment to mount in one `RUN`, e.g. to clone a private repository. They never reach a layer, the run data or any hash. `run` stops in preflight if the variable is unset.
- `ssh: true` passes the host's SSH agent (`--ssh default`).
- `concurrency` is how many prerun images build at once.

**Not in the file:** which harnesses, models, prompts, code states and tasks exist. Those are folders under `.thunderjar/parameters/` and files under `.thunderjar/test-cases/`. The test case also carries `env` (set in each agent container, recorded, kept by the postrun image, and **not** part of any hash) and `secretEnv` (names passed from your shell and scrubbed at commit). `iterations` and the parameter lists can be overridden per run with flags: see `overridesOf` in `src/cli/overrides.ts`.

The default scaffold (`thunderjar init`) is just:

```ts
export default declareConfig({
  imageStore: null,
  runDataStore: sqliteStore({ path: "./.thunderjar/.data/runs.sqlite" }),
});
```

### Where run data is stored

The run data store holds one `executions` row and one `container_runs` row per run, each a JSON record: see the Recording section above. It is chosen in this order (`openStore`, `src/cli/dataDir.ts`):

1. **`--data-dir <dir>`:** a SQLite file `runs.sqlite` in that folder. This wins over the config. It's read from `process.argv` ahead of Commander, in `src/cli/index.ts`.
2. **`runDataStore: postgresStore({ urlEnv })`:** a shared Postgres database, so CI and developers see the same runs. The connection URL is read from the environment variable *named* by `urlEnv`, so no credential is in the config. If it is unset, the command fails with a message to export it or pass `--data-dir`. Tables go in `schema` (default `thunderjar`), prefixed `thunderjar_`. They are created and updated by `thunderjar db migrate`, never on first use, using the URL in the variable named by `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). So the runtime URL needs only select, insert and update.
3. **`runDataStore: sqliteStore({ path })`:** that file, relative to the project folder (the one holding `.thunderjar/`) unless absolute. The scaffold's `.thunderjar/.gitignore` ignores `.data/`.

`run` checks the store in preflight (`runStore.check()`), and tells you where the run is recorded.

Related locations:

| What | Where |
| --- | --- |
| Diagnostic log of each command | `.thunderjar/logs/<timestamp>-<command>.log`, or `--log-file` / `THUNDERJAR_LOG_FILE` (gitignored by the scaffold). Not written outside a project unless given a path. |
| Images | the runtime's Docker daemon, and the `imageStore` registry if set |
| Execution summary | in the store, saved after each recorded run (`saveSummary`) |
| Temporary build, `docker cp` and probe folders | under `$TMPDIR`, else `/tmp`, removed afterwards |
| Capture data (`thunderjar capture`, a separate feature) | git refs under `refs/thunderjar/capture/`, not the run data store |

### Environment variables

Three groups: those Thunderjar reads, those it passes to your code, and those other tools read for it. Everything here was found by searching the source. Variables used only by the test suite or CI workflows are listed last, so you don't set them by accident.

**Read by `thunderjar run`**

| Variable | Effect | Default / notes |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | Containers running at once. Precedence: `--concurrency`, then this, then `runtime.concurrency`, then 1. Ignored if not a whole number of 1 or more. | unset |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. | 2 (minimum 1) |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more images than this await upload. | 4 (0 allowed) |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run has before its other iterations start, so it can write the prompt cache. | 5000 (0 disables) |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print the start marker before it's given up on. This isn't the agent's timeout, which comes from the initial prompt. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | Limit on the postrun-image secret search. | 120 |
| `THUNDERJAR_DOCKER` | The executable used in place of `docker` for the local daemon (host Docker, and the runtime when the config has no `runtime`). A configured `runtime.command` is used as given. Mostly for tests, which point it at a fake. | `docker` |
| `THUNDERJAR_LOG_FILE` | Same as `--log-file`. An empty value means no file. | `.thunderjar/logs/...` |
| `THUNDERJAR_LOG_LEVEL` | Same as `--log-level`: `silent`, `fatal`, `error`, `warn`, `info`, `debug`, `trace`. `-v` is `debug`. | `info` |
| `HONEYCOMB_API_KEY` | If set, spans of the execution are sent to Honeycomb (dataset `thunderjar`). With none, tracing is a no-op. | unset |
| `HONEYCOMB_API_ENDPOINT` | Overrides where spans are sent. | Honeycomb's |
| `TMPDIR` | Where build contexts, `docker cp` folders and probe folders are made. | `/tmp` |
| `DOCKER_CONFIG`, `HOME` | Where Thunderjar looks for the Docker registry credentials, `$DOCKER_CONFIG/config.json` or `~/.docker/config.json`, when checking your login for the image store. | `~/.docker` |
| `NO_COLOR`, `FORCE_COLOR` | Turn colour off or on. | colour on a terminal |

**Named by your config, test case or harness**

These have no fixed names. Thunderjar reads whichever you name.

| Variable | Named by | Effect |
| --- | --- | --- |
| the `urlEnv` variable (the docs use `THUNDERJAR_DB_URL`) | `postgresStore({ urlEnv })` | Postgres connection URL for runs. |
| the `adminUrlEnv` variable | `postgresStore({ adminUrlEnv })` | URL for `db migrate`. Default name `THUNDERJAR_DB_URL_ADMIN`. |
| each `env` of a `build.secrets` entry | `build.secrets` | Read by Docker during a prerun build. A `ConfigError` in preflight if unset. |
| a harness's `requiredEnv` variables | the harness, e.g. Claude Code: `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` (one of); Copilot: `COPILOT_GITHUB_TOKEN`; OpenCode: `OPENCODE_API_KEY`; a `provider` swaps in its own `apiKeyEnv` | Must be set when the run starts (`checkRequiredEnv`), else a `ConfigError`. Passed into the agent container by name, and scrubbed from the postrun image. For a `oneOf`, the one that is set is used and recorded as `harnessEnv`. |
| the test case's `secretEnv` names | the test case | Passed into the agent container by name, scrubbed from the postrun image. |

**Set by Thunderjar for your code**

| Variable | Given to | Value |
| --- | --- | --- |
| `THUNDERJAR_EXECUTION_ID` | runtime hooks | the execution ID |
| `THUNDERJAR_CONCURRENCY` | runtime hooks | this execution's concurrency (overwrites yours for the hook) |
| `THUNDERJAR_CONTAINERS` | runtime hooks | how many runs the execution has |
| `THUNDERJAR_SUBJECT` | `bunTestFile` measurement tests | absolute path of the file under test |
| the test case's `env` names | agent containers, and kept in the postrun image | their values |

**Other commands**

| Variable | Command | Effect |
| --- | --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | `view --supabase` | The project the page reads. Both required. |
| `THUNDERJAR_CAPTURE` | `capture` hooks | `0` or `false` turns capture off. |
| `THUNDERJAR_CAPTURE_STORE` | `capture` | `branch` stores sessions on a branch instead of tags. An invalid value fails. |
| `THUNDERJAR_CAPTURE_LOG_LEVEL` | `capture` hooks | `verbose` appends each message to a file. |

**Tests and CI only** (don't affect a normal run): `THUNDERJAR_DOCKER_TESTS`, `THUNDERJAR_AGENT_TESTS`, `THUNDERJAR_POSTGRES_URL` (test Postgres), `THUNDERJAR_IMAGE_REPOSITORY`, `THUNDERJAR_REMOTE` and `FAKE_DOCKER_DIR`. `.env.template` also lists `FLYIO_INSTANCE_SIZE`, `FLY_SLEEP_MINUTES`, `FLY_DESTROY_MINUTES`, `CONCURRENCY_RATIO` and `DOCKER_DEFAULT_PLATFORM`. These belong to the repo's own Fly-based remote runtime setup, not to the `thunderjar` CLI. I didn't trace them.

Also affecting a run indirectly: the `docker` CLI itself reads `DOCKER_HOST`, `DOCKER_CONTEXT` and the like, because Thunderjar spawns it with your environment. Those are Docker's, not Thunderjar's.

## Remote runtimes

A remote runtime moves the heavy part of a run, building images and running agent containers, off your machine. Thunderjar stays on your machine and drives the remote Docker daemon through the `docker` CLI. This section describes only what the source does today. The repo's own docs page for this (`docs/remote-runtimes/index.md`) is still "TODO".

### What "remote" means

Thunderjar has no remote protocol of its own. A runtime is a command prefix, `runtime.command` in `thunderjar.config.ts`, that is put in front of every Docker subcommand: `["docker", "--context", "cloud"]`, `["docker", "-H", "ssh://me@build-host"]`, `["podman", "--remote"]`. Anything that takes the `docker` CLI's arguments works. Connection setup, SSH keys and the registry login *on the runtime* are yours to arrange.

`src/cli/index.ts` builds two Docker services:

- **`hostDocker`:** `docker` (or `$THUNDERJAR_DOCKER`) on your machine, pull policy `never`.
- **`runtimeDocker`:** `runtime.command`, pull policy `missing`. With no `runtime` in the config it is `hostDocker` itself, so local and remote runs share the same code.

The config loader rejects a `runtime` with no `imageStore`, because the runtime can't see images in your local daemon: they travel through the registry.

**A worked example in this repo.** When `THUNDERJAR_REMOTE=1`, this repo's own `.thunderjar/thunderjar.config.ts` sets `runtime.command` to `["bun", "./.thunderjar/fly-client/index.ts", "docker"]`, an image store on ghcr.io, and `runtime.concurrency` and `build.concurrency` from `FLYIO_INSTANCE_SIZE` × `CONCURRENCY_RATIO` (defaults 16 and 2, so 32). According to its header comment, that script creates a Fly machine if missing, starts it on the first `docker` command, and stops it when idle. It also has `up`, `stop`, `destroy`, `status` and `prune` subcommands. That config sets no `beforeExecution` or `afterExecution`. I read only the script's header, not its code.

### Which machine does what

| Step | Done by | Notes |
| --- | --- | --- |
| Load config, run each parameter's `resolve`, hash, render Dockerfiles | your machine | nothing is sent yet |
| Registry login check (`docker login <host>`) | your machine | in preflight, before anything is built |
| Does a prerun image exist in the registry? (`docker manifest inspect`) | your machine | uses your login |
| Which prerun images does the runtime already have? (`docker image ls`) | runtime | asked once per repository |
| Build a prerun image | runtime's daemon | the build context (Dockerfile and `files/`), build secrets and the SSH agent come from your machine |
| Push a built prerun image | runtime | with the runtime's own registry login. This also tags it as the stored reference |
| Pull a prerun image | runtime | when the registry already has it |
| `docker run` the agent | runtime | the `docker` client on your machine streams stdout and watches for the start marker |
| Read `run.json`, `result.json`, `stderr.log` | runtime, by `docker cp` | the files are copied through a temp folder on your machine |
| `docker commit` | runtime | |
| Secret search | runtime | a short-lived container there, and only names and paths are read back |
| Push the postrun image | runtime | through the upload queue |
| Measurements | runtime | one shell session per run, in a container from the postrun image, driven from your machine |
| Record to the run data store | your machine | a SQLite file, or a Postgres your machine can reach |
| Kill, remove containers, `docker ps`, `system df` | runtime | |

### How a run unfolds

1. **Preflight (your machine).** Build secrets are set, the registry login exists, the run data store is usable.
2. **`beforeExecution` hook (your machine).** If the config gives one, it runs as a local process, once, unless it's a `--dry-run`. It gets `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`. If it fails, nothing runs and `afterExecution` isn't run. Otherwise `afterExecution` runs once the execution ends, however it ended.
3. **Images.** Each distinct prerun image is handled once (`ensureImages`), up to `build.concurrency` at a time:
   - already on the runtime under its stored reference: nothing to do;
   - else, if the registry has it: the runtime pulls it;
   - else the runtime builds it (skipping the build if it already holds the local tag), then pushes it, which also tags it under the stored reference. That reference is what containers start from.
4. **Runs.** Up to the execution's concurrency run at once: `--concurrency`, else `THUNDERJAR_CONCURRENCY`, else `runtime.concurrency`, else 1. Each is `<runtime command> run --pull missing ...`, so a missing prerun image is pulled on demand.
5. **Commit, record, upload, measure.** As in "Inside one container run", all on the runtime. The run record names the *stored* postrun image (`storedPostrunImage` if there's an image store), since the local tag may exist only on a machine that is gone by the time you read it.
6. **Wrap-up.** The runtime's disk usage is logged before and after, only when the runtime isn't your machine's own daemon. If any container's start was given up on, the runtime is swept for containers with the execution's name prefix. The final execution record is written, then `afterExecution` runs.

### Things that differ from a local run

- **Round trips cost.** A source comment in `src/docker/shellSession.ts` puts a `docker exec` at about 1.8 s on a Fly machine reached from Europe or the US. So each run's measurement container is one `docker run --interactive` shell session, and each command is a framed message over that one connection.
- **Start-up isn't the agent's time.** A container is allowed 600 s to print the start marker (`THUNDERJAR_START_TIMEOUT_SECONDS`), because a runtime may be pulling an image. The agent's own `timeoutSeconds` starts only after the marker. A container that never starts is recorded with `failedToStart`, and Thunderjar removes it and stops its local `docker run` client.
- **Uploads are throttled, so the runtime's disk doesn't fill.** A run's slot is free at commit, but its postrun image still has to be pushed. New runs wait while more than `THUNDERJAR_UPLOAD_BACKLOG_CAP` (default 4) images are waiting to upload, and `THUNDERJAR_UPLOAD_CONCURRENCY` (default 2) are pushed at once.
- **Connection errors are surfaced.** For a failed Docker command, `reasonOf` reports the "Cannot connect to the Docker daemon" or "error during connect" line, truncated to 400 characters, instead of the last line, which for an SSH-based runtime is often a proxy hint.
- **Timeouts are killed with retries.** A timed-out container gets `docker kill` up to 3 times, 2 s apart. If every attempt fails, the local `docker run` client process is killed instead, so the run doesn't wait forever.
- **Secrets.** Secret variables are passed by name (`-e NAME`), and the `docker` client takes the value from your environment, so no value is in a command line. The runtime's daemon necessarily receives them in order to start the container. They are scrubbed from the committed image.
- **Ctrl+C.** Level 1 removes the execution's containers on the runtime by name prefix, and runs `afterExecution`. A push in flight is cancelled by killing its client, and the daemon cancels a push whose client has gone. See "Pressing Ctrl+C mid-run".

### Checking it works

`thunderjar doctor` runs these checks in order and stops at the first failure: the config loads; for a Postgres run data store, that it can be reached and has its tables; for an image store, that Docker has a login for its registry; and, with a runtime, that it can pull from the image store. That last check builds a tiny probe image (`FROM scratch` plus one file) on **your** machine, pushes it to `<repository>:thunderjar-doctor`, and pulls it **through the runtime**. It tests pulling only. It doesn't test the runtime pushing images, which a run also needs, so that is first exercised by a real run.

### Other commands and the runtime

| Command | Uses |
| --- | --- |
| `run` | the runtime, as above |
| `checkout` | the configured runtime, for both `--shell` and the end-state branch, so a postrun image on a remote host can be reached |
| `remeasure` | **not** the configured runtime. It calls `remeasureContainerRun` with its default: your local daemon, pulling each postrun image from the image store (`src/cli/commands/remeasure/remeasure.ts:93`) |
| `purge` | **not** the runtime. Local deletion uses your machine's `docker image rm`. Stored images go through the registry's HTTP API, with the image store's `deleteCommand` if the registry refuses. Images in a remote runtime's own daemon aren't touched |

## Pressing Ctrl+C mid-run

**One press force quits.** There is no wind-down phase. Ctrl+C (SIGINT) and SIGTERM both abort a single signal, `forceQuit`, and everything stops at once. `project-md/human-safe-space/refactor-work/interrupts.md` designs two tiers (1st press: finish what started and start nothing new, 2nd press: force quit), but its own banner says "the interrupts service exists, but we do not have the two tiers. It's all just force quit." The code agrees. `InterruptSwitch.receive` aborts once and ignores later signals (`src/services/Interrupts/Interrupts.ts`), so **a second press does nothing**.

### What runs when you press it

```mermaid
flowchart TD
  P["Ctrl+C or SIGTERM"] --> I["Interrupts: forceQuit aborts, first reason kept"]
  I --> L1["runCommand.onForceQuit<br/>stopping=true, error='Interrupted (SIGINT)'"]
  I --> SCH["scheduler: no new runs"]
  I --> EI["ensureImages: not-yet-started images skipped"]
  I --> RP["each runPermutation: remove its containers"]
  I --> UQ["uploadQueue: cancel pushes, empty the queue"]
  L1 --> RM["docker rm every container of the execution, by name prefix"]
  RM --> AE["afterExecution hook, once"]
  AE --> X["return exit code 130, or 143 for SIGTERM"]
```

The listener is installed only while `run` is in `runCommand`, and removed in its `finally`. A SIGINT listener replaces Node's default exit, so installing it globally would stop every other command from exiting on Ctrl+C.

**Level 1 (`runCommand`).**
1. Marks the state `stopping` and sets `error: "Interrupted (SIGINT)"`, or `(SIGTERM)`. The display shows "Force quitting."
2. Prints `Interrupted (SIGINT): stopping execution <id>'s containers.` to stderr.
3. Removes every container whose name starts with the execution's prefix (`<prefix>-run-<execution id>-`), on the runtime. That covers agent containers and their `-measure-<n>` containers.
4. Runs `afterExecution` once. A guard keyed on the manifest stops level 2 from running it a second time. A failure is printed to stderr.
5. Resolves with exit code 130, or 143 for SIGTERM.

Level 1 **does not wait for the rest of the execution to finish**. It races the running execution against that interrupt promise and returns as soon as steps 1–5 are done. In `run.ts`, any exit code of 128 or more then calls `process.exit`, so whatever is still in flight is cut off: "its containers are gone, and whatever was waiting on them is left behind."

Two edge cases at this level:
- **Before the manifest exists** (still loading config), or in `--dry-run`: there are no containers to remove, so it returns the exit code at once.
- **`--build-only`:** the same code runs as for a full run, so it removes containers by prefix (there are none) and runs `afterExecution`.

### What happens to each run, by where it was

Each level reacts to the signal on its own. Where the code leaves a trace, it records it.

| Where the run is | What happens | What's recorded |
| --- | --- | --- |
| Prerun image not yet built or pulled | image marked `skipped`. An image already building isn't aborted by Thunderjar. The terminal's SIGINT also reaches the `docker` child, as it shares the process group. | nothing |
| Waiting for a slot (or for the upload backlog) | never starts | container run `abandoned: "beforeStart"`, no image |
| Agent running, not yet committed | its container is removed, which ends `docker run` | `abandoned: "running"`, exit code `null`, **no commit, no postrun image** |
| Committed, measuring | measurement containers (`<container>-measure-*`) removed | the run is kept with `outcome: completed` but `error: "Measuring it was cancelled..."`, and **empty `result`** (nothing partial is saved) |
| Committed, in the upload queue or being pushed | queue emptied, and an in-flight push's client is killed, so the daemon cancels the push | the upload fails as "cancelled: Thunderjar was force quit" |

Notes on the table:
- The scheduler checks the signal before starting each run, so queued runs are abandoned. Runs that never started are recorded by `abandonRun` once every worker has stopped.
- A run past the agent but before its record is written (committing, secret search) isn't separately handled: the run proceeds to record, but the measuring step then sees the signal and stops there.
- **A cancelled upload leaves a dangling reference.** The container run record names the image's *stored* name (`<repository>:postrun-e...`) from the moment it's recorded, and a cancelled push doesn't update it. With an image store, a committed run's `postrunImage` can therefore name an image that was never pushed. The image may still be in the runtime's daemon. This matters if you later `remeasure` it, which pulls from the store.
- The run data store is written with abandoned records, so `show` lists them: an abandoned run is left out of every metric (`notMeasured`).

### What state it leaves behind

- **Exit code:** 130 for Ctrl+C, 143 for SIGTERM.
- **Execution record:** `runManifest`'s `finally` writes `status: failed` whenever the signal was aborted (`complete` needs every run completed, no interrupt and no failed upload). The tests of `runManifest` itself check this (`runManifest.test.ts`). **I haven't confirmed it always lands before the process exits**, because level 1 returns without waiting for `runManifest`, and `run.ts` then calls `process.exit`. If it loses that race, the execution would be left as `running` in the store, so a `running` execution that's long dead after an interrupt is a plausible sign of this. This is from reading, not from running a force quit.
- **Docker side:** agent and measurement containers are removed, by name. Committed postrun images stay on the runtime, whether or not they were pushed. Prerun images stay. Thunderjar doesn't delete images from a remote runtime's daemon: `purge` works on your local daemon and the image store only.
- **`afterExecution`** has run, so a runtime started by `beforeExecution` is released.
- **Containers created too late:** a container whose start was given up on may appear after the prefix sweep. `runManifest`'s `finally` sweeps for those too, if it gets to run.

### Is it safe to press it twice?

Pressing again during the clean-up does nothing: the signal is already aborted. If the clean-up itself hangs, for example because the runtime is unreachable and `docker rm` waits, there's no second-press escape hatch in the code. I haven't tested what the terminal does after `unlisten()` has removed the listener, so don't rely on that.

## Run design

A summary of `project-md/human-safe-space/refactor-work/architecture-plan.md`, the session notes for the `run` refactor that `src/runNext/` implements. The plan tags each point **Decided**, **Suggested** (not yet agreed) or **Open**. I keep those tags, and then say where the code differs. The guide above describes the code. This section describes the intent.

### The idea

`run` is a pipeline of three levels. Each does one job and hands a plain data structure to the next. Lower levels never print. They write to an application-state store, and an injected displayer renders it. Every dependency (clock, Docker, filesystem and the rest) is built once in a composition root, `main`, and passed down. Nothing below it reads `process.env` or builds a real adapter.

```mermaid
flowchart TD
  main["main: builds Dependencies once"] --> L1
  L1["Level 1: runCommand<br/>options, test case lookup, displayer"] -->|"TestCaseConfig, mode"| L2
  L2["Level 2: runTestCase<br/>plan (pure), ensureImages"] -->|"Manifest"| L3
  L3["Level 3: runManifest<br/>scheduler + upload queue"] -->|"PlannedRun"| RP["runPermutation"]
  RP --> UQ["UploadQueue"]
  RP --> state[("state")] 
  state --> disp["Displayer"]
```

### The levels

| Level | Signature | Job | Plan status |
| --- | --- | --- | --- |
| 1: `runCommand` | `(testCaseName, options, deps)` | Splits options into three kinds. Looks the test case up on disk. Owns the displayer: `setMode`, `start`, and `stop` in a `finally`. | Decided |
| 2: `runTestCase` | `(config, deps, mode)` | `plan`, then `ensureImages`, stopping early for `--dry-run` or `--build-only`. | Decided |
| `plan` | `(config, { concurrency }) → Manifest` | Computes every permutation and run. **Pure**: a function of the resolved config and the concurrency value. | Decided |
| `ensureImages` | `(manifest, deps)` | Builds the pre-run images that don't exist. | Decided |
| 3: `runManifest` | `(manifest, deps)` | Creates the upload queue and the scheduler, runs the scheduler over the manifest, then drains the uploads. | Decided |
| `runPermutation` | `(run, deps, uploads) → RunRecord` | One run's lifecycle. **Must never throw.** | Decided |

**Level 1's three kinds of option:**
- *Overrides* (`--iterations`, `--harness-model`) are merged into `TestCaseConfig`.
- *Mode* (`--dry-run`, `--build-only`) goes to level 2 and never enters the config.
- *Output* (`--json`) sets the displayer's mode and goes no further.

**The manifest** lists the permutations and the image each needs. The plan suggests it holds:
- an execution ID (a ULID), the test case name and the concurrency;
- per permutation: the permutation hash (one-to-one with a pre-run image), each parameter's value, apply-function text and parameter hash in layer order, and the pre-run image reference;
- per run: a run ID `<execution id>-<permutation hash>-i<n>`, its permutation hash and its iteration.

**Decided:** "needs building" is *not* in the manifest. It lists every image the runs need, and `ensureImages` works out what's missing. That keeps `plan` pure, at the cost that `--dry-run` shows which images are needed, not which would be built.

**A run (`runPermutation`)**, as the plan draws it: start the container from the pre-run image, inject secrets from `Env`, run the agent script, wait, commit as a post-run image, then **upload and measure in parallel**. Measuring happens in a throwaway container from the post-run image, so what's uploaded is exactly what the agent left. The upload goes through the queue so the run's slot frees immediately. Results go to the run data store. A run that crashes or times out is not measured but is still recorded, with cost, tokens and time. Abandoned runs (interrupted, or never started) are also recorded. **Decided:** there's no separate status for "never started": it's `abandoned` too.

### The services

**Decided:** pure dependency injection with no framework. `main` builds everything up front. Constructing a Docker service doesn't connect or authenticate, so a dry run pays nothing.

| Service | What it is |
| --- | --- |
| `env` | settings from `process.env`: concurrency, upload backlog cap, log path, secrets |
| `clock`, `random`, `fs` | time and timers, randomness, the filesystem |
| `hostDocker` | Docker on the machine where you type `thunderjar run` |
| `runtimeDocker` | Docker where containers run, with its target chosen by the Thunderjar config |
| `logger` | writes logs to `env.logPath` |
| `state` | the run-state store |
| `displayer` | shows the state: polled each second when interactive, JSON on exit with `--json` |
| `stdout`, `stderr` | output streams |
| `interrupts` | abort signals for Ctrl+C |
| `runStore` | the run data store: run records and measurements |

**Two Docker services.** *Suggested:* they are two instances of one interface, `DockerService`, not two ports. The composition root decides what each points at. For a fully local run both can be the same daemon. In tests both are a `FakeDockerService`, so a test can assert which one an operation went to. The suggested split, "to confirm":

| Operation | Host | Runtime |
| --- | --- | --- |
| Inspect which images exist on the remote or registry | yes | |
| Build missing pre-run images | | yes |
| Pull pre-run images | | yes |
| Start the container, inject secrets, run the agent | | yes |
| Commit the image | | yes |
| Push the committed image | | yes |

*Suggested:* no separate registry service. Registry operations are methods on `DockerService`, unless uploads someday go somewhere that isn't a Docker registry.

**Displayer and state.** *Decided:* lower levels call `state.update(...)` and never print. The displayer polls the state, or prints JSON at the end. `--dry-run` goes through the displayer too, so there is no separate manifest printer, and `--dry-run --json` prints the manifest as JSON. Tests assert on state, and render state to text separately.

**Interrupts service.** *Suggested:* not specific to `run`. It turns Ctrl+C into two abort signals, `windDown` (1st press: finish what started, start nothing new) and `forceQuit` (2nd: stop everything), and each long-running command reacts in its own way. `FakeInterrupts.press()` drives it in tests. The plan's Ctrl+C table has committed runs finishing their measurements and uploads on the first press. See "Pressing Ctrl+C mid-run" for what the code does instead.

### The scheduler

**Decided:** the scheduler runs each task itself, with **one worker per concurrency slot**. A worker starts its next run only when its current one finishes. It knows a slot is free because it is awaiting that task. *Concurrency* is part of the manifest, read from an environment variable through `Env`, and passed into `plan` so `plan` stays pure.

*Suggested* behaviours:
- **Prompt-cache grouping.** Iterations of one permutation run close together. The first gets a few seconds (the plan's sketch: 5 s) to write the prompt cache before the rest start. The plan notes Anthropic's default cache TTL is 5 minutes, refreshed on each hit.
- **Backpressure.** Committed images waiting to be pushed use disk, so new runs pause while the upload backlog is over `uploadBacklogCap`. The scheduler is given an `isBackedUp()` function and polls it.

Caveats the plan records:
- `runPermutation` must never throw. A throw would kill that worker, and `Promise.all` would reject early while other workers kept running containers that nobody waits for. So failures come back as a `RunRecord` with a crashed status.
- **Workers can sit idle during warm-up.** If the next run belongs to a permutation that's still warming up, the worker waits instead of skipping ahead. That is simpler, but wastes slots. **Open:** whether to pick the next ready run instead.

**Upload queue.** *Suggested:* a separate queue with its own concurrency limit and an interface of `enqueue`, `backlog` and `drain`. `forceQuit` cancels pushes and makes `drain` resolve.

### Still open in the plan

- Whether a failed measurement is a run status, or just a missing metric.
- What `--json` prints: the final `RunState`, the `RunRecord[]`, or a dedicated result shape.
- Where logs live, and whether the path belongs in `Env` or in the Thunderjar config.
- Whether a worker should skip ahead of a warming-up permutation.

### Where the code differs from the plan

`src/runNext/AGENTS.md` lists some of these differences itself. I found the rest by comparing the plan with the code.

| Plan | Code |
| --- | --- |
| Two-tier interrupts: `windDown` then `forceQuit` | One signal, `forceQuit`. The first Ctrl+C force quits. `windDown` doesn't exist. The scheduler stops on `forceQuit`. |
| `runCommand` calls `dispose()` | `interrupts.listen()` returns a stop function, called in `finally`. |
| `ensureImages(manifest, deps)`, `runManifest(manifest, deps)` | They also take the `TestCaseConfig`, because the manifest is data only. The Dockerfiles and the harness functions stay in the config. |
| `plan` reads only the config | `TestCaseConfig` carries everything read from the project: each permutation hashed, with its harness's functions, and the task's measurements. So nothing below level 1 reads the project, except to build an image. |
| Concurrency, backlog cap and warm-up in `Env` | A separate `RunSettings` (`settings`), because it's open whether these move onto `Env`. The warm-up is `THUNDERJAR_CACHE_WARMUP_MS` (default 5000), not a constant. |
| `logger` in `Dependencies` | Not there. Modules take one with `moduleLogger`, like the rest of `src/`. |
| `Dependencies` as listed | Also has a `tracer` (spans, sent to Honeycomb only if a key is set), `runStoreLocation`, and two extra upload settings. |
| Run store is Postgres | SQLite or Postgres, per the config. |
| Run ID uses the permutation hash | It uses the 8-character abbreviation. |
| `PlannedParameter` carries the apply-function text | No `apply` source. Parameters aren't loaded that way yet. |
| Measurement failure is open | A failed measurement is an error on the run (`Measuring it failed: ...`). The run's outcome stays `completed`. |
| First Ctrl+C lets committed runs finish measuring and uploading | They don't: measurement containers are removed and pushes cancelled at once. |

## Roadmap

From `project-md/roadmap.md`, checked against the code where I could. The file is a loose bullet list. It marks items with emoji (‼️, 🍳, 😴, 👐, 🪖) but has no legend, so I've kept the markers beside each item without guessing what they mean. Several items are already built, so read it as a partly stale to-do list. The "In the code?" column is from searching `src/`, and I haven't run anything.

### The `run` command

| Roadmap item | Marker | In the code? |
| --- | --- | --- |
| `--max-cost`: stop starting iterations once spent | 😴 🍳 | No sign of it. |
| Spend cap: stop an execution past a token cost limit (under "general") | 😴 🪖 | No sign of it. Same idea as `--max-cost`. |
| Rerun only the failed iterations of an execution | 😴 🍳 | No sign of it. |
| Show image build status in the table (issue #157) | ‼️ 🍳 | Partly. The run state tracks per-image status (`checking`, `building`, `pulling`, `pushing`, `ready`, `failed`, `skipped`), and `--timings` shows phase durations. I didn't check whether the live table renders per-image status. |
| Graceful abort: a Ctrl+C'd run should still save the images it already had | none | Not built. It's all force quit: see "Pressing Ctrl+C mid-run". The two-tier design is written up in `interrupts.md`. |
| Arbitrary test case runs, e.g. `run the-test-case --harness-model="claude-code/haiku,opencode/haiku"` | none | Partly. `run` already has `--harness-model`, `--base-image`, `--code-state`, `--prompt-set`, `--initial-prompt` and `--iterations`. Each takes a comma-separated list of names that must already exist in `.thunderjar/`, and the test case still has to exist. So not yet "arbitrary". |
| `--local` removed, replaced by an env var with multiple configurations | none | I found no `--local` flag in the source. |
| Task `dependsOn` code states: reject test cases pairing it with any other | 😴 🍳 | No sign of it. |
| Network policy for run containers | 👐 🪖 | No sign of it. |
| MCP calls: a fake MCP server that records what was called | 😴 🪖 | No sign of it. |

**Remote runs** (own heading in the roadmap):
- Remote-run performance, in the roadmap's words: "often the _pushing_ becomes a bottleneck". The code already throttles uploads (see "Remote runtimes"), which is probably the first step.
- A scheduler driven by a manifest, "so that not all the post run images are pushing at the same time". The `plan`/`Manifest` split and the upload backlog cap in `runNext` look like that design, partly built.
- Using subscriptions to do runs. Claude Code's `requiredEnv` already accepts `CLAUDE_CODE_OAUTH_TOKEN` as an alternative to an API key, so at least a subscription token for Claude Code is accepted. The roadmap item may mean more than that.
- Batch runs: scheduling several test cases in one big batch. No sign of it.

### The CLI

| Roadmap item | Marker | In the code? |
| --- | --- | --- |
| `checkout`: take a run's saved postrun image, run it, SSH inside | none | Built. `checkout --shell` opens a shell in the postrun image on the configured runtime. Without `--shell` it brings the end state back as a local branch `thunderjar/run/<test case>/<execution>/<run>`. |
| `restore`: a run's end state as a local branch (with a note that "restore" may be a bad name) | 👐 🍳 | That is the `checkout` branch behaviour above. It looks like the planned `restore` landed under the `checkout` name. |
| `remeasure`: apply current measurements to past postrun images | 👐 🍳 "planned, not built" | Built (`src/cli/commands/remeasure/`). The roadmap line is out of date. |
| Purging: prerun and postrun images from local and the container store, and capture refs from local and remote | none | Mostly built: `purge` removes images from the daemon and the image store, and there's a `purge capture` for capture refs. I didn't check coverage of every combination. |
| Browser view: run agent's transcript, code diff, final output | none | `view` exists as a command. I didn't check whether these three are shown. |

### Measurements

All under "Measurement instruments":

| Roadmap item | In the code? |
| --- | --- |
| Skill invoked: detect if a skill was invoked, needing per-harness configuration | Built: the `skillInvoked` instrument, with a `collectSkillsInvoked` collector per harness. |
| Tool call, "as above" | Built: `toolCalled`, with `collectToolCalls` per harness. |
| Conversation contains: search the agent's session logs for certain text | Not built. There's no such instrument among the eleven. `replyMatches` only reads the final reply. |
| Commits: list all the commits so they can be assessed one by one, e.g. a red-green TDD check that commit 1 only touched tests and commit 2 only the code | An instrument called `commits` exists. I haven't read it, so I can't say whether it does the per-commit checks the roadmap describes. |

Also in the roadmap and related to measurements:
- Documentation: "writing measurements (instrument → metrics → stat)" is marked ‼️ 🍳. That is the chain the "Measurements" section here describes.
- Helpers: `codeStateAtTagOrBranch`, `codeStateAtCommit`, `promptSetAtTagOrBranch` and `promptSetAtCommit`. The code has `codeStateGitCheckout`, which takes a commit, branch or tag, so the code-state ones look covered under a different name. I didn't check prompt sets.
- "Ship `codex`, `copilot`, `opencode` helpers like `claudeCode`" (‼️ 🍳). `copilot` and `opencode` helpers exist under `src/helpers/harness/`, and `copilot` is exported from the package's API. I saw no `codex` one.

### Other items

- **Skills** (agent skills for this tool): `tj-interpret-results` (reads `show --json` and says which permutation won, 😴 🍳), `tj-iterate` (tweak a promptset, run, compare, repeat, 😴 🍳) and `tj-remote-setup` (walks through image store, run data store and runtime, 👐 🍳). Also reworking quick-capture to share a mechanism with `tj-oneshot`.
- **Tooling:** real-agent tests for Codex, Copilot and OpenCode (👐 🍳).
- **Documentation:** a root README (‼️ 🍳, "there's none, so the npm and GitHub pages are blank"; a `README.md` exists but is only 128 bytes, so it's still effectively a stub), getting started past `init`, installing the tj skills, and guides on tweaking skill descriptions and comparing models. Also a security disclosure page, and docs for helper functions, "how ready is this", remote runs and capture. `docs/remote-runtimes/index.md` is currently "TODO".
- **Prompt set application:** a note that composing prompt sets (with something like `compose-md`) "could" be done, but the author doesn't want to maintain it.

## Unchecked or open

- I read the code and did not execute a run, so the description comes from reading only.
- `src/execution/` also holds helpers that `remeasure` and `purge` use (`remeasure.ts`, `purge.ts`). I haven't traced those. They're the likely next section.
- I've now read `architecture-plan.md` and `interrupts.md`, and compared them with the code in "Run design" and "Pressing Ctrl+C mid-run". The plan's file-level claims (for example its sketches of function signatures) are summarised, not checked line by line.
- The `ApplicationState` and displayer rendering aren't covered in depth.

## Suggested next sections

1. Writing a harness: what `applyParameter`, `collectReply`, `collectTokenCosts`, `collectToolCalls` and `collectSkillsInvoked` must do.
2. The eleven instruments, one by one: configs, values and default scores.
3. Image stores and cleanup: `purge`, the registry API and `deleteCommand`.
4. State, displayer and tracing.
