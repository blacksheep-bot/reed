## Ctrl+C in the middle of a run

Ctrl+C and SIGTERM do the same thing. There is no graceful wind-down: everything stops at once, and the run exits 130 for Ctrl+C or 143 for SIGTERM.

```mermaid
flowchart TD
  S["SIGINT or SIGTERM"] --> F["forceQuit signal aborts"]
  F --> RC["runCommand: print notice, remove the execution's containers, run afterExecution"]
  F --> LV["Each level stops its own work"]
  RC --> X["Return 130 or 143 without waiting for the rest"]
  LV --> R["Runs recorded as abandoned, execution recorded as failed"]
```

### How the signal travels

- `runCommand` starts listening for SIGINT and SIGTERM when it begins and stops in `finally`. No other command listens, because a SIGINT listener replaces Node's default exit.
- A signal aborts one `forceQuit` signal. Its `reason` is the first signal received, which picks the exit code. A second signal changes nothing: aborting twice does nothing.
- The terminal also sends Ctrl+C to the `docker` child processes, since they share Thunderjar's process group. They would stop anyway.

### What `runCommand` does at once

1. Sets `stopping` in the run state and an error `Interrupted (SIGINT)`.
2. A dry run, or a run with no manifest yet, returns the exit code now.
3. Otherwise it prints `Interrupted (SIGINT): stopping execution <id>'s containers.` to stderr.
4. It removes every container of this execution on the runtime, by name prefix.
5. It runs `afterExecution` once, so a cloud machine is released.
6. It returns the exit code. It does not wait for the levels below to finish. `run.ts` then calls `process.exit` for a code of 128 or more.

### What each stage does

| Where the run is | What happens |
| --- | --- |
| Image not yet built or pulled | `ensureImages` starts no more builds or pulls. Those images are `skipped`. |
| Run waiting for a slot, a warm-up or the upload backlog | It never starts. It is recorded as `abandoned` with `beforeStart`. |
| Agent running | Its container is removed, which ends `docker run`. The run is `abandoned` with `running`. There is no commit and no postrun image. |
| Committed, measuring | The measurement containers are removed. The run's measures are not saved, and its error says that measuring was cancelled. |
| Committed, in the upload queue | No new push starts and pushes in progress are cancelled. Each image not pushed is a failure with the reason `cancelled`. `drain()` returns at once. |

- An abandoned run still gets a container run record, with `exitCode: null` and the `abandoned` marker, unless recording it fails. `show` reads the marker as `abandoned before it started` or `abandoned`.
- A run that was already committed keeps its record and its postrun image. A run that was `abandoned` while running has no postrun image, so `remeasure` and `checkout` refuse it.
- Every run's own container is also removed in its `finally`.

### How the execution ends

`runManifest` still runs its `finally` as the runs unwind. It removes late containers, logs disk use, and records the execution as `failed`, because it was force quit. `runTestCase` runs `afterExecution` in its `finally`. This is the second run of the hook. `runCommand` has already run it, so the code notes that it runs once. I did not check how the two are kept from both running it.

### Source files

- `src/services/Interrupts/Interrupts.ts`: `forceQuit`, `listen()`, exit codes.
- `src/runNext/runCommand/runCommand.ts`: the notice, container removal, `afterExecution`.
- `src/cli/commands/run/run.ts`: `process.exit` for codes of 128 or more.
- `src/runNext/ensureImages/ensureImages.ts`: skipped images.
- `src/runNext/scheduler/scheduler.ts`: `abandonRun`.
- `src/runNext/runPermutation/runPermutation.ts`: abandoned runs, measuring cancelled.
- `src/runNext/uploadQueue/uploadQueue.ts`: cancelled pushes.
- `src/runNext/runManifest/runManifest.ts` and `src/runNext/runTestCase/runTestCase.ts`: the `finally` blocks.
- `src/runNext/AGENTS.md`: the Ctrl+C notes.

### Not checked

I read the code but did not run it or press Ctrl+C. I did not check how the hook is kept from running twice, how a second Ctrl+C behaves beyond the abort being a no-op, or what happens when the signal comes during `resolveTestCase` or `preflight`. Then there is no manifest, so `runCommand` returns the exit code and the cleanup does not run.
