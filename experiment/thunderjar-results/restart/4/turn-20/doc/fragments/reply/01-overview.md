# How a Thunderjar run works

## Overview: from `thunderjar run <test case>` to recorded results

`thunderjar run` lives in `src/cli/commands/run/run.ts`, and the work is in `src/runNext/`. The code is split into three levels, and each level calls the next.

```mermaid
flowchart TD
  A["cli/index.ts builds Services once"] --> B["run.ts: parse flags, call runCommand"]
  B --> L1["L1 runCommand: resolve test case, preflight"]
  L1 --> L2["L2 runTestCase: plan, ensureImages"]
  L2 --> L3["L3 runManifest: record execution, schedule runs"]
  L3 --> P["runPermutation x N: agent, commit, record, measure, upload"]
```

### Steps

1. **Command.** `run.ts` turns the flags into `RunOptions`. The flags are `--dry-run`, `--build-only`, `--concurrency`, `--json`, `--timings`, `--iterations` and others. `dependencies()` renames the services it was given into `Dependencies`. It builds no new services.
2. **Level 1: `runCommand`** (`runCommand/runCommand.ts`).
   - It starts the displayer and the tracer's root span.
   - It listens for Ctrl+C.
   - `resolveTestCase` finds the `.thunderjar/` root and loads the project config and the test case, applying overrides. It checks that the required env vars are set and hashes each permutation. It also loads the task's measurements. The result is one `TestCaseConfig`.
   - `preflight` runs unless the run is a dry run. It checks that build secrets are set, that `docker login` works for the image store's registry, and that the run data store is usable. This makes a bad setup fail in seconds, before any agent runs.
3. **Level 2: `runTestCase`.**
   - `plan()` is pure. It lays the config out as a `Manifest`: permutations, runs, image names and container names. The execution ID is a ULID passed in.
   - `--dry-run` stops here and the displayer shows the manifest.
   - Otherwise the runtime's `beforeExecution` hook runs, then `ensureImages`, then `runManifest`. `--build-only` stops after `ensureImages`.
   - `afterExecution` runs in a `finally`, however the execution ended.
4. **`ensureImages`.** It handles one prerun image per distinct image hash, up to `buildConcurrency` at a time.
   - If the runtime already has the image, it does nothing.
   - If the image store has it, it pulls it.
   - Otherwise it builds it from the permutation's Dockerfile fragments and pushes it when an image store is configured.
5. **Level 3: `runManifest`.**
   - It records the execution as `running`.
   - It creates an upload queue and a scheduler.
   - The scheduler runs one worker per concurrency slot. Runs start in manifest order. The first run of each permutation gets a prompt-cache warm-up before its other runs start. No new run starts while too many post-run images are waiting to upload.
   - After the runs, it drains the uploads. It then records the execution as `complete`, or as `failed` if any run did not complete, any upload failed, or the run was force quit.
6. **`runPermutation`: one run, one iteration.**
   - **Agent.** It starts a container from the prerun image. The container runs `/thunderjar/thunderjar-run.sh`, which the harness's Dockerfile fragment wrote. Thunderjar wraps it in `timedRun()` to record start, end and exit code in `/thunderjar/run.json`. A timeout kills it.
   - **Collect.** It reads the run record, the harness result file and stderr out of the container.
   - **Commit.** It commits the container as the postrun image.
   - **Secrets.** It searches the postrun image's files for the values of the env vars the agent was given.
   - **Record.** It writes a container run record to the run data store. The record has the execution info, parameters, reply, token costs and secrets found. `result` is still empty at this point.
   - **Upload and measure.** These two start together, because both only read the postrun image.
     - The upload is enqueued if there is an image store.
     - Measuring happens only if the agent completed and the task has measurements. Each measurement runs in a throwaway container from the postrun image.
   - **Re-record.** The record is written again with `result` filled in. `saveSummary` also updates the execution summary after each recorded run.
   - **Cleanup.** The run's container is removed in `finally`.

### Results

Results go into the run data store: SQLite, or Postgres if configured. Each execution has one `ExecutionRecord` and each run has one `ContainerRunRecord`. The record is written once after the commit and again after measuring.

Only `runCommand` and the displayer print. The lower levels write progress into the `ApplicationState`, and `renderRun` draws it, or `--json` prints it. Exit codes: `0` if everything completed, `1` if any run failed, `130` for Ctrl+C and `143` for SIGTERM.

### Source files

- `src/cli/commands/run/run.ts`: flags, `RunOptions`, exit codes.
- `src/cli/index.ts`: builds the services.
- `src/runNext/types.ts`: `Dependencies`.
- `src/runNext/runCommand/runCommand.ts`: level 1, `resolveTestCase`, `preflight`.
- `src/runNext/runTestCase/runTestCase.ts` and `src/runNext/plan/plan.ts`: level 2, `plan()`.
- `src/runNext/ensureImages/ensureImages.ts`: prerun images.
- `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts` and `src/runNext/uploadQueue/uploadQueue.ts`: level 3.
- `src/runNext/runPermutation/runPermutation.ts`: one run.
- `src/runNext/AGENTS.md`: the design notes for this folder.

### Not checked

I read the code but did not run it. Later sections should cover the parts I only skimmed or skipped: `hashPermutations` and the image Dockerfile layering (see the `tj-general` skill), the measurement instruments, `uploadQueue` and the scheduler internals.
