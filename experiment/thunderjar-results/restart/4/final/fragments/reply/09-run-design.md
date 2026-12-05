## Run design

This describes how `run` is built, from the code under `src/` only. The first section gives the flow. This one gives the pieces: the levels' contracts, the services they get, and the scheduler and upload queue.

```mermaid
flowchart TD
  I["cli/index.ts: builds services once"] --> D["Dependencies"]
  D --> L1["runCommand"]
  L1 --> L2["runTestCase"]
  L2 --> L3["runManifest"]
  L3 --> S["Scheduler"]
  S --> P["runPermutation x N"]
  P --> U["UploadQueue"]
```

### The levels

- **`runCommand(name, options, deps)`** returns a `RunResult`: `exitCode`, each run's `RunRecord`, and an optional `error`.
  - `splitOptions` sorts the options into three kinds. Overrides go into the config. `mode` is `full`, `dry-run` or `build-only` and goes to level 2. `--json` only sets the displayer's output. Giving `--dry-run` and `--build-only` together is a `ConfigError`. `--concurrency`, `--image-prefix` and `--timings` are taken out first and are not overrides.
  - It starts and stops the displayer, wraps the work in the tracer's root span, and listens for Ctrl+C.
  - It returns 1 if the execution failed or the state has an `error`, else 0. An error is put in the state, for `--json`, and rethrown.
- **`runTestCase(config, deps, mode)`**:
  - It calls `plan` with a new ULID, and writes the manifest to the state.
  - For `dry-run` it returns there.
  - Otherwise it runs `beforeExecution`, then `ensureImages`, then `runManifest` (not for `build-only`). `afterExecution` runs in `finally`.
  - A failed `beforeExecution` throws. A failed `afterExecution` becomes the state's `error`, so the runs' results still come back.
- **`runManifest(manifest, config, deps)`**:
  - It builds the upload queue and the scheduler, and wraps the run data store so every recorded container run also triggers `saveSummary`. Saves go one at a time, in order.
  - It ends by recording the execution as `complete` or `failed`.
  - It throws a `RunDataStoreError` if the execution can't be recorded.
- **`runPermutation(run, context, deps, uploads)`** never throws. A failure is a `RunOutcome`: `completed`, `crashed`, `timedOut` or `abandoned`. If only measuring fails, the run stays `completed` and its `error` says why.

### The config and the manifest

- **`TestCaseConfig`.** Level 1 reads everything from the project into it: the test case with overrides, `imageStore`, `build`, hooks, the hashed permutations, concurrency and the task's measurements. Below level 1 nothing reads the project's files, except to build an image. `config` is passed down next to the manifest for what the manifest leaves out: the harness functions and the measurements.
- **Concurrency** is the first of `--concurrency`, `THUNDERJAR_CONCURRENCY`, `runtime.concurrency` and 1.
- **`Manifest`.** `plan` is pure and makes it. It holds the execution ID, test case, task, concurrency, build concurrency, image prefix, image store repository, overrides, permutations and runs.
  - Each `PlannedPermutation` has its hash, `imageHash`, five parameters (layer, value, hash), model, harness version, image names, `env`, `testCaseEnv`, `secretEnv`, `runOptions` and timeout.
  - Each `PlannedRun` has its ID, container name, postrun image name, and the stored name when there is an image store.
  - Runs are in order, each permutation's iterations together.
  - It lists every prerun image. `ensureImages` works out which are missing, so `--dry-run` shows the images needed, not the ones that would be built.
- **`runsFrom`** is the image a container starts from: the stored name with an image store, else the local name.

### The services

`src/cli/index.ts` reads the environment and builds every service once. `Dependencies` (`runNext/types.ts`) is what `run.ts` passes down, by renaming those. Each function takes only what it uses, for example `runPermutation` takes `runtimeDocker`, `runStore`, `env`, `clock`, `state`, `tracer` and `interrupts`.

