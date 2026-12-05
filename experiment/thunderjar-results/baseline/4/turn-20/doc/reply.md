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

**Code:** `src/cli/commands/run/run.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`

`thunderjar run <test case>` loads a test case from `.thunderjar/test-cases/`. It expands the test case into permutations (the cross product of its parameter lists), and hashes each one. It builds one Docker **prerun image** per distinct image hash, with the agent, code, prompts and run script baked in. Then, for each iteration of each permutation, it starts a container from that image and lets the agent run. It `docker commit`s the container into a **postrun image**. It takes the task's measurements in throwaway containers started from that postrun image, and writes everything to the run data store (SQLite by default, or Postgres).

## The pipeline

**Code:** `src/cli/commands/run/run.ts`, `src/runNext/AGENTS.md`, `src/runNext/types.ts`, `src/services/ApplicationState/ApplicationState.ts`, `src/services/Displayer/Displayer.ts`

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

**Code:** `src/runNext/`

### 0. Wiring: `src/cli/index.ts`

**Code:** `src/cli/commands/run/run.ts` (`dependencies`), `src/cli/services.ts`, `src/cli/program.ts`, `src/runNext/types.ts` (`Dependencies`, `RunSettings`)

`main` builds every service once: Docker (host and runtime), the run data store (opened lazily), clock, random, state, displayer, tracer, interrupts and `runSettings`. It passes them to `createProgram`. `createRunCommand` (`src/cli/commands/run/run.ts`) renames a few of them into `Dependencies` (`src/runNext/types.ts`) and calls `runCommand`. Nothing below builds a service itself.

`runSettings` comes from environment variables:

| Variable | Meaning | Default |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | containers at once | the runtime's concurrency, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | new runs wait while more images than this await upload | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | postrun images pushed at once | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | head start for each permutation's first run | 5000 |

### 1. Level 1: `runCommand` (`src/runNext/runCommand/runCommand.ts`)

**Code:** `src/config/loader.ts`, `src/config/projectConfig.ts` (`loadProjectConfig`), `src/config/testCase.ts` (`loadTestCase`), `src/config/requiredEnv.ts` (`checkRequiredEnv`), `src/config/measurements.ts` (`loadMeasurements`), `src/execution/planExecution.ts` (`planExecution`), `src/execution/hashPermutations.ts`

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

**Code:** `src/runNext/plan/plan.ts` (`plan`), `src/runNext/hooks/hooks.ts`, `src/execution/runtimeHooks.ts`, `src/execution/images.ts` (image and container names)

1. `plan` is pure. It turns the config into a `Manifest`: every permutation and every run, with their image names and IDs. The execution ID is a ULID passed in from `deps.random`. A run ID is `<execution id>-<short permutation hash>-i<n>`. A `--dry-run` stops here, and the displayer shows the manifest.
2. The runtime's `beforeExecution` hook runs. An `afterExecution` hook is guaranteed in `finally`.
3. `ensureImages` runs. `--build-only` stops after it.
4. `runManifest` runs.

### 3. Images: `ensureImages` (`src/runNext/ensureImages/ensureImages.ts`)

**Code:** `src/execution/prerunBuilds.ts` (`buildPrerunImage`), `src/execution/prerunDockerfile.ts`, `src/docker/docker.ts` (`buildImage`, `pushImage`, `pullImage`), `src/execution/inParallel.ts`

Permutations that share an image hash share one prerun image. For each distinct image:

- With no image store, it builds the image unless the runtime already has it.
- With an image store, it first checks whether the runtime already has the stored tag. If not, it pulls the tag from the registry if it exists there. Otherwise it builds the image and pushes it.
- Builds run `buildConcurrency` at a time.

A build (`src/execution/prerunBuilds.ts`) assembles a temporary context folder: the Dockerfile plus each folder parameter's `files/` directory. It builds the image, then deletes the folder. The Dockerfile and the image hash are made earlier, in level 1: see [From test case to prerun images](#from-test-case-to-permutations-and-prerun-images).

### 4. Level 3: `runManifest` (`src/runNext/runManifest/runManifest.ts`)

**Code:** `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/execution/saveSummary.ts`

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

**Code:** `src/docker/docker.ts` (`runContainer`, `commitContainer`, `readContainerFile`), `src/execution/runScript.ts` (`timedRun`), `src/execution/containerRun.ts` (`parseExecution`), `src/execution/secretSearch.ts`, `src/execution/measure.ts`, `src/execution/measurementContext.ts`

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

**Code:** `src/services/RunDataStore/RunDataStore.ts`, `src/services/RunDataStore/migrations.ts`, `src/cli/dataDir.ts` (`openStore`)

`src/services/RunDataStore/RunDataStore.ts` has two tables, `executions` and `container_runs`. Each row is a JSON record keyed by execution ID, and for container runs also by permutation and iteration. The backend is SQLite at `.thunderjar/.data/runs.sqlite` by default, or `--data-dir`. It can be a shared Postgres database if `thunderjar.config.ts` says so, and `db migrate` creates its tables.

An execution therefore leaves:
- one execution record, with its status, the matrix shape and any overrides;
- one container run record per iteration, with measures;
- one postrun image per run, kept in the local daemon and, with an image store, in the registry.

## From test case to permutations and prerun images

**Code:** `src/execution/hashPermutations.ts`, `src/config/permutations.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/planExecution.ts`

This all happens in level 1, inside `resolveTestCase`, before anything is built. The work is in `src/execution/hashPermutations.ts` (called through `planExecution`), with the matrix in `src/config/permutations.ts`.

