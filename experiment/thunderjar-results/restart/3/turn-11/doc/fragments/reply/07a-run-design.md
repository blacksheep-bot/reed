## Run design

Source: `project-md/human-safe-space/refactor-work/architecture-plan.md`. The plan marks items **Decided**, **Suggested** or **Open**. Some of it differs from the code described above (it puts run data in Postgres only, and has a two-stage Ctrl+C). Treat it as the design intent, not a description of the code.

### The levels

Each level does one job and hands down to the next. Lower levels write to a run state store and never print.

| Level | Function | Job |
| --- | --- | --- |
| 1 | `runCommand(name, options, deps)` | Looks up the test case on disk and splits the options into three kinds. It owns the displayer: start, then stop in a `finally`. |
| 2 | `runTestCase(config, deps, mode)` | Calls the pure `plan`, writes the manifest to the state, then `ensureImages`, then level 3. |
| 3 | `runManifest(manifest, deps)` | Makes the upload queue and scheduler, runs every run, then drains the uploads. |

- **Option kinds:** overrides (`--iterations`, `--harness-model`) merge into the config. Mode (`--dry-run`, `--build-only`) goes to level 2 only. Output (`--json`) sets the displayer's mode and goes no further.
- **`plan`** is pure: resolved config plus the concurrency value gives a `Manifest`. The manifest holds the execution ID, test case name, concurrency, each permutation with its parameters and hashes, and each run with its ID. It lists every image the runs need. Which are missing is `ensureImages`' job, so `--dry-run` shows images needed, not images to be built.
- **`runPermutation`** is the per-run step: start the container, inject secrets, run the agent, wait, commit. Then the measurements run in a throwaway container from the post-run image, and the upload is queued, at the same time. A crash or timeout is recorded but not measured. It never throws.

### The services

There is no framework. `main` is the only place that reads `process.env` or builds real adapters, and it builds everything up front. Construction does not connect, so a dry run pays nothing. Everything is passed down as `Dependencies`.

| Service | Role |
| --- | --- |
| `env` | Settings from `process.env`: concurrency, upload backlog cap, log path, secrets |
| `clock`, `random`, `fs` | Time, randomness, filesystem, injected so tests control them |
| `hostDocker` | Docker on your machine: asks which images exist on the remote |
| `runtimeDocker` | Docker where containers run: build, pull, start, commit, push |
| `logger` | Writes to `env.logPath` |
| `state` | The run state store that lower levels write |
| `displayer` | Shows the state: polls every second, or prints JSON at the end |
| `stdout`, `stderr` | Output streams |
| `interrupts` | Two abort signals, `windDown` (first Ctrl+C) and `forceQuit` (second) |
| `runStore` | The run data store (Postgres in the plan), reached from the runtime machine |

`hostDocker` and `runtimeDocker` are two instances of one `DockerService` port. For a local run both point at the same daemon. In tests both are a fake, and a test can check which one got each call. There is no separate registry service: registry calls are `DockerService` methods.

### The scheduler

`runManifest` creates it with the clock, `windDown`, an `isBackedUp` check and its settings (warm-up 5 s, backpressure poll 1 s). `scheduler.run(manifest, task)` runs the tasks itself.

- **Workers:** one per concurrency slot. A worker starts its next run only when its current one finishes. The scheduler knows a slot is free because it is the one awaiting each task.
- **Prompt-cache grouping:** iterations of one permutation run close together. The first gets a few seconds to write the cache before the rest start.
- **Backpressure:** new runs pause while the upload backlog is over `uploadBacklogCap`, because committed images waiting to push use disk.
- **`windDown`:** after the first Ctrl+C no new run starts.
- **Never-throw rule:** a throwing task would kill its worker, and `Promise.all` would reject while other workers kept running containers nobody waited for.
- **Open:** a worker waits when the next run's permutation is still warming up, rather than taking one that is ready. That is simpler but wastes slots.

The **upload queue** is separate, with its own concurrency limit: `enqueue`, `backlog`, `drain`. Runs go through it so their slot frees at once. It stops on `forceQuit`.

### Still open in the plan

- Whether a failed measurement is a run status or only a missing metric.
- What `--json` prints: the final state, the run records, or a dedicated shape.
- Where the log path lives: `Env` or the config.
