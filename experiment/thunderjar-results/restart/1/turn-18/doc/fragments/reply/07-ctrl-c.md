## Pressing Ctrl+C in the middle of a run

There is no graceful wind-down. The first Ctrl+C (or SIGTERM) stops everything at once. The exit code is 130 for Ctrl+C and 143 for SIGTERM.

### How the signal travels

- `runCommand` starts listening for SIGINT and SIGTERM when it begins (`interrupts.listen()`), and stops in `finally`. Other commands don't listen, so Ctrl+C still ends them by default.
- A signal aborts one shared `AbortSignal`, `forceQuit` (`src/services/Interrupts/`). It aborts once. A later signal does nothing, and the first one's reason sets the exit code.
- Each level watches `forceQuit` and reacts itself. Lower levels print nothing. They write to the run state, and the displayer draws it.
- The terminal also sends the signal to the `docker` child processes, since they share Thunderjar's process group. They'd stop anyway.

### What each part does

| Where the run is | What happens |
|---|---|
| Setup, before the manifest exists, or a dry run | Exits at once with 130 or 143. There is nothing to clean up. |
| Image not yet built or pulled | The image is `skipped`. No build or pull starts. Ones in progress are cancelled. |
| Run waiting for a slot | Never starts. It is recorded `abandoned`, "before it started". |
| Agent running, not yet committed | Its container is removed. The run is `abandoned`, "running". There is no commit and no postrun image. |
| Committed, being measured | The measurement containers are killed. The run's measures aren't saved, and it is left with the error "Measuring it was cancelled". The first record, written at the commit, stays. |
| Committed, waiting for or in upload | No push starts and pushes in progress are cancelled. `drain()` returns at once. |

An abandoned run gets a record in the run data store, with `abandoned` set to `beforeStart` or `running`. `checkout` and `remeasure` refuse such a run, because it has no postrun image.

### What `runCommand` does on top

1. It marks the state as stopping and sets the error `Interrupted (SIGINT)` or `(SIGTERM)`.
2. It writes a line to stderr: `Interrupted (...): stopping execution <id>'s containers.`
3. It asks the runtime to remove every container whose name starts with the execution's prefix. This catches containers that were starting.
4. It runs the runtime's `afterExecution` hook once. A failure is printed but changes nothing.
5. It returns the exit code. It doesn't wait for the rest of `runTestCase` to finish winding down.

`runManifest` still finishes in the background. It removes containers that started too late, drains the upload queue, and records the execution as `failed`, never `complete`, because `forceQuit` was aborted. The displayer shows a final frame with the abandoned runs.

### Not checked

I didn't run it. This is from reading the code and `src/runNext/AGENTS.md`. Whether a second Ctrl+C kills the process faster isn't something I confirmed. The signal does nothing after the first, but I didn't read `Io.onStop`.

**Source files:** `src/runNext/AGENTS.md`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/services/Interrupts/Interrupts.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/ensureImages/ensureImages.ts`.