### Step 1: expand the matrix

**Code:** `src/config/permutations.ts` (`AXES`, `expandPermutations`, `parsePair`)

A test case has five list-valued axes, in this order (`AXES`): `baseImage`, `codeState`, `promptSet`, `harnessModel`, `initialPrompt`. `task` and `iterations` are single values, not axes. `expandPermutations` takes the cross product, with the last axis varying fastest. Permutations are numbered from 1 in that order. A `harnessModel` entry is a pair like `claude-code-2.1.311/claude-opus-5-5`: `parsePair` splits it at the first `/` into the harness folder and the model ID.

The number of runs is permutations × `iterations`. Iterations of a permutation share everything below, including its image.

### Step 2: load, resolve, render, hash

**Code:** `src/execution/hashPermutations.ts` (`hashPermutations`), `src/execution/prerunDockerfile.ts` (`renderFragment`, `joinFragments`), `src/config/loader.ts` (`loadDeclaration`)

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

**Code:** `src/execution/hashPermutations.ts` (the `sha256(JSON.stringify(...))` calls), `src/config/measurements.ts` (the measurement `contentHash`)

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

**Code:** `src/execution/images.ts`, `src/runNext/plan/plan.ts` (`runIdOf`), `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/scheduler/scheduler.ts`, `src/execution/purge.ts`, `src/cli/commands/show/show.ts`, `src/execution/aggregate.ts`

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

**Code:** `src/runNext/runPermutation/runPermutation.ts`, `src/docker/docker.ts`, `src/execution/runScript.ts`, `src/api/files.ts`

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

**Code:** `src/execution/runScript.ts` (`timedRun`, `START_MARKER`), `src/docker/docker.ts` (`runContainer`, `killTimedOut`, `startTimeoutSeconds`), `src/api/files.ts` (`writeRunScript`, `writePrompt`, `writeModel`), `src/helpers/harness/claudeCode/claudeCode.ts` (`CLAUDE_CODE_COMMAND`)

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

**Code:** `src/docker/docker.ts` (`readContainerFile`), `src/execution/containerRun.ts` (`parseExecution`), `src/execution/reply.ts` (`collectReply`), `src/execution/tokenCosts.ts` (`collectTokenCosts`), `src/execution/agentOutput.ts` (`storedStderr`)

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

**Code:** `src/docker/docker.ts` (`commitContainer`, `scrubbedEnvChanges`), `src/execution/secretSearch.ts` (`searchableSecrets`, `searchForSecrets`), `src/execution/images.ts` (`postrunImage`, `storedPostrunImage`)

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

**Code:** `src/api/declarations.ts` (`declareMeasurement`), `src/config/measurements.ts`, `src/instruments/`, `src/execution/measure.ts`, `src/execution/aggregate.ts`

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

**Code:** `src/api/declarations.ts` (`declareMeasurement`, `Metric`, `Stat`), `src/config/measurements.ts` (`checkMeasurements`, `checkMetrics`), `src/instruments/instruments.ts`, `src/instruments/instrument.ts`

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

**Code:** `src/execution/measure.ts` (`measureContainerRun`), `src/execution/measurementContext.ts` (`openMeasurementContext`), `src/docker/shellSession.ts` (`openShellSession`), `src/instruments/shell/shell.ts`, `src/execution/remeasure.ts`, `src/cli/commands/remeasure/remeasure.ts`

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

**Code:** `src/execution/aggregate.ts` (`aggregatePermutation`), `src/execution/scoreOf.ts` (`scoreOf`), `src/execution/executionSummary.ts` (`summariseExecution`), `src/cli/format.ts` (`showStat`), `src/cli/commands/show/show.ts`, `src/cli/commands/view/view.ts`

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

**Code:** `src/config/projectConfig.ts`, `src/api/declarations.ts`, `src/cli/dataDir.ts`, `src/cli/overrides.ts`

Configuration lives in four places: `.thunderjar/thunderjar.config.ts` (project-wide), the test case file, command-line flags, and environment variables.

### `thunderjar.config.ts`

**Code:** `src/config/projectConfig.ts` (`loadProjectConfig`), `src/api/declarations.ts` (`ConfigDeclaration`, `ImageStore`, `RuntimeConfig`, `BuildOptions`), `src/cli/commands/init/scaffold.ts`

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

**Code:** `src/cli/dataDir.ts` (`openStore`), `src/services/RunDataStore/RunDataStore.ts`, `src/services/RunDataStore/migrations.ts`, `src/cli/commands/db/db.ts`, `src/cli/program.ts` (log file)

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

**Code:** `src/cli/index.ts`, `src/cli/program.ts`, `src/docker/docker.ts`, `src/config/requiredEnv.ts`

Environment variables are read in a few places: the run settings and tracing key in `src/cli/index.ts`, the log options in `src/cli/program.ts`, the Docker binary and container start timeout in `src/docker/docker.ts`, and whichever names your config, test case or harness gives (`urlEnv`, `build.secrets`, `secretEnv`, `requiredEnv`).

## Remote runtimes

**Code:** `src/cli/index.ts`, `src/services/Docker/Docker.ts`, `src/docker/docker.ts`, `src/runNext/ensureImages/ensureImages.ts`

A remote runtime moves the heavy part of a run, building images and running agent containers, off your machine. Thunderjar stays on your machine and drives the remote Docker daemon through the `docker` CLI. This section describes only what the source does today. The repo's own docs page for this (`docs/remote-runtimes/index.md`) is still "TODO".

