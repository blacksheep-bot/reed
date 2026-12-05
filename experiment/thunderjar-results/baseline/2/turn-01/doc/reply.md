# How a Thunderjar run works

Written from the code in this repo (v0.6.1). Paths are relative to the repo root. This is the overview. Later sections can go deeper on any stage.

## The short version

`thunderjar run <test case>` is one **execution**, with a new ULID. It does five things:

1. **Resolve.** It loads the test case and every parameter it names, and hashes them.
2. **Plan.** It lays out a manifest of permutations and runs. This step is pure.
3. **Build.** It makes sure each permutation's pre-run image exists.
4. **Run.** Each run (one iteration of one permutation) starts a container from its pre-run image. The agent runs inside it.
5. **Record.** Each container is committed into a post-run image, then measured and recorded in the run data store.

The vocabulary, from `AGENTS.md`:

| Term | Meaning |
| --- | --- |
| Permutation | One combination of base image, code state, prompt set, harness/model pair, task and initial prompt. |
| Run, or container run | One iteration of a permutation. This is what Thunderjar starts, times and records. |
| Pre-run image | The image a container starts from. It contains the agent, the code and the prompt. |
| Post-run image | The pre-run image plus whatever the agent left behind, committed after the run. |

## The call chain

`src/runNext/` is what `run` executes. Its `AGENTS.md` lays it out as levels.

```mermaid
flowchart TD
  idx["cli/index.ts: builds every service once"] --> prog["createProgram(services)"]
  prog --> cmd["cli/commands/run/run.ts: parses flags, maps Services to Dependencies"]
  cmd --> L1["L1 runCommand: resolve test case, preflight, displayer, Ctrl+C"]
  L1 --> L2["L2 runTestCase: plan, hooks, ensureImages"]
  L2 --> L3["L3 runManifest: record execution, schedule runs, drain uploads"]
  L3 --> sch["scheduler: one worker per concurrency slot"]
  sch --> rp["runPermutation: one run, never throws"]
  rp --> up["uploadQueue: pushes post-run images"]
```

| Stage | File | Job |
| --- | --- | --- |
| Entry point | `src/cli/index.ts` | Builds every service in one place: Docker (host and runtime), run data store, clock, env, displayer, tracer, interrupts, `RunSettings`. Nothing below builds its own services. |
| Command | `src/cli/commands/run/run.ts` | Defines the flags. Calls `runCommand`. Maps the result to an exit code (130 or 143 if interrupted). |
| L1 | `src/runNext/runCommand/runCommand.ts` | Resolves, preflights, drives the displayer, handles Ctrl+C. |
| L2 | `src/runNext/runTestCase/runTestCase.ts` | Plans, runs hooks, ensures images, then hands on to L3. |
| L3 | `src/runNext/runManifest/runManifest.ts` | Records the execution, schedules the runs, drains the uploads. |
| Run | `src/runNext/runPermutation/runPermutation.ts` | Does one run end to end. |

Lower levels never print. They write to the shared application state (`deps.state`). The displayer renders that state with `renderRun`, or prints it as JSON with `--json`.

## Step by step

### 0. Startup (`src/cli/index.ts`)

- It builds the services.
- The runtime Docker is the host Docker unless `thunderjar.config.ts` sets `runtime.command`. The repo's own config uses a Fly.io client for that when `THUNDERJAR_REMOTE=1`.
- `RunSettings` come from the environment: `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_UPLOAD_BACKLOG_CAP` (default 4), `THUNDERJAR_UPLOAD_CONCURRENCY` (default 2) and `THUNDERJAR_CACHE_WARMUP_MS` (default 5000).
- The run data store is opened lazily. A SQLite file is the default, and Postgres is the alternative. The location is configured in `.thunderjar/thunderjar.config.ts`.
- A Honeycomb tracer is used only if `HONEYCOMB_API_KEY` is set. Otherwise it is a no-op.

### 1. Resolve and preflight (`runCommand`)

`resolveTestCase` is the only place that reads the project. Everything below it works from the resulting `TestCaseConfig`, apart from image builds, which read the project's files. It does these things:

- **Find the project and load config.** `findThunderjarRoot` locates the `.thunderjar/` folder, and `loadProjectConfig` loads `thunderjar.config.ts`.
- **Load the test case.** `loadTestCase` reads `.thunderjar/test-cases/<name>.ts` and applies CLI overrides.
- **Check required env vars.** `checkRequiredEnv` fails fast if a variable the harness or test case needs is unset.
- **Plan and hash.** `planExecution` expands the axes into permutations and hashes them (`hashPermutations`). It loads each harness, base image and initial prompt.
- **Load measurements.** `loadMeasurements` loads the task's measurements.
- **Pick concurrency.** It takes the first of `--concurrency`, `THUNDERJAR_CONCURRENCY`, the runtime's setting, or 1.

