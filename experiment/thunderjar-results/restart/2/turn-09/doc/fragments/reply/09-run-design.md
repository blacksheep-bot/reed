## Run design

Source: `project-md/human-safe-space/refactor-work/architecture-plan.md`, the session notes for the `run` refactor. Items there are marked **Decided**, **Suggested** (not agreed) or **Open**, and I say which below. The code in sections 1 to 7 follows this plan.

### The three levels

Each level hands the next a narrower job. Only level 1 owns the displayer. Lower levels write to the run state and never print.

| Level | Function | Job |
|---|---|---|
| 1 | `runCommand(name, options, deps)` | Splits the options into three kinds, finds the test case on disk, and runs the displayer's start and stop around the rest. |
| 2 | `runTestCase(config, deps, mode)` | Calls `plan`, writes the manifest to the state, then `ensureImages`, then level 3. The mode decides where it stops. |
| 3 | `runManifest(manifest, deps)` | Creates the upload queue and the scheduler, runs every run through the scheduler, then drains the uploads. |

**Decided.** The three kinds of option:

- **Overrides** (`--iterations`, `--harness-model`) are merged into the `TestCaseConfig`.
- **Mode** (`--dry-run`, `--build-only`) goes to level 2 and never enters the config. `dry-run` stops after the plan and `build-only` after the images.
- **Output** (`--json`) sets the displayer's mode and goes no further down.

**Decided.** `plan` is a pure function of the config and the concurrency value. The manifest lists every image the runs need, and `ensureImages` works out which are missing. So `--dry-run` shows the images needed, not the ones that would be built.

**Suggested.** The manifest holds the execution ID (a ULID), the test case name, the concurrency, each permutation (hash, parameter values and hashes in layer order, prerun image) and each run (`<execution>-<permutation hash>-i<n>`). Level 2 reads the concurrency from `Env` and passes it to `plan`, so everything below reads `manifest.concurrency`.

### The per-run lifecycle

`runPermutation` is the unit the scheduler runs. **Decided:** start the container from the prerun image, inject secrets, run the agent, wait, commit as the postrun image. Then the upload and the measurements start in parallel.

- Measuring runs in a throwaway container from the postrun image, so the uploaded image is what the agent left.
- Crashed and timed-out runs aren't measured but are recorded.
- The upload goes through the queue, so the run's slot frees at once.
- The runtime machine connects to the run data store (Postgres in the plan).
- It must never throw. It returns a record with a status instead.
- **Open:** whether a failed measurement is a run status or just a missing metric.

### The services

**Decided.** Pure DI with no framework. `main` is the only place that reads `process.env` or builds real adapters, and it builds every service once, up front. Building a Docker service doesn't connect, so a dry run pays nothing.

| Service | Role |
|---|---|
| `env` | Settings from `process.env`: concurrency, upload backlog cap, log path, secrets |
| `clock`, `random`, `fs` | Time and timers, randomness, the file system, injected so tests control them |
| `hostDocker`, `runtimeDocker` | Two instances of one Docker service. Host is where you type the command. Runtime is where containers run. |
| `logger` | Writes to `env.logPath` |
| `state` | The run state store that lower levels write to |
| `displayer` | Shows the state: polls it each second (interactive) or prints JSON on exit (`--json`) |
| `stdout`, `stderr` | Output streams |
| `interrupts` | Abort signals for the first and second Ctrl+C |
| `runStore` | The run data store, holding run records and measurements |

**Suggested split of Docker operations.** The host only checks which images already exist on the remote or registry. The runtime does everything else: build, pull, start, commit and push. For a local run both are the same daemon. In tests both are a fake, and a test can check which one each call went to. There is no separate registry service: registry calls are methods on the Docker service.

**Interrupts.** **Suggested:** two signals, `windDown` (first Ctrl+C: finish what has started, start nothing new) and `forceQuit` (second: stop everything). The scheduler listens to `windDown`. `runPermutation` listens to `windDown` until the commit and then `forceQuit`. The upload queue listens to `forceQuit`. Section 7 shows the code is simpler: it has only `forceQuit`, and the first Ctrl+C quits at once.

### The scheduler

**Decided.** The scheduler runs each task itself, with one worker per concurrency slot. A worker starts its next run only when its current one ends, so the scheduler knows a slot is free because it is the one awaiting the task.

```ts
const scheduler = createScheduler({
  clock,
  windDown,                                          // no new runs after Ctrl+C
  isBackedUp: () => uploads.backlog() > uploadBacklogCap,
  settings: { cacheWarmupMs: 5_000, backpressurePollMs: 1_000 },
});
const records = await scheduler.run(manifest, (run) => runPermutation(run, deps, uploads));
await uploads.drain();
```

**Suggested behaviours:**

- **Prompt-cache grouping.** Iterations of one permutation run close together. The first gets a few seconds (5 s) to write the prompt cache before the rest start. Anthropic's default cache lifetime is 5 minutes, renewed on each hit.
- **Backpressure.** Committed images waiting to push take disk, so workers wait before a new run while the backlog is over the cap (4 in section 5). The check is injected as `isBackedUp`.

**Caveats the plan lists:**

- If `runPermutation` threw, its worker would die and `Promise.all` would reject while other workers kept running containers nobody awaited. Hence "never throws".
- A worker whose next run belongs to a permutation still warming up waits rather than skipping ahead. That is simpler but wastes slots. **Open:** whether to pick the next ready run instead.

**Upload queue (Suggested).** A separate queue with its own concurrency limit and three methods: `enqueue(image)`, `backlog()` and `drain()`.

### Not checked

This section summarises the plan, not the code. I didn't compare each detail with `src/runNext`, so a plan item may differ from what was built. The one difference I know of is the interrupt signals above.