### What "remote" means

**Code:** `src/cli/index.ts`, `src/services/Docker/Docker.ts` (`createDockerService`), `src/docker/docker.ts` (`localRuntime`, `remoteRuntime`), `src/config/projectConfig.ts` (`runtimeProblem`), `.thunderjar/thunderjar.config.ts`, `.thunderjar/fly-client/index.ts`

Thunderjar has no remote protocol of its own. A runtime is a command prefix, `runtime.command` in `thunderjar.config.ts`, that is put in front of every Docker subcommand: `["docker", "--context", "cloud"]`, `["docker", "-H", "ssh://me@build-host"]`, `["podman", "--remote"]`. Anything that takes the `docker` CLI's arguments works. Connection setup, SSH keys and the registry login *on the runtime* are yours to arrange.

`src/cli/index.ts` builds two Docker services:

- **`hostDocker`:** `docker` (or `$THUNDERJAR_DOCKER`) on your machine, pull policy `never`.
- **`runtimeDocker`:** `runtime.command`, pull policy `missing`. With no `runtime` in the config it is `hostDocker` itself, so local and remote runs share the same code.

The config loader rejects a `runtime` with no `imageStore`, because the runtime can't see images in your local daemon: they travel through the registry.

**A worked example in this repo.** When `THUNDERJAR_REMOTE=1`, this repo's own `.thunderjar/thunderjar.config.ts` sets `runtime.command` to `["bun", "./.thunderjar/fly-client/index.ts", "docker"]`, an image store on ghcr.io, and `runtime.concurrency` and `build.concurrency` from `FLYIO_INSTANCE_SIZE` × `CONCURRENCY_RATIO` (defaults 16 and 2, so 32). According to its header comment, that script creates a Fly machine if missing, starts it on the first `docker` command, and stops it when idle. It also has `up`, `stop`, `destroy`, `status` and `prune` subcommands. That config sets no `beforeExecution` or `afterExecution`. I read only the script's header, not its code.

### Which machine does what

**Code:** `src/runNext/runCommand/runCommand.ts` (`preflight`), `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/docker/docker.ts`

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

**Code:** `src/runNext/runTestCase/runTestCase.ts`, `src/execution/runtimeHooks.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`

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

**Code:** `src/docker/shellSession.ts`, `src/docker/docker.ts` (`startTimeoutSeconds`, `reasonOf`, `killTimedOut`, `giveUpStarting`), `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/scheduler/scheduler.ts`

- **Round trips cost.** A source comment in `src/docker/shellSession.ts` puts a `docker exec` at about 1.8 s on a Fly machine reached from Europe or the US. So each run's measurement container is one `docker run --interactive` shell session, and each command is a framed message over that one connection.
- **Start-up isn't the agent's time.** A container is allowed 600 s to print the start marker (`THUNDERJAR_START_TIMEOUT_SECONDS`), because a runtime may be pulling an image. The agent's own `timeoutSeconds` starts only after the marker. A container that never starts is recorded with `failedToStart`, and Thunderjar removes it and stops its local `docker run` client.
- **Uploads are throttled, so the runtime's disk doesn't fill.** A run's slot is free at commit, but its postrun image still has to be pushed. New runs wait while more than `THUNDERJAR_UPLOAD_BACKLOG_CAP` (default 4) images are waiting to upload, and `THUNDERJAR_UPLOAD_CONCURRENCY` (default 2) are pushed at once.
- **Connection errors are surfaced.** For a failed Docker command, `reasonOf` reports the "Cannot connect to the Docker daemon" or "error during connect" line, truncated to 400 characters, instead of the last line, which for an SSH-based runtime is often a proxy hint.
- **Timeouts are killed with retries.** A timed-out container gets `docker kill` up to 3 times, 2 s apart. If every attempt fails, the local `docker run` client process is killed instead, so the run doesn't wait forever.
- **Secrets.** Secret variables are passed by name (`-e NAME`), and the `docker` client takes the value from your environment, so no value is in a command line. The runtime's daemon necessarily receives them in order to start the container. They are scrubbed from the committed image.
- **Ctrl+C.** Level 1 removes the execution's containers on the runtime by name prefix, and runs `afterExecution`. A push in flight is cancelled by killing its client, and the daemon cancels a push whose client has gone. See "Pressing Ctrl+C mid-run".

### Checking it works

**Code:** `src/cli/commands/doctor/doctor.ts`, `src/execution/runtimeProbe.ts` (`probeRuntime`)

`thunderjar doctor` runs these checks in order and stops at the first failure: the config loads; for a Postgres run data store, that it can be reached and has its tables; for an image store, that Docker has a login for its registry; and, with a runtime, that it can pull from the image store. That last check builds a tiny probe image (`FROM scratch` plus one file) on **your** machine, pushes it to `<repository>:thunderjar-doctor`, and pulls it **through the runtime**. It tests pulling only. It doesn't test the runtime pushing images, which a run also needs, so that is first exercised by a real run.

### Other commands and the runtime

**Code:** `src/cli/commands/checkout/checkout.ts`, `src/cli/commands/remeasure/remeasure.ts`, `src/execution/remeasure.ts` (`remeasureRuntime`), `src/cli/commands/purge/purge.ts`, `src/execution/purge.ts`, `src/docker/localImages.ts`, `src/docker/registry.ts`

