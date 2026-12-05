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
