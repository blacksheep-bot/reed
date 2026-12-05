## Run design

This summarises `project-md/human-safe-space/refactor-work/architecture-plan.md`, the plan for the `run` refactor. The plan marks each item **Decided**, **Suggested** (not agreed) or **Open**, and those marks are kept here. The sections above describe the code as I read it. This one describes the plan, and the two differ in places (see the end).

```mermaid
flowchart TD
  M["main: builds Dependencies once"] --> L1["L1 runCommand"]
  L1 --> L2["L2 runTestCase"]
  L2 --> L3["L3 runManifest"]
  L3 --> S["Scheduler"]
  S --> P["runPermutation x N"]
  P --> U["UploadQueue"]
```

### The levels

- **Level 1, `runCommand(name, options, deps)`.** Decided.
  - It looks up the test case on the filesystem (`resolveTestCase`) and splits the options into three kinds:
    - Overrides (`--iterations`, `--harness-model`) are merged into `TestCaseConfig`.
    - Mode (`--dry-run`, `--build-only`) goes to level 2 and never enters the config. The modes are `full`, `dry-run` and `build-only`.
    - Output (`--json`) sets the displayer's mode and goes no further down.
  - It owns the displayer: it starts it, and stops it in `finally`. Lower levels only write to the state.
- **Level 2, `runTestCase(config, deps, mode)`.** Decided.
  - It calls `plan`, writes the manifest to the state, and returns for `dry-run`. Otherwise it calls `ensureImages`, returns for `build-only`, and otherwise calls `runManifest`.
  - `plan(config, { concurrency })` is pure. Decided.
- **Manifest.** The permutations and the image each needs. Decided.
  - Suggested contents: execution ID (a ULID), test case name, concurrency, and each permutation's hash, parameters (value, apply function string, hash, in layer order) and pre-run image. Each run has an ID `<execution id>-<permutation hash>-i<n>`.
  - "Needs building" is not in it. It lists every image, and `ensureImages` works out which are missing. This keeps `plan` pure, but `--dry-run` shows the images needed, not the ones that would be built.
  - Concurrency is in the manifest. Its value comes from an environment variable through `Env`. Level 2 passes it to `plan`. Decided, with the passing Suggested.
- **`ensureImages`.** Builds the pre-run images that don't exist. Decided. The host checks which exist on the remote, and the runtime pulls or builds the rest.
- **Level 3, `runManifest(manifest, deps)`.** Decided.
  - It creates an upload queue and a scheduler, runs every run through the scheduler, then waits for `uploads.drain()`.
- **`runPermutation(run, deps, uploads)`.** Decided.
  - It starts a container from the pre-run image, injects secrets from `Env`, runs the agent and waits. It then commits the post-run image.
  - Upload and measurement start in parallel from the commit. Measuring runs in a throwaway container from the post-run image, so the uploaded image is what the agent left.
  - The upload goes through the `UploadQueue`, so the run's slot frees at once.
  - Crashed and timed-out runs are not measured but are recorded. A run record has cost, tokens and wall-clock time.
  - **Open:** if a measurement fails, is that a run status or only a missing metric?

### The services

- **Composition.** Pure DI with no framework. Decided.
  - `main` is the only place that reads `process.env` or builds real adapters. It builds every service up front, and constructing a Docker service connects to nothing, so a dry run pays nothing.
- **`Dependencies`.** `env`, `clock`, `random`, `fs`, `hostDocker`, `runtimeDocker`, `logger`, `state`, `stdout`, `stderr`, `displayer`, `interrupts` and `runStore`.
  - `env` holds settings read from `process.env`: concurrency, the upload backlog cap, the log path and secrets.
  - `runStore` is the run data store, which the plan says is Postgres, reached from the runtime machine.
  - Each function takes only the services it uses, for example `runPermutation` takes `runtimeDocker`, `runStore`, `env`, `clock`, `logger` and `state`.
- **Two Docker services.** `hostDocker` and `runtimeDocker` are two instances of one `DockerService`. Decided.
  - The host is where you type `thunderjar run`. The runtime is where containers run, set from the config. For a local run both point at the same daemon. In tests both are a `FakeDockerService`, and a test can check which one got each call.
  - Suggested split: the host only inspects which images exist on the remote. The runtime builds, pulls, starts the container, commits and pushes.
  - Suggested: there is no separate registry service. Registry calls are methods on `DockerService`.
- **State and displayer.** Decided.
  - Lower levels write to the run state and never print. An injected displayer shows it: interactive polls every second, and `--json` prints once on exit. `--dry-run` goes through the displayer too.
  - **Open:** what the JSON holds (final `RunState`, `RunRecord[]` or a new shape), and where the log path lives.
- **Interrupts.** Suggested. It is not specific to `run`. It turns Ctrl+C into two abort signals, `windDown` (first Ctrl+C: finish what started, start nothing new) and `forceQuit` (second: stop everything).
  - The scheduler listens to `windDown`. `runPermutation` listens to `windDown` until the commit and `forceQuit` after it. The upload queue listens to `forceQuit`.
  - `FakeInterrupts.press()` triggers it in tests.
- **`UploadQueue`.** Suggested. A separate queue with its own concurrency limit, with `enqueue`, `backlog` and `drain`.

### The scheduler

- **Workers.** It runs each task itself, with one worker per concurrency slot. A worker starts its next run only when its current one ends. Decided.
- **Prompt-cache grouping.** Suggested. Iterations of one permutation run close together. The first gets a few seconds (5 s in the sketch) to write the cache before the rest start.
- **Backpressure.** Suggested. New runs wait while `uploads.backlog()` is over `uploadBacklogCap`, polled every second in the sketch.
- **`windDown`.** No new run starts after the first Ctrl+C.
- **`runPermutation` must never throw.** It returns a `RunRecord` with a crashed status. A throw would kill that worker and reject `Promise.all` early while other workers kept running containers.
- **Open:** a worker waits when the next run's permutation is still warming up. Should it pick the next run that is ready instead? Waiting is simpler but wastes slots.

### How the plan differs from the code

- **Ctrl+C.** The plan has two stages: the first stops new work and lets committed runs finish measuring and uploading, and the second force quits. The code in the Ctrl+C section has one stage, which abandons everything at once. I did not check whether a `windDown` signal exists in the code.
- **Run data store.** The plan names Postgres. The configuration section says SQLite or Postgres.
- **Names.** The plan's `deps.state`, `deps.displayer` and `runStore` may not match the code's `ApplicationState`, displayer and `RunDataStore`. I did not compare them.

### Not checked

I read only `architecture-plan.md`, not `interrupts.md`, and did not compare the plan with the code beyond the points above.