| Command | Uses |
| --- | --- |
| `run` | the runtime, as above |
| `checkout` | the configured runtime, for both `--shell` and the end-state branch, so a postrun image on a remote host can be reached |
| `remeasure` | **not** the configured runtime. It calls `remeasureContainerRun` with its default: your local daemon, pulling each postrun image from the image store (`src/cli/commands/remeasure/remeasure.ts:93`) |
| `purge` | **not** the runtime. Local deletion uses your machine's `docker image rm`. Stored images go through the registry's HTTP API, with the image store's `deleteCommand` if the registry refuses. Images in a remote runtime's own daemon aren't touched |

## Pressing Ctrl+C mid-run

**Code:** `src/services/Interrupts/Interrupts.ts`, `src/services/Io/Io.ts` (`onStop`), `src/runNext/runCommand/runCommand.ts`, `src/cli/commands/run/run.ts`

**One press force quits.** There is no wind-down phase. Ctrl+C (SIGINT) and SIGTERM both abort a single signal, `forceQuit`, and everything stops at once. `InterruptSwitch.receive` aborts once and ignores later signals (`src/services/Interrupts/Interrupts.ts`), so **a second press does nothing**.

### What runs when you press it

**Code:** `src/runNext/runCommand/runCommand.ts` (`onForceQuit`), `src/runNext/hooks/hooks.ts`, `src/docker/docker.ts` (`removeContainersNamed`), `src/services/Displayer/renderRun/renderRun.ts`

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

**Code:** `src/runNext/runPermutation/runPermutation.ts` (`runContainer`, `abandonRun`), `src/runNext/scheduler/scheduler.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/docker/docker.ts` (`pushImage`)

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

**Code:** `src/runNext/runManifest/runManifest.ts`, `src/cli/commands/run/run.ts`, `src/runNext/runManifest/runManifest.test.ts`

- **Exit code:** 130 for Ctrl+C, 143 for SIGTERM.
- **Execution record:** `runManifest`'s `finally` writes `status: failed` whenever the signal was aborted (`complete` needs every run completed, no interrupt and no failed upload). The tests of `runManifest` itself check this (`runManifest.test.ts`). **I haven't confirmed it always lands before the process exits**, because level 1 returns without waiting for `runManifest`, and `run.ts` then calls `process.exit`. If it loses that race, the execution would be left as `running` in the store, so a `running` execution that's long dead after an interrupt is a plausible sign of this. This is from reading, not from running a force quit.
- **Docker side:** agent and measurement containers are removed, by name. Committed postrun images stay on the runtime, whether or not they were pushed. Prerun images stay. Thunderjar doesn't delete images from a remote runtime's daemon: `purge` works on your local daemon and the image store only.
- **`afterExecution`** has run, so a runtime started by `beforeExecution` is released.
- **Containers created too late:** a container whose start was given up on may appear after the prefix sweep. `runManifest`'s `finally` sweeps for those too, if it gets to run.

### Is it safe to press it twice?

**Code:** `src/services/Interrupts/Interrupts.ts` (`InterruptSwitch.receive`)

Pressing again during the clean-up does nothing: the signal is already aborted. If the clean-up itself hangs, for example because the runtime is unreachable and `docker rm` waits, there's no second-press escape hatch in the code. I haven't tested what the terminal does after `unlisten()` has removed the listener, so don't rely on that.

## Run design

**Code:** `src/runNext/`, `src/services/`, `src/cli/index.ts`, `src/cli/services.ts`

How the code under `src/` that implements `thunderjar run` is put together: the levels, the services and the scheduler. This describes what is built, from the source. The code is `src/runNext/` plus the services in `src/services/`, wired in `src/cli/index.ts`.

### The shape

**Code:** `src/cli/index.ts`, `src/cli/commands/run/run.ts`, `src/runNext/types.ts`

`run` is three nested levels. Each takes the data the level above produced and hands a plain data structure down:

```mermaid
flowchart TD
  main["src/cli/index.ts<br/>builds every service once"] --> cmd["createRunCommand<br/>src/cli/commands/run/run.ts"]
  cmd -->|"Dependencies"| L1
  L1["Level 1: runCommand"] -->|"TestCaseConfig, RunMode"| L2
  L2["Level 2: runTestCase"] -->|"Manifest + TestCaseConfig"| L3
  L3["Level 3: runManifest"] -->|"PlannedRun"| RP["runPermutation"]
  RP -->|"CommittedImage"| UQ["uploadQueue"]
  L1 & L2 & L3 & RP & UQ -->|"state.update"| state[("ApplicationState")]
  state -->|"polled"| disp["Displayer"]
```

Three rules hold throughout:
- **Services are built once, at the top.** `src/cli/index.ts` builds all of them. `run.ts`'s `dependencies()` only renames and picks from them (`runSettings` becomes `settings`, `runDataStore` becomes `runStore`, `io.stdout` and `io.stderr` become `stdout` and `stderr`). Nothing below creates a service.
- **Lower levels never print.** They write to the state through `state.update(...)`. The displayer, which level 1 owns, draws it.
- **A run never throws.** `runPermutation` turns every failure into a `RunRecord` with an outcome, and the scheduler also wraps it, so one run can't take down the others.

### The levels

**Code:** `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`

