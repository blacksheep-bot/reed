## Run design

How `thunderjar run` is built, from the code in `src/runNext/`, `src/services/` and `src/cli/index.ts`.

Files: `src/runNext/types.ts` (`Dependencies`, `Manifest`), `runCommand/runCommand.ts`, `runTestCase/runTestCase.ts`, `plan/plan.ts`, `runManifest/runManifest.ts`, `scheduler/scheduler.ts`, `uploadQueue/uploadQueue.ts`, `runPermutation/runPermutation.ts`, `src/services/Interrupts/Interrupts.ts` and `src/cli/index.ts`. Nothing here comes from a plan document.

### The three levels

Each level hands the next a narrower job. Only level 1 starts and stops the displayer. Lower levels write to the run state (`deps.state`) and never print.

| Level | Function | Job |
|---|---|---|
| 1 | `runCommand(name, options, deps)` | Splits the options, resolves the test case, runs preflight, and wraps the rest in the displayer, the tracer's root span and the Ctrl+C handler. Returns the exit code. |
| 2 | `runTestCase(config, deps, mode)` | Calls `plan`, puts the manifest in the state, then runs `beforeExecution`, `ensureImages` and level 3. `afterExecution` runs in a `finally`. The mode decides where it stops. |
| 3 | `runManifest(manifest, config, deps)` | Builds the upload queue and the scheduler, records the execution, runs every run through the scheduler, drains the uploads and records how it ended. |

`splitOptions` sorts the command-line options into three kinds:

- **Overrides** (`--iterations`, `--harness-model` and the like) are merged into the `TestCaseConfig`.
- **Mode** (`--dry-run`, `--build-only`, or `full`) goes to level 2 only. Both together is a config error. `dry-run` stops after `plan` and `build-only` after `ensureImages`.
- **Output** (`--json`) sets the displayer's mode and goes no further.

`--concurrency`, `--image-prefix` and `--timings` are also taken out of the overrides. Concurrency and the prefix go into the config. `--timings` sets a flag on the state.

### Config and manifest

`resolveTestCase` builds the `TestCaseConfig`: the test case with overrides applied, plus everything an execution reads from the project. That is the project config (image store, build options, runtime hooks), each permutation loaded and hashed, and the task's measurements. Below level 1 nothing reads the project's files except to build an image. Concurrency is the first set of: `--concurrency`, `THUNDERJAR_CONCURRENCY`, `runtime.concurrency`, then 1.

`plan(config, { concurrency, executionId })` is pure. Level 2 gets the execution ID (a ULID) from the `random` service and passes it in. The `Manifest` holds:

- the execution ID, test case name, task, concurrency, build concurrency, image prefix, image store repository (or null) and overrides;
- each permutation: number, hash, image hash, parameters (layer, value, hash) in layer order, model ID, harness version, prerun image name (and the stored name with an image store), env names, test case env, secret env names, base image run options and the agent timeout;
- each run, in plan order with a permutation's iterations together: run ID (`<execution>-<hash8>-i<n>`), permutation hash and number, iteration, container name and postrun image name (and the stored name with an image store).

The manifest lists the image each permutation needs. It doesn't say which are missing: `ensureImages` works that out. So `--dry-run` shows the images needed, not the ones that would be built.

### Services

`src/cli/index.ts` is the only place that builds the real services, each once, up front. They are passed down as `Dependencies`.

| Service | Role |
|---|---|
| `env` | `cwd` and `variables` (the process environment) |
| `settings` | Numbers read from the environment in `index.ts`: concurrency, upload backlog cap (default 4), upload concurrency (default 2), cache warm-up (default 5000 ms) |
| `clock`, `random`, `fs` | Time and timers, ULIDs, the file system. Each has a fake for tests. |
| `hostDocker`, `runtimeDocker` | Two `DockerService` objects. They are the same object unless the config sets `runtime.command`. |
| `runStore`, `runStoreLocation` | The run data store, opened lazily on first use, and a function that says where it is |
| `state` | The `ApplicationState` store that lower levels write the run state to |
| `displayer` | Draws the state: interactive frames, or JSON on stop |
| `tracer` | Spans. Real (Honeycomb) only with `HONEYCOMB_API_KEY`, otherwise a no-op. |
| `stdout`, `stderr` | Output streams |
| `interrupts` | One `forceQuit` abort signal |

Which Docker each call uses:

- **`hostDocker`:** `checkLogin` in preflight, and `inRegistry` in `ensureImages`.
- **`runtimeDocker`:** everything else: listing images, build, pull, push, run, commit, copy, measurement containers, removing containers and disk usage.

A test can pass a fake for each service. There is no separate registry service: registry calls are methods on the Docker service.

### The scheduler

`runManifest` gives the scheduler `stop: forceQuit`, `isBackedUp: () => uploads.backlog() > uploadBacklogCap` and the settings (`cacheWarmupMs`, and a 1 s backpressure poll). It calls `scheduler.run(manifest, runPermutation, abandonRun)`.

The scheduler starts one worker per concurrency slot (at most the number of runs). Each worker takes the next run in manifest order, and starts the one after only when its own run ends. What a worker does before it starts a run:

1. **Cache warm-up.** The first run of a permutation is the lead. Its siblings wait until the lead has run for `cacheWarmupMs`, or until it finishes if that is sooner. A worker whose next run is waiting does not skip ahead to another run.
2. **Backpressure.** While `isBackedUp()` is true it sleeps and polls every second.
3. **Stop.** If `forceQuit` has aborted, it stops taking runs.

If `runPermutation` throws anyway, the scheduler records that run as `crashed` and the rest go on. Runs that never started are filled in at the end with `abandonRun(…, "beforeStart")`, in order.

### The upload queue

`createUploadQueue(runtimeDocker, deps, concurrency, { forceQuit })` has `enqueue`, `backlog`, `drain` and `failures`. It pushes postrun images in the order they were enqueued, up to the upload concurrency at once, so a run's slot frees at commit. The backlog counts images waiting plus images being pushed. A failed push is a failure, with the reason on its run. After `forceQuit`, waiting images fail as cancelled, in-flight pushes are cancelled and `drain` resolves at once. A failure makes the execution `failed`.

### One run

`runPermutation(run, context, deps, uploads)` is what the scheduler calls. It must never throw: it returns a `RunRecord` with an outcome (`completed`, `crashed`, `timedOut` or `abandoned`). Steps 7 and 7.1 to 7.7 of section 1 and sections 3 and 4 describe what it does. A run that never starts, or is force quit before the commit, is recorded by `abandonRun`.

### The execution

`runManifest` records the execution as `running`, marks every run `queued` in the state, and runs the scheduler. The summary is saved after each container run is recorded, one save at a time and in order, so a viewer sees the execution as it goes. After the drain it records `complete` only if all of these hold, and `failed` otherwise:

- nothing threw;
- no force quit;
- every planned run has a record;
- every run is `completed` with no `error`;
- no upload failed.

For a runtime that isn't the host it logs the runtime's disk use before and after. If a run gave up before its container started, the execution's containers are removed at the end by name prefix.

### Interrupts

There is one signal, `forceQuit`. Ctrl+C or SIGTERM aborts it, keeping the first as its reason (exit code 130 or 143). There is no wind-down signal: the first Ctrl+C quits. Section 7 has what each level does. Level 1 listens only while `run` runs.

### Not checked

I read this from the code and ran nothing. I didn't read the tests, and I read only part of `ensureImages`, `runPermutation` and the services' own code. Open questions in the code's own comments, such as whether the run settings move onto `Env`, are not settled by this section.
