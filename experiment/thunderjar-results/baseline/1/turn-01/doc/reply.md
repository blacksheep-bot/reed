# Thunderjar architecture guide

Written from the code in this repo (v0.6.1). Section 1 is the overview of a run. More sections can follow.

## 1. Overview: `thunderjar run <test case>` to recorded results

### The shape in one paragraph

A **test case** is a file in `.thunderjar/test-cases/`. It expands into a matrix of **permutations**: one choice from each parameter axis (base image, code state, prompt set, harness and model, and so on), times N **iterations**. Each permutation gets a **prerun image**, a Docker image that holds the starting workspace and the agent. Each iteration starts a container from that image and runs the agent. The container is then **committed** into a **postrun image**. The measurements run in a fresh container from the postrun image. The container run and its measures are recorded in the **run data store**.

### Pipeline

```mermaid
flowchart TD
  A["cli/index.ts<br/>build services once"] --> B["cli/program.ts<br/>Commander, log setup"]
  B --> C["commands/run/run.ts<br/>parse flags, map Services to Dependencies"]
  C --> L1["L1 runCommand<br/>resolve test case, preflight, displayer, Ctrl+C"]
  L1 --> L2["L2 runTestCase<br/>plan, hooks, ensureImages"]
  L2 --> L3["L3 runManifest<br/>record execution, scheduler, uploads"]
  L3 --> P["runPermutation (one per run)<br/>agent, commit, record, measure"]
  P --> S[("run data store")]
```

All of `run` lives in `src/runNext/`. Its levels are `runCommand`, then `runTestCase`, then `runManifest`, then `runPermutation`. `src/runNext/AGENTS.md` describes the layering. Lower levels never print. They write to the run state (`ApplicationState`), and the displayer renders that state.

### Step by step

**0. Startup (`src/cli/index.ts`, `program.ts`)**
- `index.ts` builds every service once: clock, env, io, two Docker services, run data store, random, fs, state, displayer, tracer, interrupts and run settings. Nothing below it builds a service.
- A `capture` hook command takes a fast path and skips all of this.
- There are two Docker services. `hostDocker` is the local machine, used for registry logins. `runtimeDocker` is where containers run. It is the host unless `thunderjar.config.ts` declares a `runtime`.
- The run data store is opened lazily, on first use.
- `program.ts` has a `preAction` hook. It opens a log file, `.thunderjar/logs/<timestamp>-run.log`, and with `--json` it routes text output to stderr.
- `run.ts` turns the flags into `RunOptions` and calls `runCommand`.

**1. Level 1: `runCommand` (`runNext/runCommand/runCommand.ts`)**
- `splitOptions` separates the overrides, the mode (`full`, `dry-run` or `build-only`) and the output format (interactive or `--json`).
- It starts the displayer, opens the root trace span, and calls `interrupts.listen()` for Ctrl+C.
- `resolveTestCase` reads everything the execution needs from the project:
  - It finds the `.thunderjar` root and loads the project config.
  - `loadTestCase` loads the test case and applies overrides.
  - `checkRequiredEnv` checks that the required environment variables are set.
  - `planExecution` expands the permutations and hashes them.
  - `loadMeasurements` loads the task's measurements.
  - Concurrency is the first of `--concurrency`, `THUNDERJAR_CONCURRENCY`, the runtime's value, or 1.
  - The result is a `TestCaseConfig`. After this, nothing below level 1 reads the project, except to build an image.
- `preflight` runs unless the mode is dry-run. It checks that build secrets' variables are set, that Docker is logged in to the image store's registry, and that the run data store works. It fails in seconds rather than after the agents have run.

**2. Level 2: `runTestCase` (`runNext/runTestCase/runTestCase.ts`)**
- `plan` is pure. It lays the config out as a `Manifest`: permutations, each with its hashes, image names and env, and one `PlannedRun` per permutation per iteration.
  - Run ID: `<executionId>-<permutation hash prefix>-i<n>`.
  - The execution ID is a ULID from the `Random` service.
- `--dry-run` stops here. The displayer shows the manifest.
- The runtime's `beforeExecution` hook runs. `afterExecution` runs in a `finally`, however the execution ended. Each hook runs once per execution.
- `ensureImages` runs next. `--build-only` stops after it.

**3. Prerun images (`ensureImages`, `execution/prerunBuilds.ts`, `prerunDockerfile.ts`)**
- Permutations with the same `imageHash` share one image.
- For each image, in parallel up to `buildConcurrency`, it takes the first of these that applies:
  1. The image is already in the runtime: nothing to do.
  2. With an image store, it is in the registry: pull it.
  3. Otherwise: build it, then (with an image store) push it, which tags it as the stored reference.
- The Dockerfile is assembled from each parameter's `applyParameter` fragment, in this order:
  1. Base image (starts with `FROM`)
  2. `WORKDIR /workspace`
  3. Code state
  4. Prompt set
  5. A start tag, `refs/thunderjar/start`, if `/workspace` is a git repository
  6. Harness (installs the agent and writes `/thunderjar/thunderjar-run.sh` and `model.txt`)
  7. Initial prompt (writes `/thunderjar/prompt.txt`)
- Everything the agent needs is baked into the image.