| Level | Function | Takes | Returns | What it does |
| --- | --- | --- | --- | --- |
| 1 | `runCommand` | test case name, `RunOptions`, `Dependencies` | `{ exitCode, records?, error? }` | Splits the options. Starts the displayer and a root tracing span. Listens for Ctrl+C. Resolves the test case. Runs preflight. Calls level 2. Stops the displayer in `finally`. |
| 2 | `runTestCase` | `TestCaseConfig`, `Dependencies`, `RunMode` | `RunRecord[]` or nothing | Calls `plan` for a `Manifest` and puts it in the state. Runs the runtime's hooks. Calls `ensureImages`, then `runManifest`. Stops early for `--dry-run` and `--build-only`. |
| | `plan` | `TestCaseConfig`, `{ concurrency, executionId }` | `Manifest` | Pure: no I/O, and the ID is passed in. Names every permutation, run, image and container. |
| | `ensureImages` | `Manifest`, `TestCaseConfig`, deps | nothing | Pulls or builds each distinct prerun image the runtime lacks. |
| 3 | `runManifest` | `Manifest`, `TestCaseConfig`, `Dependencies` | `RunRecord[]` | Records the execution. Creates the upload queue and the scheduler. Runs every planned run. Drains uploads. Writes the final record. |
| | `runPermutation` | `PlannedRun`, `RunContext`, deps, upload queue | `RunRecord` | One run: agent, collect, commit, secret search, record, then upload and measure. |

**Level 1 splits `RunOptions` three ways** (`splitOptions`). *Overrides* (`--base-image`, `--code-state`, `--prompt-set`, `--harness-model`, `--initial-prompt`, `--iterations`) go into the config. *Mode* (`--dry-run`, `--build-only`; both together is an error) goes to level 2 and never enters the config. *Output* (`--json`) goes only to the displayer. `--concurrency`, `--image-prefix` and `--timings` are used while resolving the config or the state.

**`TestCaseConfig`** is everything read from the project that an execution needs: the test case with overrides applied, the project config (image store, build options, runtime hooks), the concurrency, each permutation already hashed, with its harness's functions, and the task's measurements. That is why `plan` can be pure, and why nothing below level 1 reads the project except to build an image.

**`Manifest`** is data only, so `--dry-run --json` can print it. It holds the execution ID, test case name, task, concurrency, build concurrency, image prefix, image store, overrides, and then:
- per permutation: its number, permutation hash, image hash, each parameter's value and hash in layer order, model ID, harness version, prerun image name (and stored name with an image store), environment names, `runOptions` and `timeoutSeconds`;
- per run: run ID (`<execution id>-<8 hex of permutation hash>-i<n>`), permutation hash, permutation number, iteration, container name, postrun image name (and stored name).

The Dockerfiles and the harness functions stay in `TestCaseConfig`, so `ensureImages`, `runManifest` and `runPermutation` take it as well as the manifest (`RunContext` is the pair).

**What the manifest leaves out.** It says which images the runs need, not which are missing. `ensureImages` works that out at run time, so `--dry-run` shows needed images, not what would be built.

**Level 3** also wraps the run data store it passes down: every `recordContainerRun` is followed by a queued `saveSummary`. Saves run one at a time, in order, so a slow earlier save can't overwrite a later one. A page reading the store therefore sees the execution update as it goes.

### The services

**Code:** `src/cli/services.ts`, `src/runNext/types.ts` (`Dependencies`), `src/services/ApplicationState/ApplicationState.ts`, `src/services/Displayer/Displayer.ts`, `src/services/Tracer/Tracer.ts`, `src/services/Docker/Docker.ts`, `src/services/RunDataStore/RunDataStore.ts`

All are interfaces in `src/services/<Name>/`, with a real implementation built in `src/cli/index.ts` and a `Fake<Name>` for tests.

| Service | What it gives | Used by `run`? |
| --- | --- | --- |
| `Clock` | `now`, `setTimeout`, `clearTimeout`, `sleep` | yes: timings, scheduler warm-up and polling, displayer polling |
| `Random` | `ulid()` (clock-based), `uuid()`, `bytes()` | yes: the execution ID, from `runTestCase` |
| `Env` | `cwd` and a copy of the environment variables | yes: finding `.thunderjar/`, required variables, secret search |
| `Io` | stdout, stderr, stdin, `onStop` | yes: stdout and stderr streams, and Ctrl+C |
| `Fs` | filesystem reads and writes | built and passed, but nothing in `src/runNext/` uses it |
| `hostDocker`, `runtimeDocker` | two instances of `DockerService`: see below | yes |
| `RunDataStore` | `recordExecution`, `recordContainerRun`, `recordSummary`, queries, `check` | yes, through `runStore` |
| `ApplicationState` | `get()` and `update(fn)` over the run state | yes |
| `Displayer` | `setMode`, `start`, `stop` | yes |
| `Tracer` | `span`, `annotate`, `flush`; spans go to Honeycomb only if `HONEYCOMB_API_KEY` is set | yes |
| `Interrupts` | the `forceQuit` abort signal, and `listen()` | yes |
| `ContainerRunner` | `spawn`, `kill`, `remove` for `docker run` | used inside `src/docker/docker.ts` |

`Dependencies` (`src/runNext/types.ts`) is the subset `run` takes, plus `settings` (a `RunSettings` read from the environment: concurrency, upload backlog cap, upload concurrency and cache warm-up) and `runStoreLocation`. It also has `stdout`, which nothing under `runNext` writes to directly (the displayer writes stdout itself). There is no `logger` field: modules take one with `moduleLogger`.

