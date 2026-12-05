# How a Thunderjar run works

Written from the code in `src/`, as of `main` at `daf9c8a`. Paths are relative to the repo root.

## 1. Overview: `thunderjar run <test case>` to recorded results

One command makes one **execution** with a new ULID. An execution is a matrix of **permutations** (one choice per parameter: base image, code state, prompt set, harness/model, initial prompt). Each permutation runs `iterations` times, and each of those is a **container run**.

Everything that does the work lives in `src/runNext/`. It's layered in three levels, and each level only calls the one below it.

```mermaid
flowchart TD
  cli["cli/index.ts builds Services, commands/run/run.ts parses flags"] --> L1
  L1["L1 runCommand: resolve test case, preflight, Ctrl+C, displayer"] --> L2
  L2["L2 runTestCase: plan, ensureImages, runManifest, with hooks around"] --> L3
  L3["L3 runManifest: record execution, scheduler, drain uploads, record final status"] --> RP
  RP["runPermutation: one container run"]
```

### The path, step by step

| # | Step | Where | What happens |
| --- | --- | --- | --- |
| 1 | Wire up | `src/cli/index.ts`, `src/cli/commands/run/run.ts` | The CLI builds every service once (Docker, run data store, clock, tracer, displayer, interrupts). `run.ts` parses flags and calls `runCommand`. |
| 2 | Resolve | `runNext/runCommand` → `resolveTestCase` | Finds `.thunderjar/`, loads the project config, loads `test-cases/<name>.ts` with any CLI overrides, and checks the required env vars. It then calls `planExecution` → `hashPermutations`: each permutation's parameters are loaded, their Dockerfile fragments rendered and hashed. It also loads the task's measurements. The result is one `TestCaseConfig`. Nothing below this reads the project, except to build an image. |
| 3 | Preflight | `preflight` | Skipped for `--dry-run`. Checks build secrets are set, `docker login` works for the image store's registry, and the run data store is usable. This fails in seconds, before any agent runs. |
| 4 | Plan | `runNext/plan` | A pure function. It turns the config plus a fresh execution ID into a `Manifest`: permutations, then runs, with the names of containers and post-run images fixed up front. `--dry-run` stops here and prints it. |
| 5 | Before hook | `runNext/hooks` | Runs the runtime's `beforeExecution` command, if the project config has one. `afterExecution` runs in a `finally` however it ends, once only. |
| 6 | Ensure images | `runNext/ensureImages` | For each distinct image hash: reuse it if the runtime has it, else pull it from the image store, else build it and push it. Builds run up to `build.concurrency` at once. `--build-only` stops here. |
| 7 | Run the manifest | `runNext/runManifest` | Writes the execution to the store as `running`, then hands the runs to the scheduler. |
| 8 | Run each run | `runNext/scheduler`, `runPermutation` | See below. |
| 9 | Finish | `runManifest` `finally` | Waits for uploads to drain and records the execution as `complete` or `failed`. A final summary is saved. |
| 10 | Exit | `runCommand` | The displayer draws its final frame, or prints JSON. Exit code is 1 if any run didn't complete or the execution failed. |

### Inside one container run (`runPermutation`)

```mermaid
flowchart LR
  A["docker run prerun image, runs the timed run script"] --> B["read run.json, result.json, stderr.log"]
  B --> C["docker commit into postrun image"]
  C --> D["search postrun image for secret values"]
  D --> E["record container run in the store"]
  E --> F["enqueue image upload"]
  E --> G["measure in throwaway container from postrun image"]
  G --> H["record again, with measures"]
```

1. **Agent.** `docker run` on the permutation's prerun image, with the entrypoint overridden to `sh -c <timedRun()>` (`src/execution/runScript.ts`). That wrapper writes timestamps to `/thunderjar/run.json`, then runs `sh /thunderjar/thunderjar-run.sh` with stderr to `/thunderjar/stderr.log`.
   - The harness's fragment wrote the run script into the image, the initial prompt wrote `prompt.txt`, and the harness wrote `model.txt`.
   - Thunderjar adds nothing but the timing.
   - API keys are passed by name, so values never appear on a command line.
   - A timeout runs from the script's start marker, not from `docker run`, and kills the container.
