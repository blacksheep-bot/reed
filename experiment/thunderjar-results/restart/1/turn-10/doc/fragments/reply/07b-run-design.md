## Run design

From `project-md/human-safe-space/refactor-work/architecture-plan.md`, a session-notes plan for the `run` refactor. Its items are marked **Decided**, **Suggested** or **Open**. I say which below where it matters. I didn't compare it with the code beyond the one difference noted at the end.

### The levels

Three functions, each with one job. Each takes `deps`, the services built once in `main`.

| Level | Function | Job |
|---|---|---|
| 1 | `runCommand(name, options, deps)` | Splits the options, finds the test case on disk, owns the displayer. |
| 2 | `runTestCase(config, deps, mode)` | Plans, ensures images, then hands on. |
| 3 | `runManifest(manifest, deps)` | Creates the upload queue and scheduler, runs every planned run, drains uploads. |

- **Level 1** (decided) splits the options three ways. Overrides (`--iterations`, `--harness-model`) merge into the config. Mode (`--dry-run`, `--build-only`) goes to level 2 and never enters the config. Output (`--json`) only sets the displayer's mode.
- **Level 2** (decided) calls `plan`, writes the manifest to the state, and stops there for `dry-run`. Otherwise it calls `ensureImages`, stops there for `build-only`, and then calls `runManifest`.
- **`plan`** (decided) is a pure function of the resolved config and the concurrency value. Level 2 passes the concurrency in, so `plan` never reads the environment.
- **The manifest** lists the permutations and runs, each with its hash and image. "Needs building" stays out (decided), so `plan` stays pure. `ensureImages` works out what's missing, and `--dry-run` shows needed images, not ones it would build.
- **`runPermutation`** (decided) is the per-run lifecycle: start the container, inject secrets, run the agent, wait, commit. Upload and measurement then start in parallel from the commit. It must never throw. It returns a `RunRecord`, with a crashed status on failure.
- Lower levels never print. They write to the run state, and level 1's displayer draws it, polling each second, or printing JSON on exit.

### The services

Plain dependency injection, no framework (decided). `main` is the only place that reads `process.env` or builds real adapters. It builds every service up front, which is cheap because constructing a Docker service doesn't connect.

- `env`, `clock`, `random`, `fs`, `logger`, `stdout`, `stderr`: the usual ambient things, injected.
- `state` and `displayer`: the run state store and what shows it.
- `interrupts`: abort signals for Ctrl+C.
- `runStore`: the run data store, which the plan describes as Postgres, reached from the runtime machine.
- `hostDocker` and `runtimeDocker`: two instances of one Docker interface (decided). The host is where you type the command. The runtime is where containers run. A local run points both at the same daemon. In tests both are fakes, so a test can check which one got each call.

The suggested split of Docker operations:

| Operation | Goes to |
|---|---|
| Check which images exist on the remote or registry | host |
| Build, pull, start, commit, push | runtime |

There is no separate registry service. Registry operations are methods on the Docker service (suggested).

### The scheduler

- Decided: it runs each task itself, one worker per concurrency slot. A worker starts its next run only when its current one finishes. It knows a slot is free because it is the one awaiting the task.
- Suggested: **prompt-cache grouping**. The iterations of one permutation run close together, and the first gets `cacheWarmupMs` (5 s in the plan) alone to write the cache.
- Suggested: **backpressure**. Workers wait before starting a run while `uploads.backlog()` is over `uploadBacklogCap`, because committed images waiting to push take up disk. It re-checks every `backpressurePollMs` (1 s).
- Why `runPermutation` must never throw: a throw would kill its worker, and `Promise.all` would reject early while other workers kept running containers nobody awaited.
- Open: during warm-up a worker waits for the permutation instead of taking the next ready run. That is simpler but wastes slots.

The **upload queue** (suggested) is separate, with its own concurrency limit. It has `enqueue`, `backlog` and `drain`. Uploads go through it so the run's slot frees at once.

### Interrupts in the plan

Ctrl+C is injected as `Interrupts`, with two signals: `windDown` (first Ctrl+C: finish what started, start nothing new) and `forceQuit` (second: stop everything). The scheduler listens to `windDown`. `runPermutation` listens to `windDown` until the commit and `forceQuit` after it. The upload queue listens to `forceQuit`. Abandoned runs, including ones that never started, are recorded in the run data store (decided).

**This differs from the code I read.** The plan says committed runs carry on to finish measuring and uploading after the first Ctrl+C. The "Pressing Ctrl+C" section says the code has only `forceQuit`, and the first Ctrl+C stops everything.

### Still open in the plan

- Whether a failed measurement is a run status or only a missing metric.
- What the JSON output holds: the final state, the run records, or a new result shape.
- Where the logs live: `Env` or the config.