**The two Docker services** are the same `DockerService` interface built twice. `hostDocker` is the local `docker`. `runtimeDocker` is `runtime.command` from the config with pull policy `missing`, or `hostDocker` itself when there's no runtime. In `run`, `hostDocker` is used only for the registry login check (preflight) and "is this image in the registry" (`ensureImages`). Every other Docker call goes through `runtimeDocker`. See "Remote runtimes".

**The run data store** is `RunDataStore`, opened lazily, so a command that never uses it never fails on it. `run` reads which store from the config, or `--data-dir`.

**Application state** is one immutable object, replaced on each `update`. Its `run` part holds:

| Field | Meaning |
| --- | --- |
| `manifest` | the manifest, once planned |
| `runs[runId]` | a `RunProgress`: status (`queued`, `running`, `committing`, `committed`, `uploading`, `uploaded`, `crashed`, `timedOut`, `abandoned`), times, measuring status (`measuring`, `measured`), the record, an error |
| `images[reference]` | prerun image status: `checking`, `pulling`, `building`, `pushing`, `ready`, `failed`, `skipped` |
| `uploadBacklog` | committed images waiting to upload |
| `mode` | `dry-run` or `build-only`, absent for a full run |
| `execution` | the execution record, once recorded |
| `recordedIn` | where the run data store is |
| `timings` | per phase: count, total ms and longest. Phases are `build`, `pushPrerun`, `pullPrerun`, `agent`, `collect`, `commit`, `secretSearch`, `pushPostrun`, `measure`, each also a tracing span. |
| `showTimings`, `stopping`, `notes`, `error` | `--timings`, Ctrl+C, deprecation warnings and the like, and why it stopped |

**The displayer** has two modes. Interactive (the default) polls the state once a second and redraws a frame in place, but only when stdout is a terminal. Otherwise it draws once, at `stop`. JSON mode prints `Logs: <path>` to stderr at `start` and, at `stop`, the **whole `RunState`** as JSON to stdout. For `--dry-run` that is the manifest alone, under `manifest`. The frame is drawn by `renderRun`, which `src/cli/index.ts` passes in, fitted to the terminal's width while it will be redrawn.

### The scheduler

**Code:** `src/runNext/scheduler/scheduler.ts` (`createScheduler`), `src/runNext/runManifest/runManifest.ts`

`createScheduler` (`src/runNext/scheduler/scheduler.ts`) is handed a clock, a `stop` signal (`forceQuit`), an `isBackedUp()` function and two settings. Its `run(manifest, task, abandon)` works like this:

- **One worker per slot.** There are `min(manifest.concurrency, runs.length)` workers, at least one. They share one counter over `manifest.runs`, which is in plan order, with each permutation's iterations together. A worker takes the next index and runs it. It takes another only when that run finishes. The scheduler is the thing awaiting each task, so it knows a slot is free.
- **Prompt-cache warm-up.** The first run of a permutation (the lead) starts normally. Any other iteration of the same permutation, once a worker has taken it, waits until the lead has *started* and then either `cacheWarmupMs` has passed (default 5000) or the lead has ended, whichever is first. With a warm-up of 0 it doesn't wait. The waiting worker holds its slot and sits idle meanwhile: it doesn't skip ahead to another permutation's run.
- **Backpressure.** Before starting a run, a worker checks `isBackedUp()`, which `runManifest` defines as "more than `uploadBacklogCap` images (default 4) are waiting to upload". While it is true, the worker sleeps for a second at a time (`sleep` wakes early on `stop`).
- **Stopping.** After `stop` aborts, workers take no new runs and wake from any wait. The runs that never started are recorded afterwards, in order, through the `abandon` callback (`abandonRun`, which records them as `abandoned: "beforeStart"`).
- **Failure.** `task(run)` is wrapped: if it rejects, the run's record is `crashed` with the message. That is why one run can't reject the `Promise.all` over the workers.
- **Result.** One record per run, in manifest order.

### The upload queue

**Code:** `src/runNext/uploadQueue/uploadQueue.ts` (`createUploadQueue`)

`createUploadQueue` (`src/runNext/uploadQueue/uploadQueue.ts`) takes the runtime's Docker service, `deps`, a concurrency (`THUNDERJAR_UPLOAD_CONCURRENCY`, default 2) and the `forceQuit` signal. `runPermutation` calls `enqueue({ runId, image, reference })` as soon as a run is committed, if there's an image store. The queue pushes up to its concurrency at once, marking each run `uploading`, then `uploaded`, or recording an error. `backlog()` is waiting plus active, which also feeds the state's `uploadBacklog`. `drain()` resolves when the backlog is empty, or at once on `forceQuit`. A failed push doesn't fail the run. It is kept in `failures()` and makes the execution `failed`. This is what frees a run's slot at commit while the push goes on in the background.

### Where Ctrl+C fits

**Code:** `src/services/Interrupts/Interrupts.ts`

The `Interrupts` service has a single abort signal, `forceQuit`. Level 1 listens only while `run` is in `runCommand`. The scheduler, `ensureImages`, `runPermutation` and the upload queue each react to it themselves. See "Pressing Ctrl+C mid-run".

## Unchecked or open

**Code:** `src/execution/remeasure.ts`, `src/execution/purge.ts`, `src/runNext/`, `src/services/`

- I read the code and did not execute a run, so the description comes from reading only.
- `src/execution/` also holds helpers that `remeasure` and `purge` use (`remeasure.ts`, `purge.ts`). I haven't traced those. They're the likely next section.
- "Run design" is written from `src/` alone. I read `runNext/` and `services/` closely, and the files under `src/docker/` and `src/execution/` that they call. I haven't read every service's real implementation, only the interface and where `run` uses it.
- The `ApplicationState` and displayer rendering aren't covered in depth.

