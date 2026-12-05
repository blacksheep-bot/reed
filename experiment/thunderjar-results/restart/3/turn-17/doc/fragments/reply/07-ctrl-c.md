## Ctrl+C: stopping a run midway

Ctrl+C (SIGINT) and SIGTERM are handled the same way: they quit at once. There is no graceful wind-down, so runs in progress are not allowed to finish.

### How the signal travels

- Only `runCommand` listens (`interrupts.listen()`, in `src/services/Interrupts/`). It stops listening in its `finally`. Other commands keep the default exit on Ctrl+C, because a SIGINT listener replaces it.
- The first signal aborts one shared signal, `forceQuit`, and its reason is remembered. Each layer watches `forceQuit` and reacts for itself.
- The terminal also sends Ctrl+C to the `docker` child processes, which share Thunderjar's process group.

### What `runCommand` does

1. Marks the displayed run as stopping, with the error `Interrupted (SIGINT)` or `(SIGTERM)`.
2. Unless it is a dry run, or planning hasn't finished, prints `Interrupted (…): stopping execution <ID>'s containers.` to stderr.
3. Removes every container whose name starts with the execution's prefix (`docker rm --force`), through the runtime.
4. Runs the runtime's `afterExecution` hook, once. A failure is printed, not thrown.
5. Returns without waiting for the rest of the run. The exit code is 130 for SIGINT and 143 for SIGTERM.

A dry run returns at once. The displayer still draws its final frame.

### What happens to each run

| Where the run is | Result |
| --- | --- |
| Image not yet built or pulled | `skipped`: no build or pull starts. |
| Waiting for a slot, or held back by the upload backlog or the warm-up | Never starts. Recorded as `abandoned` (`beforeStart`). |
| Agent running | Its container is removed. Recorded as `abandoned` (`running`): no commit, no postrun image, no measures. |
| Committed, measuring | The measurement containers are removed. Its measures are not saved. It stays `completed`, with the error "measuring cancelled". |
| Committed, waiting to upload or uploading | No push starts and pushes in progress are cancelled. Uploading is given up on. |

An abandoned run gets a container-run record in the run data store. Its `execution` has `abandoned` set to when it was stopped, a null exit code and no harness result. It is shown as abandoned, and `remeasure` can't use it.

A run already committed and recorded before Ctrl+C keeps its record. Its postrun image is in the image store only if the push finished before the signal.

### How the execution ends

`runManifest` records the execution as `failed`, never `complete`, whenever `forceQuit` was aborted. It also saves the final summary. It skips waiting for the uploads, and removes any containers that started too late for their own run to remove them.

Because `runCommand` returns without waiting, some of this cleanup may still be running when the exit code comes back. It is not checked whether the process is held open until it finishes.

Not covered: a second Ctrl+C. The signal is aborted once and later signals change nothing, but I didn't check what the process does if cleanup hangs.

**Source files:** `src/services/Interrupts/Interrupts.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/docker/docker.ts` (`removeContainersNamed`), `src/runNext/AGENTS.md`.