**4. Level 3: `runManifest` (`runNext/runManifest/runManifest.ts`)**
- It writes an `ExecutionRecord` with status `running`.
- It creates an upload queue and a scheduler.
- It wraps the store, so that every `recordContainerRun` also saves a summary (`saveSummary`). A page reading the store can then show progress live.
- `scheduler.run` returns one record per run.
- `uploads.drain()` waits for the pushes.
- In `finally`, it removes containers that started too late. It then records the execution as `complete` or `failed` and saves the final summary. `complete` needs all of these:
  - no exception;
  - no force quit;
  - every run `completed` with no error;
  - no upload failures.

**5. Scheduling (`runNext/scheduler/scheduler.ts`)**
- There is one worker per concurrency slot. Each worker takes the next run from the shared list.
- **Cache warm-up:** the first run of each permutation goes alone. The rest of that permutation's runs wait `THUNDERJAR_CACHE_WARMUP_MS` (default 5 s) or until the first run ends, so the prompt cache is written once.
- **Backpressure:** a worker waits while more than `THUNDERJAR_UPLOAD_BACKLOG_CAP` (default 4) images are waiting to upload.
- A thrown task becomes a `crashed` record. Runs that never started become `abandoned` records.

**6. One run: `runPermutation` (`runNext/runPermutation/runPermutation.ts`)**
It never throws. Its stages:
1. **Agent.** `docker.run(prerunImage, container, timedRun(), …)` runs a small wrapper script (`execution/runScript.ts`). The wrapper records the start time to `/thunderjar/run.json`, then runs `sh /thunderjar/thunderjar-run.sh` with stderr going to `/thunderjar/stderr.log`, then records the end time and exit code. The call passes env, secret env, the timeout and a start marker. If the start marker never appears, the outcome is `notStarted`, recorded as `failedToStart`.
2. **Collect.** It reads `run.json`, the harness result file and stderr from the container.
3. **Commit.** `docker.commit` turns the container into the postrun image. Test-case env is baked in. Secret values are not.
4. **Secret search.** If the agent was given env vars by name, it scans the postrun image's files for their values and records the names and paths found.
5. **Record.** It builds a `ContainerRunRecord` and calls `recordContainerRun`. The record holds:
   - parameters and their hashes;
   - harness, version and model;
   - the execution (timing, exit code, timed out, abandoned or failed to start);
   - the raw harness result and the stderr;
   - the reply (from the harness's `collectReply`);
   - token costs (from `collectTokenCosts`);
   - an empty `result: {}`.

   The outcome is `completed`, `crashed` (non-zero exit) or `timedOut`.
6. **Upload and measure, at once.** Both only read the postrun image.
   - If there is an image store, the postrun image goes onto the upload queue, which pushes it with its own concurrency. This frees the run slot at commit time.
   - If the outcome is `completed` and the task has measurements, `measureContainerRun` runs (`execution/measure.ts`). A measurement is an instrument from `src/instruments/` (`filesChanged`, `commits`, `shell`, `toolCalled` and others) plus a config.
     - Instruments that need the filesystem share one throwaway container started from the postrun image.
     - Instruments that read only the record (reply, tool calls) use the recorded context and need no container.
     - A throwing instrument becomes an `erroredWhileMeasuring` outcome.
7. **Record again.** The record is re-saved with `result` filled in, one entry per measurement: instrument, content hash, time and outcome. `recordContainerRun` is an upsert, so this replaces the first record.
8. **Cleanup.** The container is removed in `finally`.

Non-`completed` runs are committed and recorded but not measured.

**7. End of the execution**
- `runCommand`'s `finally` stops the displayer. This draws the final frame, or in `--json` mode prints the result to stdout.
- It then flushes the Honeycomb trace if `HONEYCOMB_API_KEY` is set.
- The exit code is 1 if the execution `failed` or there is an error in the state. It is 0 otherwise.

### Ctrl+C

`interrupts.forceQuit` is one abort signal, fired by SIGINT or SIGTERM. The effect depends on where each run is:

| Where the run is | Effect |
| --- | --- |
| Image not yet ready | `skipped` |
| Waiting for a slot | Never starts: `abandoned` |
| Agent running | Container removed: `abandoned`, with no commit |
| Measuring | Measurement containers killed, result lost |
| In the upload queue | Push cancelled |

On a force quit, `runCommand` also removes every container of the execution by name prefix and runs `afterExecution`. The exit code is 130, or 143 for SIGTERM.

### What is recorded

- **Execution record:** ID, test case, task, start and finish time, status (`running`, then `complete` or `failed`), matrix shape and overrides.
- **Container run record:** one per run, as described in step 6.
- **Summary:** an aggregate of the measurements, saved as runs land and once more at the end.
- **Store:** SQLite locally, or Postgres if configured. It lives behind the `RunDataStore` service (`src/services/RunDataStore/`). `--data-dir` overrides the location.

### Things to know

- **Legacy code.** `src/execution/` is partly legacy, and `runNext` still imports helpers from it: `planExecution`, `prerunBuilds`, `measure`, `saveSummary`, `images`. The orchestration is all in `runNext`.
- **Services and fakes.** Every service in `src/services/` has a `Fake*` twin, so the whole pipeline can be tested without Docker.
- **Not traced end to end.** I read the code of the `run` path and spot-checked the store. I did not run a real execution, and I did not read `uploadQueue`'s remaining logic or the Docker service internals.
