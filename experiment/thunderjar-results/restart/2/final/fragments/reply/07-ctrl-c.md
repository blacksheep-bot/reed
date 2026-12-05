## Ctrl+C: what happens mid-run

The code is `src/services/Interrupts/Interrupts.ts`, and the handlers in `src/runNext/runCommand/runCommand.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/runPermutation/runPermutation.ts` and `src/runNext/uploadQueue/uploadQueue.ts`. The table of what each level does is also in `src/runNext/AGENTS.md`.

There is no graceful wind-down. Ctrl+C (SIGINT) or SIGTERM quits at once. Only `run` listens (`runCommand` starts and stops the listening), because a SIGINT listener replaces the default exit and other commands would stop exiting on Ctrl+C.

### The signal

`deps.interrupts` gives one `AbortSignal`, `forceQuit`. It aborts once, and keeps the first signal as its reason. Each level watches it and reacts for itself. The terminal also sends Ctrl+C to the `docker` child processes, as they share Thunderjar's process group, so they would stop anyway.

### What each level does

1. **L1, `runCommand`.**
   1. Marks the run state as stopping, with the error `Interrupted (SIGINT)` (or `SIGTERM`).
   2. If the test case is resolved and it isn't `--dry-run`, it prints `Interrupted …: stopping execution <id>'s containers.`
   3. It removes every container whose name starts with the execution's prefix, through the runtime.
   4. It runs `afterExecution` (once).
   5. It returns exit code **130** for SIGINT or **143** for SIGTERM. It doesn't wait for the rest of the run.
   6. The displayer stops and tracing flushes, as usual.

   A `--dry-run`, or an interrupt before the plan exists, skips the cleanup and returns the code at once.
2. **L2, `ensureImages`.** No new build or pull starts. Images that hadn't started are `skipped`.
3. **L3, `runManifest` and scheduler.** No new run starts. Runs that never started are recorded as `abandoned` (`beforeStart`). The upload drain returns early. The execution is then recorded as `failed`, never `complete`.
4. **Each run, `runPermutation`.** It depends on where the run is:

| Where the run is | What happens |
|---|---|
| Image not yet built or pulled | The image is `skipped`. |
| Waiting for a slot | Never starts: `abandoned`. |
| Agent running, not yet committed | Its container is removed, which ends `docker run`. The run is `abandoned` (`running`), with no commit and no image. |
| Committed, measuring | The measurement containers are removed. Measures are dropped, and the run keeps its outcome with the error "measuring cancelled". |
| Committed, in the upload queue | No new push starts, and pushes in progress are cancelled. The upload counts as failed. |

An abandoned run is saved to the run data store with `abandoned` set on its `execution`, and no `containerRun` for a run that never started.

### Not covered

I read this from the code and didn't press Ctrl+C. I didn't check whether the execution record is saved as `failed` before the process exits, because L1 doesn't wait for L3 to finish.
