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

`runSettings` comes from environment variables:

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

A build (`src/execution/prerunBuilds.ts`) assembles a temporary context folder: the Dockerfile plus each folder parameter's `files/` directory. It builds the image, then deletes the folder.

The Dockerfile is the parameters' fragments in a fixed order (`src/execution/prerunDockerfile.ts`):

```text
base image   (must start with FROM)
WORKDIR /workspace
code state   (gets the code into /workspace)
prompt set
start tag    (tags the starting commit as refs/thunderjar/start)
harness      (installs the agent, writes /thunderjar/thunderjar-run.sh and model.txt)
initial prompt (writes /thunderjar/prompt.txt, may set WORKDIR)
```

The image hash covers the rendered Dockerfile plus the `files/` contents. It does not cover your source, so editing a comment in a parameter does not rebuild anything.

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

### 6. Recording: the run data store

`src/services/RunDataStore/RunDataStore.ts` has two tables, `executions` and `container_runs`. Each row is a JSON record keyed by execution ID, and for container runs also by permutation and iteration. The backend is SQLite at `.thunderjar/.data/runs.sqlite` by default, or `--data-dir`. It can be a shared Postgres database if `thunderjar.config.ts` says so, and `db migrate` creates its tables.

An execution therefore leaves:
- one execution record, with its status, the matrix shape and any overrides;
- one container run record per iteration, with measures;
- one postrun image per run, kept in the local daemon and, with an image store, in the registry.

## Interrupts

`deps.interrupts` gives a single `forceQuit` abort signal. Ctrl+C or SIGTERM quits at once, with no graceful wind-down. Each level reacts on its own:

| Where the run is | What happens |
| --- | --- |
| image not built yet | image `skipped` |
| waiting for a slot | never starts, `abandoned` |
| agent running | container removed, `abandoned`, no commit |
| measuring | measurement containers killed, measures lost |
| queued for upload | push cancelled |

Level 1 also removes every container of the execution, runs `afterExecution`, and exits 130, or 143 for SIGTERM.

## Unchecked or open

- I read the code and did not execute a run, so the description comes from reading only.
- `src/execution/` also holds helpers that `remeasure` and `purge` use (`remeasure.ts`, `purge.ts`). I haven't traced those. They're the likely next section.
- `src/runNext/AGENTS.md` points at `project-md/human-safe-space/refactor-work/architecture-plan.md`, which isn't in this checkout. I couldn't compare the code against that plan.
- The `ApplicationState` and displayer rendering aren't covered in depth.

## Suggested next sections

1. Parameters and permutations: declarations, `resolve`, `applyParameter`, and the hashing rules.
2. The container contract: `/thunderjar/*` files and what a harness must write.
3. Measurements and instruments.
4. Remote runtimes, image stores and the upload path.
5. State, displayer and tracing.
