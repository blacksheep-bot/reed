## Run design

How the code under `src/runNext/` is put together, read from the source. Layer names are the functions' own.

### The levels

Each level does one job and hands down to the next. Lower levels write to the application state and never print.

| Level | Function | Job |
| --- | --- | --- |
| 1 | `runCommand(name, options, deps)` | Splits the options, resolves the test case, runs preflight, and owns the displayer (start, then stop in a `finally`). It also listens for Ctrl+C and the tracer's root span. |
| 2 | `runTestCase(config, deps, mode)` | Calls the pure `plan`, puts the manifest in the state, runs `beforeExecution`, `ensureImages`, then level 3, and `afterExecution` in a `finally`. |
| 3 | `runManifest(manifest, config, deps)` | Makes the upload queue and scheduler, records the execution, runs every run, drains the uploads, and records the end. |

- **Option kinds** (`splitOptions`): `--dry-run` and `--build-only` become the mode and go to level 2. `--json` picks the displayer's output format. `--concurrency`, the image prefix and `--timings` shape the config. Everything else is an override, merged into the test case. Both mode flags together is a config error.
- **`resolveTestCase`** reads everything an execution needs from the project, so nothing below level 1 reads the project's files except to build an image. The concurrency is the option, else `THUNDERJAR_CONCURRENCY`, else the runtime's, else 1.
- **`plan`** is pure: the config, the concurrency and a ULID passed in give a `Manifest`. It holds the execution ID, test case, task, concurrency, build concurrency, image prefix, image store, overrides, each permutation and each run. Runs are in plan's order, so a permutation's iterations are together. It lists images needed, not images missing: that is `ensureImages`' job, so `--dry-run` shows what is needed.
- **`runPermutation`** is the per-run step. It never throws: a failure is an outcome (`completed`, `crashed`, `timedOut` or `abandoned`) on its `RunRecord`.

### The services

`src/cli/index.ts` builds every service. `run.ts`'s `dependencies()` only renames and picks them into `Dependencies`; it builds none. Tests pass fakes.

| Field | Role |
| --- | --- |
| `env`, `settings` | Process environment, and the numbers read from it: concurrency, upload backlog cap, upload concurrency, cache warm-up |
| `clock`, `random`, `fs` | Time, randomness, filesystem |
| `hostDocker`, `runtimeDocker` | Two instances of one `DockerService`. The host one checks the registry login and asks the registry what exists. The runtime one builds, pulls, pushes, runs, commits and removes. With no runtime they are the same object. |
| `runStore`, `runStoreLocation` | The run data store (SQLite or Postgres), and where it is, for the display |
| `state` | `ApplicationStateService<Manifest>`: runs by ID, image statuses, upload backlog, execution record, notes, error. Updated with a function that returns a new object. |
| `displayer` | Reads the state. Interactive: redraws every second if stdout is a terminal, and once more at the end. `--json`: writes the final state as JSON. |
| `tracer` | Spans for each phase. A no-op unless `HONEYCOMB_API_KEY` is set. |
| `stdout`, `stderr` | Output streams |
| `interrupts` | One abort signal, `forceQuit`, and `listen()` |

The state's run statuses are `queued`, `running`, `committing`, `committed`, `uploading`, `uploaded`, `crashed`, `timedOut` and `abandoned`. Image statuses are `checking`, `pulling`, `building`, `pushing`, `ready`, `failed` and `skipped`.

### The scheduler

`createScheduler({ clock, isBackedUp, settings, stop })` returns `run(manifest, task, abandon?)`. `runManifest` gives it `forceQuit` as `stop`, an `isBackedUp` of `uploads.backlog() > uploadBacklogCap`, the warm-up (default 5 s) and a 1 s backpressure poll.

- **Workers:** `min(concurrency, runs)` of them, at least 1. Each takes the next run in the manifest's order, and awaits it before taking another.
- **Prompt-cache warm-up:** a permutation's first run is its lead. Its others wait until it has had `cacheWarmupMs`, or until it ends if that is sooner. A worker whose next run is waiting on a warm-up waits too, rather than skipping ahead to a ready run. A warm-up of 0 turns it off.
- **Backpressure:** a worker waits, polling, while the upload backlog is over the cap.
- **Stopping:** once `forceQuit` aborts, no run starts and waiting workers wake. Each run that never started is then recorded by `abandon`, as `abandoned` in `beforeStart`.
- **A throwing task:** it is caught and recorded as `crashed` with the message, and the other runs go on.

### The upload queue

`createUploadQueue(runtimeDocker, deps, concurrency, { forceQuit })` has `enqueue`, `backlog`, `drain` and `failures`. Runs hand their committed image to it, so a run's slot frees at commit.

- It pushes up to `uploadConcurrency` (default 2) images at once, in order. The backlog is the images waiting plus those being pushed, and is written to the state.
- A run's status goes `committed`, `uploading`, `uploaded`. A run that crashed or timed out keeps its status, and its image is still pushed.
- A failed push is kept in `failures()` and written as an error on its run. Any failure makes the execution `failed`.
- On `forceQuit`, waiting images fail as cancelled, pushes in progress are cancelled, and `drain()` returns at once.

### How the execution is recorded

`runManifest` records the execution as `running`, then runs the scheduler and `drain()`. In its `finally` it removes containers that started too late for their own run to remove them, if any run `failedToStart`. It logs the runtime's disk usage before and after (only when the runtime isn't the host). It records `complete` only if all of these hold, and `failed` otherwise:

- nothing threw;
- `forceQuit` was not aborted;
- every run has a record, and each is `completed` with no error;
- no upload failed.

A wrapper around the run data store saves the summary after every container run is recorded. Saves go one at a time, in order, so a slow early save never overwrites a later one. The last save is after the final execution record. If the execution can't be recorded, `runManifest` throws.

### What `runCommand` returns

The exit code is 1 if the execution is `failed` or the state has an error, else 0. After a force quit it is 130, or 143 for SIGTERM. The result also holds each run's record and any error, for example a failed `afterExecution`. Errors are put in the state first, for `--json`, then thrown, so the command can print them.

### Not in the code

- No separate registry service: registry calls are `DockerService` methods.
- No second Ctrl+C stage. `Interrupts` has only `forceQuit`, and a second signal changes nothing.
- No `windDown` signal, so the scheduler's only stop is `forceQuit`.

**Source files:** `src/runNext/types.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/plan/plan.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/cli/index.ts`, `src/cli/commands/run/run.ts`, `src/services/` (`Interrupts`, `Displayer`, `ApplicationState`, `RunDataStore`).