## Suggested next sections

**Code:** `src/helpers/harness/`, `src/instruments/`, `src/docker/registry.ts`, `src/execution/purge.ts`, `src/services/ApplicationState/`, `src/services/Displayer/`, `src/services/Tracer/`

1. Writing a harness: what `applyParameter`, `collectReply`, `collectTokenCosts`, `collectToolCalls` and `collectSkillsInvoked` must do.
2. The eleven instruments, one by one: configs, values and default scores.
3. Image stores and cleanup: `purge`, the registry API and `deleteCommand`.
4. State, displayer and tracing.


## Glossary

**Code:** `src/config/permutations.ts`, `src/api/declarations.ts`, `src/runNext/types.ts`, `src/services/RunDataStore/RunDataStore.ts`, `src/services/ApplicationState/ApplicationState.ts`

Terms in alphabetical order. Where a term is a type or a field, its name in the code is in backticks.

- **Abandoned.** A run that Ctrl+C stopped, or that never started because of it. It is recorded with `abandoned: "running"` (its container was removed before the commit, so it has no postrun image) or `"beforeStart"`. It is never measured.
- **Agent.** The coding program a harness runs inside the container, such as Claude Code, Copilot or OpenCode.
- **Application state.** The one immutable object, `ApplicationState`, that the lower levels of `run` write to with `state.update(...)`. The displayer draws it.
- **`applyParameter`.** A parameter's function that returns its Dockerfile *fragment*.
- **Axis.** One of a test case's five list-valued fields, in this order: `baseImage`, `codeState`, `promptSet`, `harnessModel`, `initialPrompt` (`AXES`). `task` and `iterations` aren't axes.
- **Backlog (upload backlog).** The number of committed postrun images waiting to be pushed, plus those being pushed.
- **Backpressure.** The scheduler holding back new runs while the upload backlog is over its cap, so committed images don't pile up on the runtime's disk.
- **Base image.** A parameter whose fragment starts the Dockerfile with `FROM`. It can also add `runOptions` to each agent container's `docker run`.
- **Build-only.** The mode of `run --build-only`: build, and push, the missing prerun images, then stop.
- **Code state.** A parameter whose fragment puts the codebase in `/workspace`, for example by cloning a commit.
- **Completed.** A run outcome: the agent exited 0 and didn't time out. The other outcomes are `crashed`, `timedOut` and `abandoned`.
- **Composition root.** The one place, `src/cli/index.ts`, that builds every real service. Nothing else reads `process.env` or constructs a real adapter.
- **Container run.** One iteration of one permutation: one agent container, and what is recorded about it (`ContainerRunRecord`). I use "run" for the same thing.
- **Content hash (measurement).** A measurement's hash over its instrument name, the instrument's version, its config and its bundled files. A stored measure with a different hash from the measurement's current one is *stale*.
- **Crashed.** A run outcome: its container never started, the agent exited non-zero, or Docker or the store failed under it.
- **`Dependencies`.** The services and settings level 1 passes down through `run`.
- **Displayer.** The service that shows the application state: redrawn each second on a terminal, or printed as JSON at the end with `--json`.
- **Drain.** Waiting for the upload queue to push everything enqueued, or for a force quit.
- **Dry run.** The mode of `run --dry-run`: plan and show the manifest, and build and run nothing.
- **Execution.** One `thunderjar run` of a test case, with its own ID (a ULID) and an execution record. It contains every run.
- **Execution record.** What the run data store keeps of an execution: IDs, times, matrix shape, overrides and a status of `running`, `complete` or `failed`.
- **Force quit.** What Ctrl+C or SIGTERM does to `run`. Everything stops at once: there is no gentler first stage.
- **Fragment.** The Dockerfile text a parameter's `applyParameter` returns. A permutation's Dockerfile is its fragments joined in a fixed order.
- **Harness.** A parameter that installs an agent at a pinned version, writes the *run script*, and says how to read its output (`collectReply`, `collectTokenCosts` and the like). Claude Code, Copilot and OpenCode have helpers.
- **Harness model pair.** An entry of the test case's `harnessModel` list, written `<harness>/<model>`, such as `claude-code-2.1.311/claude-opus-5-5`.
- **Hook (runtime hook).** The `beforeExecution` and `afterExecution` commands in the config's `runtime`, run once around an execution.
- **Host.** The machine where you type `thunderjar run`, in contrast to the *runtime*. `hostDocker` is Docker there.
- **Image hash.** The hash of what a prerun image is built from: its Dockerfile and its folder parameters' `files/`. Permutations with the same image hash share one image.
- **Image store.** The registry repository, `imageStore` in the config, that prerun and postrun images are pushed to. `null` means images stay in the local daemon. A runtime requires one.
- **Initial prompt.** A parameter, from the task, whose fragment writes the prompt to `/thunderjar/prompt.txt` and which sets the agent's `timeoutSeconds`.
- **Instrument.** One of the eleven built-in kinds of check (`grep`, `shell`, `fileCreated`, `bunTestFile` and so on). It turns a run into a raw value.
- **Iteration.** One of a permutation's repeats, counted from 1. A test case's `iterations` is how many.
- **Left out.** An iteration excluded from a metric when results are read, with a recorded reason: not measured, skipped, errored, stale, not applicable or score failed. It is never counted as zero.
- **Level.** One of the three nested stages of `run`: level 1 `runCommand`, level 2 `runTestCase`, level 3 `runManifest`.
- **Manifest.** The data-only plan of an execution: every permutation, run, image and container name, and the concurrency. It's what `--dry-run` shows.
- **Measure.** One stored result of one measurement on one run (`RecordedMeasure`): the instrument's raw value, its outcome and the measurement's content hash. Scores aren't stored.
- **Measurement.** A file in a task's `measurements/` folder declaring an instrument, its config and its metrics.
- **Measurement container.** The throwaway container, started from a postrun image, that a run's container-using measurements execute in. It is removed afterwards and never committed.
- **Metric.** A named part of a measurement: a `stat`, and optionally a `score` function and a `better` direction. It's where a stored value becomes numbers.
- **Mode.** `full`, `dry-run` or `build-only`: how far `run` goes.
- **Override.** A list or the iteration count given on the command line in place of the test case's own, such as `--prompt-set a,b` or `--iterations 3`.
- **Parameter.** One value on an axis: a base image, code state, prompt set, harness model pair or initial prompt. A folder or file under `.thunderjar/parameters/`.
- **Parameter hash.** A hash of what one parameter outputs, from its fragment and files, and never its source text.
- **Permutation.** One combination of the test case's parameters, one from each axis. The matrix is their cross product, numbered from 1.
- **Permutation hash.** The hash that identifies a permutation's runs: its five parameter hashes, the model ID, and the model's settings if it has any.
- **Plan.** The pure function that lays a resolved test case out as a manifest. Also the verb for doing so.
- **Postrun image.** The image made by committing a run's container: the filesystem exactly as the agent left it, with the run's secrets scrubbed from its environment.
- **Preflight.** The checks `run` makes before building anything: build secrets set, registry login present and the run data store usable.
- **Prerun image.** The image a permutation's containers start from, built from its Dockerfile. It contains the agent, code, prompt, model and run script.
- **Prompt set.** A parameter whose fragment puts instruction files (such as `AGENTS.md` and skills) over the code state.
- **Reply.** The agent's final text, read from the result file by the harness's `collectReply`.
- **`requiredEnv`.** The environment variables a harness needs. They must be set when the run starts, are passed to the agent container by name, and are scrubbed from the postrun image.
- **Resolve.** A parameter's optional `resolve` function, run once per execution on your machine before anything is rendered, for example to pin a git tag to a commit. Its result is recorded with each run.
- **Result file.** `/thunderjar/result.json`, which the agent's run script must leave. The reply and token costs are read from it.
- **Run.** See *container run*.
- **Run data store.** Where executions and container runs are recorded: SQLite, or Postgres with `db migrate`.
- **Run script.** `/thunderjar/thunderjar-run.sh`, written into the prerun image by the harness, which runs the agent. Thunderjar wraps it in a timing script.
- **Runtime.** Where images are built and containers run. By default, your local Docker daemon. Otherwise a command, `runtime.command`, that takes the `docker` CLI's arguments, such as a remote daemon.
- **Scheduler.** The part of level 3 that runs the planned runs with one worker per concurrency slot, with warm-up and backpressure.
- **Score.** The number or boolean a metric makes from an instrument's value. It is worked out when results are read, not when the run is measured.
- **`secretEnv`.** A test case's list of extra variable names passed into the agent container by name, and scrubbed from the postrun image.
- **Secret search.** After a commit, a short-lived container greps the postrun image's files for the values of the secrets the agent was given. Only names and paths are recorded.
- **Service.** A dependency such as the clock, Docker or the run data store, behind an interface with a fake for tests, and built once at the composition root.
- **Stale.** A stored measure whose content hash differs from its measurement's current one. It's left out of results until the run is remeasured.
- **Start marker.** The line `thunderjar: run script started` that the wrapper prints. The agent's timeout begins when Thunderjar sees it.
- **Stat.** How a metric combines scores across a permutation's iterations: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`.
- **Stored reference.** An image's name in the image store: `<repository>:prerun-h<8 hex>` or `<repository>:postrun-e<execution>-h<8 hex>-i<NN>`.
- **Task.** What the test case asks the agent to do. A folder, `tasks/<task>/`, holding its initial prompts and measurements.
- **Test case.** A file in `.thunderjar/test-cases/` that lists the parameters to cross, a task and a number of iterations. `run` runs one.
- **Timed out.** A run outcome: the agent was still running after `timeoutSeconds` and its container was killed.
- **Upload queue.** The queue that pushes committed postrun images with its own concurrency, so a run's slot frees at commit.
- **Warm-up.** The delay, `THUNDERJAR_CACHE_WARMUP_MS` (default 5 s), that a permutation's first run gets before its other iterations start, so the first can write the agent's prompt cache.
- **Worker.** One of the scheduler's concurrent loops, each running one run at a time.


## Not supported

**Code:** `src/helpers/harness/`, `src/cli/commands/run/run.ts`, `src/runNext/scheduler/scheduler.ts`, `src/api/declarations.ts` (`declareInitialPrompt`), `src/runNext/runPermutation/runPermutation.ts`

- **Codex as a built-in harness.** Dropped: only `claudeCode`, `copilot` and `opencode` have helpers, but you can declare Codex yourself with `declareHarness`.
- **A spending limit on a run.** None: cost is recorded after each agent finishes, but nothing reads it to stop new runs, and `run` has no cost option.
- **Multi-turn tasks (follow-up prompts in the same session).** Removed: an initial prompt is one prompt, `run` launches one script per run and records one reply.