2. **Collect.** It reads `run.json` (start, finish, exit code), `result.json` (the harness output) and `stderr.log` out of the stopped container.
3. **Commit.** `docker commit` turns the stopped container into the **post-run image**. It is exactly what the agent left behind. This happens even if the agent crashed or timed out.
4. **Secret search.** Before any push, the image's files are searched for the values of the secrets the agent was given.
5. **Record.** A `ContainerRunRecord` is written to the run data store. It holds the execution timings, the parameters and hashes, the harness/model/version, `reply` and `tokenCosts` (both parsed from `result.json` by the harness's collectors), and `harnessResult`.
6. **Upload.** With an image store configured, the post-run image goes to the `uploadQueue`, which pushes it with its own concurrency (default 2). This frees the run slot at commit time. New runs wait while the backlog exceeds 4 (`THUNDERJAR_UPLOAD_BACKLOG_CAP`).
7. **Measure.** This only happens if the agent exited cleanly and the task has measurements.
   - `measureContainerRun` opens a fresh container from the post-run image, so measurements see exactly what the agent left.
   - Each measurement's instrument (`src/instruments/`) evaluates against a `MeasurementContext` (`exec`, `readFile`, `glob`, `skillsInvoked`, `toolCalls`, plus the recorded reply).
   - Instruments that don't need the container read only the recorded data.
   - A throwing instrument becomes an `erroredWhileMeasuring` outcome and doesn't sink the run.
8. **Record again.** The record is rewritten with `result: measures`. After each container-run write, `runManifest` re-saves the execution summary (per-permutation aggregates over iterations), so a viewer sees results as they arrive.
9. **Cleanup.** The agent container is always removed in `finally`.

`runPermutation` never throws. Every failure becomes a `RunRecord` with an outcome (`completed`, `crashed`, `timedOut`, `abandoned`).

### Scheduling

`createScheduler` runs `min(concurrency, runs)` workers over the manifest's run list, in order, so a permutation's iterations run close together. Concurrency comes from `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then the runtime's config, then 1. A permutation's first iteration gets `THUNDERJAR_CACHE_WARMUP_MS` (default 5 s) to itself, so it can write the model's prompt cache before its siblings start.

### Where results end up

- **Run data store** (`src/services/RunDataStore/`): a SQLite file `runs.sqlite`, or Postgres if configured. It holds three things: executions, container runs (keyed by execution, permutation, iteration), and saved summaries. `show`, `view`, `remeasure` and `executions` all read from it.
- **Post-run images**: kept locally, or pushed to the image store. Each container run's record points at its image, which is what lets `remeasure` re-score a past run.
- **Live state**: lower levels never print. They write to `ApplicationState`, and the displayer renders it with `renderRun`, interactively or as `--json`.

### Ctrl+C

`runCommand` listens for one force-quit signal and each level reacts to it:

- Unbuilt images are `skipped`.
- Runs that haven't started are `abandoned`.
- Running agents have their containers removed, so they're `abandoned` with no image.
- Running measurements are killed and their results discarded.
- Queued pushes are cancelled.

The CLI then exits 130, or 143 for SIGTERM.

### Things worth knowing

- **Images are content-addressed.** The image hash is a SHA-256 of the rendered Dockerfile plus the `files/` contents of the folder parameters. Permutations that differ only in model, or in nothing but iteration, share one prerun image. Renaming a parameter doesn't change its hash.
- **The Dockerfile is assembled in a fixed order** (`joinFragments` in `src/execution/prerunDockerfile.ts`): base image, `WORKDIR /workspace`, code state, prompt set, a tag of the starting commit (`refs/thunderjar/start`), harness, initial prompt. A fragment may only reference its own `files/` folder.
- **Two Docker services.** `hostDocker` is the local daemon and checks the registry. `runtimeDocker` is where builds and containers run: the same as the host unless the project config sets a remote runtime. These are different objects when a runtime is configured.
- **Some code predates `runNext`.** `src/execution/containerRun.ts` still has `runInContainer`, an older equivalent of the agent steps above. `runNext` imports only `parseExecution` from it. `src/store/runDataStore.ts` and `src/services/RunDataStore/` also overlap. Read `runNext` as the source of truth for `run`.
- **Settings live outside the test case.** Concurrency, upload backlog, upload concurrency and cache warm-up come from `THUNDERJAR_*` env vars (`src/cli/index.ts`). The test case itself pins its parameters.

### Next sections I'd write

Not yet covered, and each is a read-through of its own:

1. Parameters and hashing (`hashPermutations`, how `resolve` and `applyParameter` feed the image).
2. Remote runtimes (`.thunderjar/fly-client/`).
3. The instruments and measurement API.
4. Capture and `remeasure`.
5. The run data store schema and summary aggregation.