For anything but `--dry-run`, `preflight` then checks three things before anything is built, so failures come in seconds instead of after the agents have run:

- Build secrets are set.
- Docker is logged in to the image store's registry, if there is one.
- `runStore.check()` passes.

Ctrl+C or SIGTERM is listened for from here on. See "Interruption" below.

### 2. Plan (`plan/plan.ts`)

`plan(config, { concurrency, executionId })` is pure. The execution ID is passed in so it stays pure. It returns a `Manifest`, which holds data only, so `--dry-run --json` can print it. The Dockerfiles and functions stay in the config.

- **Permutations.** Each has a permutation hash (which identifies its runs) and an image hash (the content of its pre-run image). It also carries the harness version and model ID, env names, `runOptions` and the timeout.
- **Hashing.** Permutations that build the same image share an `imageHash`, so they share one pre-run image.
- **Runs.** There are `iterations` runs per permutation, in order. Each gets a `runId` of `<executionId>-<short permutation hash>-i<n>`, a container name and a post-run image name.
- **Image store.** If one is configured, each image also gets a stored reference.

`--dry-run` stops here. The displayer shows the manifest.

### 3. Build the pre-run images (`runTestCase`, `ensureImages`)

Unless it's a dry run, `runTestCase` runs the runtime's `beforeExecution` hook, then `ensureImages`. `afterExecution` runs in a `finally`, so it runs however the execution ends.

`ensureImages` works on one image per unique `imageHash`, up to `buildConcurrency` at a time:

| Situation | Action |
| --- | --- |
| Runtime already has the image | Nothing. |
| No image store, image missing | Build it on the runtime. |
| Image store has it | The runtime pulls it. |
| Image store lacks it | Build on the runtime, then push to the store. |

The first build failure stops any new builds and is thrown. `--build-only` stops here.

**What a build does.** `execution/prerunBuilds.ts` assembles a temporary build context. It copies each folder parameter's `files/` folder to `parameters/<role>/`. `execution/prerunDockerfile.ts` joins the parameters' `applyParameter` fragments in a fixed order:

1. Base image, which must start with `FROM`.
2. `WORKDIR /workspace`, added by Thunderjar.
3. Code state.
4. Prompt set.
5. A tag on the starting commit, `refs/thunderjar/start`, if `/workspace` is a git repo.
6. Harness. It installs the agent and writes `/thunderjar/thunderjar-run.sh` and `/thunderjar/model.txt`.
7. Initial prompt. It writes `/thunderjar/prompt.txt` and may set `WORKDIR`.

Fragments must be deterministic, because images are cached by hash. Anything that changes over time goes in a `resolve` step instead. See `.agents/skills/tj-general/SKILL.md`.

### 4. Schedule and run (`runManifest`, `scheduler`)

`runManifest` does these things in order:

- It creates the upload queue and scheduler.
- It records the execution in the store as `running`.
- It runs every run through `scheduler.run`.
- It waits for the uploads with `uploads.drain()`.
- It records the final status: `complete` if everything finished cleanly, otherwise `failed`.

The scheduler starts `min(concurrency, runs)` workers. Each worker takes the next run in manifest order. Three rules shape when a run may start:

- **Cache warm-up.** The first run of each permutation goes alone for up to `cacheWarmupMs`, or until it ends if that's sooner. That lets it write the model's prompt cache before its sibling iterations start.
- **Backpressure.** No run starts while more than `uploadBacklogCap` images are waiting to upload.
- **Stop.** No run starts once Ctrl+C has fired. Runs that never started are recorded as `abandoned`.

If a run's task throws, it is recorded as `crashed` and the others carry on.

### 5. One run (`runPermutation`)

Each run goes through these steps:

1. **Start the container.** `docker.run` starts it from the pre-run image, with the permutation's env and secret env passed in. The script it executes is `timedRun()` from `execution/runScript.ts`. That script writes a start timestamp to `/thunderjar/run.json`, prints a start marker, and runs `sh /thunderjar/thunderjar-run.sh` with stderr going to `/thunderjar/stderr.log`. It then writes `{startedAt, finishedAt, exitCode}` to `run.json`.
2. **Handle the container ending.**
   - If the container never prints the marker, the outcome is `notStarted`. The run is recorded as `crashed`, and there is nothing to commit.
   - The timeout starts counting from the marker. If it expires, the container is killed and the outcome is `timedOut`.