| Service | What it is |
| --- | --- |
| `env` | A plain object: `cwd`, `variables`. `createEnvService` copies `Bun.env`. |
| `settings` | `concurrency`, `uploadBacklogCap` (default 4), `uploadConcurrency` (2), `cacheWarmupMs` (5000), from environment variables. |
| `clock`, `random`, `fs` | Time, ULIDs, files. Each has a fake for tests. |
| `hostDocker`, `runtimeDocker` | Two `DockerService`s. With no `runtime` they are the same object. |
| `runStore` | `RunDataStore`: `recordExecution`, `recordContainerRun`, `recordSummary`, `listExecutions`, `containerRunsOf`, `markPostrunsPurged` and `check`. |
| `state`, `displayer` | The lower levels write `ApplicationState`. The displayer draws it: interactive polls each second, and `--json` writes the final state once on exit. |
| `tracer` | Spans under one root span. |
| `stdout`, `stderr` | Output streams. |
| `interrupts` | `forceQuit`, one abort signal, and `listen()`. |

- **Docker.** The host is used only for `checkLogin` and `inRegistry`. The runtime does everything else, listed in the remote runtimes section. Tests use `FakeDockerService`.
- **Interrupts.** There is one signal, `forceQuit`. Its `reason` is the first signal received, and `interruptedExitCode` turns it into 130 or 143. Nothing else listens, because a SIGINT listener replaces the default exit.
- **State and output.** Lower levels never print. In `--json` mode, the JSON is the final run state. With `--dry-run` it holds only the manifest. A comment in `Displayer.ts` says whether it should be a `RunRecord[]` or a new shape is still open.

### The scheduler

`createScheduler` runs each planned run itself.

- **Workers.** There is one per concurrency slot, at most the number of runs. Each takes the next run in manifest order when it is free.
- **Prompt-cache warm-up.** The first run of a permutation is its lead. The permutation's other runs wait for it to start, then for `cacheWarmupMs` or until it ends, whichever is sooner. A worker whose next run waits like this waits too and does not skip ahead. With `cacheWarmupMs` 0 there is no wait.
- **Backpressure.** A worker waits, polling each second, while `uploads.backlog()` is over `uploadBacklogCap`.
- **Stop.** After `forceQuit`, no run starts. Each run that never started goes to `abandonRun` and is recorded as `abandoned` with `beforeStart`.
- **A throw.** If a task throws anyway, that run is recorded as `crashed` and the others go on.

### The upload queue

`createUploadQueue` pushes postrun images with its own concurrency, so a run's slot frees at the commit.

- `enqueue`, `backlog` (waiting plus pushing), `drain` and `failures`.
- It writes the backlog and each run's `uploading` then `uploaded` to the state. A failed push is a failure with its reason on the run.
- After `forceQuit`, no push starts, pushes in progress are cancelled, and `drain()` returns at once. Each image not pushed is a failure with the reason `cancelled`.

### Source files

- `src/runNext/types.ts`: `Dependencies`, `Manifest`, `RunOutcome`.
- `src/runNext/runCommand/runCommand.ts`, `runTestCase/runTestCase.ts`, `runManifest/runManifest.ts`, `runPermutation/runPermutation.ts`: the four levels.
- `src/runNext/plan/plan.ts`: `plan`.
- `src/runNext/scheduler/scheduler.ts`: `createScheduler`.
- `src/runNext/uploadQueue/uploadQueue.ts`: `createUploadQueue`.
- `src/cli/index.ts`: the services and `settings`.
- `src/services/`: `Env/`, `Interrupts/`, `RunDataStore/RunDataStore.ts`, `Docker/Docker.ts`, `Displayer/Displayer.ts`.
- `src/execution/saveSummary.ts`: `saveSummary`.

### Not checked

I read `runNext/`, `services/Interrupts`, `Env` and `RunDataStore` (the interface), and parts of `Displayer` and `cli/index.ts`. I did not run any of it. I did not read the displayer's rendering, `ApplicationState`, `Tracer`, the fakes, or the `ContainerRunner` service.