3. **Collect.** It reads `run.json`, the harness's result file and stderr out of the container.
4. **Commit.** `docker.commit` turns the container into the post-run image.
5. **Secret search.** If the agent was given secrets, it greps the post-run image's files for their values before the image is pushed. Only names and paths are recorded, never values.
6. **Record.** It builds a `ContainerRunRecord` and writes it with `runStore.recordContainerRun`. The record holds the parameters and their hashes, the harness/model, the execution timing, the raw harness result and stderr, the parsed reply (the harness's `collectReply`) and token costs (`collectTokenCosts`). `result` is empty at this point.
7. **Enqueue the upload.** If there is an image store, the post-run image goes to the upload queue. The queue pushes up to `uploadConcurrency` images at once, separately from the run workers.
8. **Measure.** Skipped unless the agent exited cleanly and the task has measurements.
   - `measureContainerRun` starts a throwaway measurement container from the post-run image, so the image is exactly what the agent left.
   - Instruments run on the host. What they ask of the context (`exec`, `readFile`, `glob`, and so on) runs inside the container. Instruments that read only the recorded result need no container.
   - Each measurement is stored with its instrument, content hash, time and outcome. An instrument that throws becomes `erroredWhileMeasuring`.
   - The record is written again, this time with `result` filled in.
9. **Clean up.** The run's container is always removed in a `finally`.

`runPermutation` never throws. The record it returns carries one of four outcomes:

| Outcome | Meaning | Committed, recorded, pushed | Measured |
| --- | --- | --- | --- |
| `completed` | Agent exited 0. | Yes | Yes |
| `crashed` | Non-zero exit, container never started, or Docker or the store failed under it. | Yes, except when it never started | No |
| `timedOut` | Killed at the timeout. | Yes | No |
| `abandoned` | Ctrl+C before it was committed. | No commit, no image | No |

If only measuring fails, the outcome stays `completed` and the reason goes in `error`.

### 6. Wrapping up

After the last run:

- `runManifest` waits for the uploads.
- It writes the final `ExecutionRecord`, with status `complete` or `failed`.
- It saves a summary (`execution/saveSummary.ts`). Summaries are also saved after every container-run record, so a page reading the store, such as one on Supabase, can follow progress.
- It removes any execution containers that started too late to be cleaned up with their runs.

Back in `runCommand`, the displayer draws its last frame, or prints the JSON result. The exit code is 1 if any run didn't complete or the execution failed, and 0 otherwise.

## Where results end up

The run data store (`src/services/RunDataStore/RunDataStore.ts`) holds two kinds of record:

- **`executions`**: one row per execution. It holds the test case, task, status, start and finish times, the matrix shape and any overrides.
- **`container_runs`**: one row per (execution, permutation, iteration). It holds the full `ContainerRunRecord` above, including the `result` map of measurements. A third table of saved summaries backs `view`.

Post-run images live in the runtime's Docker daemon, and in the image store if there is one. The record points at the stored reference when there is one.

Other commands read the store afterwards: `show`, `executions`, `view`, `remeasure`. `remeasure` re-takes the measurements against stored post-run images.

## Interruption

`deps.interrupts.forceQuit` is a single abort signal, fired by Ctrl+C or SIGTERM. There is no graceful wind-down. Each level reacts on its own:

| Where the run is | Result |
| --- | --- |
| Image not yet built | `skipped` |
| Waiting for a slot | Never starts: `abandoned` |
| Agent running | Container removed: `abandoned`, no commit |
| Measuring | Measurement containers killed, measures lost |
| In the upload queue | Push cancelled, counted as an upload failure |

Level 1 also removes all of the execution's containers by name prefix and runs `afterExecution`, once. The exit code is 130 for Ctrl+C or 143 for SIGTERM.

## Things worth knowing

- **Image reuse.** Images are keyed by content hash, so unchanged parameters reuse images across executions.
- **Slot timing.** A worker stays busy until its run's measuring ends, not just until commit. `uploadQueue.ts`'s header comment says a slot frees at commit. In the code, `runPermutation` awaits measuring, so the slot frees after it. Only the upload is off the worker's path.
- **Code layout.** `runNext` still imports a lot from `src/execution/` (planning, image naming, build, measure, run script). Its `AGENTS.md` lists where it differs from the architecture plan it cites. I didn't find that plan in the repo, so I haven't checked it.
