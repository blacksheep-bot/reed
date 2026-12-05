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

## Run design

This summarises `project-md/human-safe-space/refactor-work/architecture-plan.md`, the session notes behind `src/runNext/`, together with `interrupts.md` next to it. The plan marks each point **Decided**, **Suggested** (not yet agreed) or **Open**, and I keep those labels. After each part I say how the code today compares, because the plan is a design record and the code has moved on in places. That folder is maintained by humans, so I only read it.

### Principles

- **Pure dependency injection, no framework.** `main` (`src/cli/index.ts`) is the only place that reads `process.env` or builds real adapters. Everywhere else the ambient non-determinism rules apply, so time, randomness, the filesystem and signals are all injected.
- **Lower levels never print.** They write to a run state. An injected displayer shows it, polling each second for interactive output or printing JSON once on exit. `--dry-run` goes through the displayer too, so `--dry-run --json` prints the manifest as JSON and there is no separate `printManifest`. **Decided.**
- **Everything is built up front.** Constructing a Docker service doesn't connect or authenticate, so a dry run pays nothing for it. **Decided.**

### The levels

Three functions, each doing one kind of work and handing on to the next:

| Level | Signature | Responsibility |
| --- | --- | --- |
| 1: `runCommand` | `(testCaseName, options, deps)` | Splits the options, finds the test case on the filesystem, owns the displayer. |
| 2: `runTestCase` | `(config, deps, mode)` | Calls `plan`, then `ensureImages`, then level 3, and stops early for the mode. |
| 3: `runManifest` | `(manifest, deps)` | Builds the upload queue and scheduler, runs every run, waits for the uploads. |

Level 1 splits the command-line options into three kinds, and each goes only as far as it needs to. **Decided.**

| Kind | Examples | Goes to |
| --- | --- | --- |
| Overrides | `--iterations`, `--harness-model` | Merged into the `TestCaseConfig` |
| Mode | `--dry-run`, `--build-only` | Level 2, never the config. `RunMode` is `full`, `dry-run` or `build-only`. |
| Output | `--json` | The displayer's mode, and no further |

Two functions sit between the levels:

- **`plan`** is a pure function of the resolved config and the concurrency value. It lists every permutation and run. **Decided.** The manifest lists every image the runs need, but not which are missing: "needs building" stays out so `plan` stays pure. The trade-off, which the plan accepts, is that `--dry-run` shows the images needed, not those that would be built. The suggested manifest contents are the execution ID (a ULID), the test case name, the concurrency, and for each permutation its hash, each parameter's value, apply function text and hash in layer order, and its pre-run image. Each run has an ID of `<execution id>-<permutation hash>-i<n>`.
- **`ensureImages`** builds pre-run images that don't exist. The host checks which exist on the remote, and the runtime pulls or builds the rest. **Decided.**

The concurrency limit is part of the manifest. Its value comes from an environment variable read through `Env`, and level 2 passes it into `plan`. Everything below the manifest reads `manifest.concurrency`. **Decided** that it's in the manifest, and **Suggested** that level 2 passes it in.

### The services

All are built once in `main` and passed in as `Dependencies`. The plan lists:

| Service | What it is |
| --- | --- |
| `env` | Settings read from `process.env`: concurrency, upload backlog cap, log path, secrets |
| `clock`, `random`, `fs` | Time and timers, randomness, the filesystem |
| `hostDocker` | Docker on the machine where you typed `thunderjar run` |
| `runtimeDocker` | Docker where the containers run, with its target set by the config |
| `logger` | Writes logs to `env.logPath` |
| `state` | The run state store |
| `stdout`, `stderr` | Output streams |
| `displayer` | Shows the state, interactive or JSON |
| `interrupts` | Abort signals for Ctrl+C |
| `runStore` | The run data store: Postgres, holding run records and measurements, reached from the runtime machine |

**Two Docker services, one interface.** They are two instances of one `DockerService`, rather than two ports. The composition root decides what each points at. For a fully local run both can be the same daemon. In tests both are a `FakeDockerService`, so a test can check which one an operation went to. **Decided** that there are two. The split is a **Suggested**, "to confirm":

| Operation | Host | Runtime |
| --- | --- | --- |
| Inspect which images exist on the remote or registry | ✓ | |
| Build missing pre-run images, and pull them | | ✓ |
| Start the container, inject secrets, run the agent | | ✓ |
| Commit the image, and push it | | ✓ |

There is **no separate registry service**: registry operations are methods on `DockerService`. That would change only if uploads went somewhere that isn't a Docker registry. **Suggested.**

**State and displayer.** Lower levels call `state.update(...)`, and level 1 calls `displayer.setMode`, `start` and `stop` (the last in a `finally`). Tests assert on the state, and test the rendering separately. **Open:** what the JSON output holds (the final state, the run records or a dedicated shape), and whether the log path lives in `Env` or the config.

### The per-run lifecycle

`runPermutation(run, deps, uploads)` goes: start the container, inject secrets, run the agent script, wait, commit as a post-run image. Then, from the commit, the upload and the measurement go in parallel. **Decided.**

- **Measuring** happens in a throwaway container from the post-run image, so the uploaded image is exactly what the agent left. The results go to the run data store.
- **Uploading** goes through the upload queue rather than inline, so the run's slot frees up right away.
- **Crashes and timeouts** are distinct run statuses. They aren't measured but are recorded. Cost, tokens and wall-clock time are recorded on every run.
- **It must never throw.** It returns a `RunRecord` with a crashed status instead. If it threw, its worker would die and `Promise.all` would reject early while other workers kept running containers nobody was waiting for.
- **Open:** if a measurement fails, is that a run status, or just a missing metric?

### The scheduler

One worker per concurrency slot. Each worker takes the next run only when its current one finishes. The scheduler awaits each task itself, so it knows a slot is free without any separate bookkeeping. **Decided.**

Behaviours that are **Suggested**:

- **Prompt-cache grouping.** Iterations of the same permutation run close together. The first gets a few seconds (the plan uses 5 s) to write the prompt cache before the rest start. The plan's reason: Anthropic's default cache TTL is 5 minutes, refreshed on each hit.
- **Backpressure.** Committed images waiting to push take up disk, so workers wait before starting a run while the upload backlog is over `uploadBacklogCap`. `isBackedUp` is how the scheduler is told.

The plan also lists a caveat. Workers can sit idle during a warm-up: if the next run belongs to a permutation still warming up, the worker waits rather than skipping to one that's ready. That's simpler but wastes slots. **Open:** whether to pick the next ready run instead.

The upload queue is a separate component with its own concurrency, exposing `enqueue`, `backlog` and `drain`. **Suggested.**

### Interrupts, as designed

The plan sets Ctrl+C up as **two** steps. **Suggested.**

| Where the run is | 1st Ctrl+C (`windDown`) | 2nd Ctrl+C (`forceQuit`) |
| --- | --- | --- |
| Waiting for a slot | Never starts | |
| Agent running | Container removed, run abandoned | |
| Committed, measuring | Finishes, result saved | Killed, result lost |
| Committed, in the upload queue | Uploaded | Push cancelled |

The `Interrupts` service turns Ctrl+C into two general abort signals, so any long-running command can react in its own way. `windDown` means finish what has started and start nothing new. `forceQuit` means stop everything now. The scheduler listens to `windDown`. `runPermutation` listens to `windDown` until the commit, then `forceQuit`. The upload queue listens to `forceQuit`. A `FakeInterrupts` with a `press()` method is for tests. Abandoned runs, including those that never started, are recorded in the run data store with no separate status. **Decided.**

### How the code differs from the plan

| Topic | The plan | The code today |
| --- | --- | --- |
| Interrupts | Two signals, `windDown` then `forceQuit`. | One signal, `forceQuit`. There is no `windDown` anywhere in `src/`. The first Ctrl+C stops everything. Committed runs' measurements are cancelled, not finished. See "Pressing Ctrl+C". |
| Run ID | Full permutation hash. | The abbreviated hash (8 characters). |
| `plan` inputs | The config and a concurrency value. | Also an execution ID, passed in to keep it pure. The config also carries what was read from the project (each permutation's hashes and harness functions, and the measurements), so nothing below level 1 reads the project except to build an image. |
| `ensureImages`, `runManifest` | Take the manifest. | Also take the config, because the manifest is data only so `--dry-run --json` can print it. |
| `Dependencies` | Has `logger` and an `env` that holds the settings. | No `logger`: modules use `moduleLogger`. The settings are a separate `RunSettings`, not on `Env`. |
| Run data store | Postgres. | Postgres or a local SQLite file, from the config. |
| Parameters in the manifest | Include each apply function's text. | `PlannedParameter` has no apply source. |
| Measurement failure | Open. | A run whose measuring fails stays `completed`, with the reason in `error`. |
| Tracing and timings | Not in the plan. | A tracer service and per-phase timings (`--timings`) exist. |

The `plan` inputs, `ensureImages`, `Dependencies` and parameters rows come from the "Where it differs from the architecture plan" list in `src/runNext/AGENTS.md`. The others I found by comparing the plan with the code. I didn't check the remaining parts of the plan, such as the `FakeDockerService` test examples, against the test code.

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

## From test case to permutations and pre-run images

This all happens inside `resolveTestCase`, in `planExecution` (`src/execution/planExecution.ts`) and `hashPermutations` (`src/execution/hashPermutations.ts`). Nothing is built or run yet.

### The matrix

A test case (`.thunderjar/test-cases/<name>.ts`) declares five arrays and a few single values:

- **The five axes** (`AXES` in `src/config/permutations.ts`): `baseImage`, `codeState`, `promptSet`, `harnessModel` and `initialPrompt`.
- **Single values:** `task` and `iterations`, plus `env` and `secretEnv`.

`expandPermutations` takes the cross product of the five axes, with the last axis varying fastest. A `[1, 1, 2, 3, 1]` test case gives 6 permutations. `matrixShape` is recorded with the execution. The permutation's `number` counts from 1 in that order.

An entry is a folder name under `.thunderjar/parameters/`, with one exception:

| Axis | Declared in | Declared with |
| --- | --- | --- |
| `baseImage` | `baseImages/<name>/index.ts` | `declareBaseImage` |
| `codeState` | `codeStates/<name>/index.ts` | `declareCodeState` |
| `promptSet` | `promptSets/<name>/index.ts` | `declarePromptSet` |
| `harnessModel` | `harnessModels/<harness>/index.ts` | `declareHarness` |
| `initialPrompt` | `tasks/<task>/initial-prompts/<name>.ts` | `declareInitialPrompt` |

A `harnessModel` entry is a pair, `<harness folder>/<model id>`, for example `claude-code-2.1.311/claude-haiku-5-5`. The harness declares which models it accepts, and a model may carry settings.

### Stages inside `hashPermutations`

1. **Load.** Each permutation's parameters are loaded from their declarations. A parameter named by several permutations is loaded, resolved and rendered once.
2. **Resolve.**
   - Every parameter's optional `resolve(config, { exec })` runs once, on the host, before anything is rendered. Its working directory is the git repo root.
   - It must return something JSON can hold. Typical uses are `git ls-remote` to turn a branch into a commit SHA.
   - If any `resolve` fails, nothing is rendered, and all the failures are reported together.
3. **Render.** Each parameter's `applyParameter(config, ctx)` returns a Dockerfile fragment. `ctx` carries `dir` (where its `files/` lands in the build context), `resolved`, and for a harness, `version`, `modelId` and `model`. The renderer enforces:
   - A base image fragment must start with `FROM`.
   - A fragment must be a string.
   - A fragment may only name its own `files/` folder.
4. **Hash** each parameter, then each permutation, then its image. See below.
5. **Join.** `joinFragments` assembles the Dockerfile: base image, `WORKDIR /workspace`, code state, prompt set, a `RUN` that tags `refs/thunderjar/start` when `/workspace` is a git repo, harness, initial prompt. Empty fragments add no line. The result must mention `/thunderjar/thunderjar-run.sh`, which the harness has to write, or it's a config error.

`planExecution` then adds what the run needs but the hash doesn't cover: the pre-run image name, the harness's env names, the test case's `env` and `secretEnv`, the base image's `runOptions`, the initial prompt's `timeoutSeconds`, and the harness's collectors.

### What gets hashed

Every hash is a SHA-256 of `JSON.stringify` of an object. All of them hash what a parameter outputs, never its source. Editing a comment in a declaration changes nothing.

| Hash | Hashed content | Identifies |
| --- | --- | --- |
| Base image, code state, prompt set parameter hash | The rendered fragment, the sorted `[path, sha256]` list of its `files/` folder, and for a base image its `runOptions` | The parameter |
| Harness parameter hash | The fragment rendered with a **sample** model ID (`<modelId>`) and sample settings, `requiredEnv`, and `files/` | The harness. The model is deliberately left out. |
| Initial prompt parameter hash | The rendered fragment and `timeoutSeconds` | The prompt |
| **Permutation hash** | All five parameter hashes, the real model ID, and the model's settings if it has any | The permutation, and so its runs |
| **Image hash** | The full joined Dockerfile, with the real model rendered in, and the `files/` lists of the four folder parameters | The pre-run image |

Details of the file hashing:

- Symlinks in `files/` are followed, so editing the target changes the hash.
- A dangling symlink is listed with no content.
- The folder's own name is left out, so renaming it keeps the hash.

Two things follow from how these are built:

- **A model change touches only the permutation hash and the image hash.** The harness hash uses a sample model, so switching models doesn't change the harness's own hash. The real model reaches the permutation hash directly, and the image hash through the Dockerfile text.
- **The image hash leaves out some things.** `runOptions`, `timeoutSeconds`, `env` and `secretEnv` don't reach it, because they aren't in the Dockerfile text or `files/`. Changing only those keeps the image and starts runs with different options. `runOptions` and the timeout are still in their parameter hashes, so the permutation hash moves.

### What the hashes are used for

| Hash | Used for |
| --- | --- |
| **Image hash** | The pre-run image's name is `<prefix>-prerun:<first 8 hex chars>` (`src/execution/images.ts`), or `<repository>:prerun-h<8>` in an image store. The hash is the cache key. `ensureImages` skips a build if the runtime already has that tag, and permutations with equal image hashes share one build. |
| **Permutation hash** | The run ID is `<execution id>-<8 chars>-i<n>`. It is stored on every `ContainerRunRecord` as `permutationHash`. The scheduler groups by it for cache warm-up. Post-run image names in a store carry it too (`postrun-e<exec>-h<8>-i<nn>`), as does `checkout`'s run id. Because it is stable across executions, the same permutation can be compared between executions. |
| **Parameter hashes** | Stored per axis on each record as `parameters.<axis>.parameterHash`, beside the parameter's name and anything it resolved to. `show` prints them, abbreviated. They show which input changed when two executions' results differ. |
| **Measurement `contentHash`** | A separate hash, from `src/config/measurements.ts`: the instrument and its version, the config and the measurement's files. It is stored with each measure. If it differs from the current measurement's, `show` and `aggregate` mark the stored result **stale** ("measured before the measurement or its instrument changed"). |

Only the first eight characters appear in names, via `abbreviateHash`. Code compares the full hash.

### Why `applyParameter` must be deterministic

The image hash is computed from the text `applyParameter` returns, so the same text must always build the same image. If a fragment cloned a moving tag, a stale image would be reused after the tag moved, and a run couldn't say which commit it started from.

The fix is `resolve`. It runs once per execution. Its result flows into the fragment text, and so into the hashes. Each run records what it resolved to in `parameters.<axis>.resolved`. `.agents/skills/tj-general/SKILL.md` states this as the one rule.

## Inside a single container run

Step 5 above gives the sequence. This section goes into what the container executes, what is read back out of it, and how the post-run image is made. The code is `runPermutation.ts` for the sequence, `src/execution/runScript.ts` for the script, and `src/docker/docker.ts` for the Docker calls.

### What the container executes

Everything the agent needs is already in the pre-run image, so Thunderjar adds only timing. `docker run` is invoked as:

```
docker run --name <container> --pull <never|missing> \
  -e <harness env names> <base image runOptions> \
  -e NAME=value (test case env) -e <secretEnv names> \
  --entrypoint sh <prerun image> -c "<timed script>"
```

- **Env by name.** Variables the harness needs, and `secretEnv`, are passed as `-e NAME`. Docker copies the value from Thunderjar's own environment, so values never appear on a command line.
- **Env with values.** The test case's `env` is the only env passed as `NAME=value`, because it isn't secret.
- **Order.** `runOptions` come before the test case's env and the secret names, so those win over anything `runOptions` also sets.
- **Pulling.** The local daemon never pulls (`never`). A remote runtime may (`missing`), so it can fetch the image from the image store.
- **Entrypoint.** The image's entrypoint is replaced with `sh -c`, so the script below is all that runs.

The "timed script" (`timedRun()`) does this, in order:

1. Write `{"startedAt": <ms>}` to `/thunderjar/run.json`.
2. Remove any old `/thunderjar/result.json`.
3. Print the start marker line, `thunderjar: run script started`.
4. Run `sh /thunderjar/thunderjar-run.sh` with stderr redirected to `/thunderjar/stderr.log`.
5. Write `{startedAt, finishedAt, exitCode}` to `run.json`.

`thunderjar-run.sh` is the harness's. Its fragment writes it, usually with `writeRunScript(command)`. The prompt is at `/thunderjar/prompt.txt` and the model ID at `/thunderjar/model.txt`, written by the initial prompt and harness fragments. The script runs in the image's last `WORKDIR` as the image's last `USER`. It must leave the agent's result at `/thunderjar/result.json`. The test case's measurements, the reply and the token costs all depend on that file.

**Timeout and start detection** (`runContainer`):

- Thunderjar watches the container's stdout for the marker line. The timeout only starts once the marker arrives, so a slow runtime pulling or starting the container doesn't eat the agent's time.
- If the marker hasn't arrived within `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600), or `docker run` fails before it, the result is `notStarted`. The container is removed and the run is recorded as `crashed` with the reason. There is nothing to commit.
- After `timeoutSeconds` from the marker, `docker kill` is tried 3 times, 2 seconds apart. If it never succeeds, the local `docker run` process is killed instead. The container is left stopped, and the outcome is `timedOut`.
- A non-zero exit from the *script* does not throw. It is read from `run.json`. Docker itself failing throws a `DockerContainerError`, which `runPermutation` turns into a `crashed` run.

### What gets collected

`runPermutation` reads three files out of the stopped container, with `docker cp` (`readContainerFile`). A missing file gives `undefined`, not an error.

| File | Becomes | How |
| --- | --- | --- |
| `/thunderjar/run.json` | `execution` in the record: `startedAt`, `finishedAt`, `exitCode`, `timedOut`, `timeoutSeconds` | `parseExecution` checks the epoch-ms values and clamps a finish before the start (clock stepped back). If the run was killed, it holds only the start, so `finishedAt` is the kill time, `exitCode` is null and `timedOut` is true. Anything invalid throws. |
| `/thunderjar/result.json` | `harnessResult`, the raw text, kept as is | Also feeds `reply` and `tokenCosts`. |
| `/thunderjar/stderr.log` | `harnessStderr` | Only the last 16 KiB are stored (`storedStderr`). The log gets the last 4000 characters when a run doesn't end cleanly. |

The record then gets two things derived from the raw result, by functions the harness declares:

- **`reply`.** The harness's `collectReply(harnessResult)` returns the agent's final text. If there's no result file, no collector, or the collector throws or returns a non-string, the reply is `{ outcome: "unavailable", reason }`. A bad collector doesn't fail the run.
- **`tokenCosts`.** The harness's `collectTokenCosts(result, { version, modelId })` returns per-model token counts and cost. A missing file gives reason `absent`. A throw or a wrong shape gives `unparseable`, with a warning logged. A harness with no collector gives `notReported`.

What the agent did, as opposed to what it said, is read later, during measuring. The harness's `collectToolCalls` and `collectSkillsInvoked` run inside the measurement container against the agent's session transcripts. Claude Code's are under `~/.claude/projects/`.

### How the post-run image is made

After collecting, the container is committed. It is stopped, so the commit takes its filesystem as the agent left it. That includes the workspace, any commits the agent made, and the agent's own session files. The sequence is:

1. `docker image inspect` the pre-run image for its entrypoint, command and environment.
2. `docker container inspect` the container for its variable **names** only. Values never leave Docker.
3. `docker commit` the container as the post-run image. The image is named `<prefix>-postrun:<execution>-<permutation>-<iteration>`. Each `--change` is one of the following.

| Change | Why |
| --- | --- |
| `ENTRYPOINT` and `CMD` copied from the pre-run image | Without them the commit would keep the `sh -c <timed script>` override, and starting the post-run image would run the agent again. |
| `ENV NAME=` for every variable the container had that the image didn't | Plain `docker commit` would save the agent's API key in the image's config, which gets pushed. Docker can't remove a variable in a commit, so it is blanked instead. |
| `ENV` with the image's own value for each variable the image has | Restores the value if the container was run with a different one. |
| `ENV NAME=value` for the test case's non-secret `env` | The image keeps these, so measurements run with them. |

The blanking is by rule rather than by list. It covers a harness's `requiredEnv`, `secretEnv`, and anything `-e` or `--env-file` in `runOptions` added. A value with a newline can't be written in an `ENV` change and throws an error that names the variable but never shows the value.

Commit happens for every outcome except `notStarted`. That means `crashed` and `timedOut` runs get a post-run image too.

**Secret search.** The config is scrubbed, but the files aren't. The agent, or something it runs, can write a key into a log, a `.env`, shell history or a session file. So when the agent was given any secret by name, a short-lived container is started from the post-run image. Only names of variables whose value is at least 12 characters and has no newline are searched (`searchableSecrets`).

- The container is given each secret with `-e NAME`.
- Inside, `find` and `grep -F` compare every file against `$NAME`, skipping `/proc`, `/sys` and `/dev`.
- It writes only `NAME<tab>path` lines, then `complete`, to `/thunderjar/secret-search.tsv`.
- `parseSecretSearch` turns that into `secretsFound`: the names, the number of files and up to 20 paths. If the image lacks `find`, `xargs` or `grep`, or the search doesn't finish (120 s by default), it records `secretSearchFailed` and the reason.

This runs before the image is pushed, and it records but does not stop the run.

### After the commit

- The `ContainerRunRecord` is written to the store, with `result: {}`.
- The post-run image goes to the upload queue if there is an image store, and the record points at the stored reference.
- If the run completed and the task has measurements, throwaway measurement containers start from the post-run image. Each one is removed when its measurements are taken, and nothing it writes reaches the post-run image.
- Finally the agent's container is removed, whatever happened.

## Measurements

A measurement is a check on a finished run. It is declared once per task, taken once per run, and stored with the run. The numbers on screen are computed from what was stored, using the metrics as declared now, not as they were at run time.

### How they're declared

Each measurement is a file, `.thunderjar/parameters/tasks/<task>/measurements/<name>.ts`. The file name, minus `.ts`, is the measurement's name. A file whose name has a further dot, such as `isPrime.test.ts`, is a bundled file that comes with a measurement, not a measurement itself.

```ts
export default declareMeasurement({
  instrument: "bunTestFile",
  config: { subject: "**/isPrime.ts", test: "./isPrime.test.ts" },
  metrics: { passRate: { stat: "mean" } },
});
```

It has three parts:

- **`instrument`:** one of eleven built-ins, listed in `src/instruments/instruments.ts`. `fileCreated`, `grep`, `bunTestFile`, `jsAst`, `shell`, `commits` and `filesChanged` look at the workspace. `replyMatches` looks at the agent's reply. `skillInvoked`, `toolCalled` and `fileRead` look at what the agent did. Anything custom is `shell`, which runs any command.
- **`config`:** whatever that instrument takes, for example a glob and a pattern.
- **`metrics`:** one or more named numbers, each with a `stat`, an optional `score` and an optional `better`.

A metric works in two steps. Its `score(value)` turns one run's measured value into a number or a boolean, or `undefined` for "doesn't apply to this run". Its `stat` combines those scores across a permutation's iterations. The statistic decides which kind of score it accepts:

| `stat` | Combines | Result |
| --- | --- | --- |
| `rate` | booleans | the fraction that are true |
| `count` | booleans | how many are true |
| `mean`, `median`, `min`, `max`, `sum` | numbers | that statistic |

Some instruments have a default score, so a metric can leave `score` out. For `fileCreated` it's the boolean itself, for `shell` it's whether the exit code was 0, and for `bunTestFile` it's `passed / total`. For the rest, such as `commits`, `toolCalled` or `jsAst`, a metric must give its own `score`. `better: "higher" | "lower"` only tells the display which direction is good.

**Checked at load time.** `checkMeasurements` (`src/config/measurements.ts`) runs during `resolveTestCase`, so a bad measurement fails the run before anything is built. It checks that the instrument exists, that its config is valid, that bundled files exist, that the metric names are identifiers, and that every stat fits its score kind.

**Content hash.** Each measurement gets a `contentHash`: SHA-256 of the instrument name, the instrument's `version`, its config, and the hashes of any bundled files. It leaves out the measurement's name and its metrics. This is the hash described under "What the hashes are used for". The instrument `version` is the version of the shape of its value, so changing that shape makes old stored values stale instead of letting a new `score` misread them.

### Where they actually execute

Measuring runs in `runPermutation` after the commit, only for a `completed` run. It's skipped when the agent crashed or timed out, or when the task has no measurements. The pieces are:

- **Instrument logic runs on the host**, inside the Thunderjar process. It calls `evaluate(config, ctx)`.
- **What the context asks for runs in a container.** `ctx.exec`, `readFile`, `writeFile`, `glob`, `skillsInvoked` and `toolCalls` are executed in a **measurement container** started from the post-run image, named `<container>-measure-<n>`. It's a throwaway. Nothing it writes can reach the post-run image, which stays exactly as the agent left it. It gets the agent's variables by name, which is safe because the container is removed and never committed.
- **One container serves every in-container measurement of the run.** `measureContainerRun` opens a context once for all instruments that need the filesystem and takes those measurements one after another. Each context is a single shell session (`src/docker/shellSession.ts`): one `docker run --interactive` whose shell is fed commands over stdin. That makes a command cost one round trip, instead of the several a `docker exec` costs on a remote runtime.
- **Some instruments need no container.** Those with `usesContainer: false` (for example `replyMatches`) read only the recorded reply and result, so they run on the host against a context whose container methods throw. They run alongside the container measurements.
- **Where commands run.** The shell's working directory is the image's last `WORKDIR`, which is where the agent worked. `bunTestFile` copies its bundled test into `.thunderjar-measure/` inside the container, runs `bun test` with `THUNDERJAR_SUBJECT` set to the subject's path, and reads a JUnit report back.
- **What `skillsInvoked` and `toolCalls` do.** They run the harness's collector (`collectSkillsInvoked`, `collectToolCalls`) inside the container, usually reading the agent's session transcripts. A harness without a collector, or transcripts that can't be read, give an `unavailable` result, and the instrument records `skipped`.

Each instrument returns one of three outcomes:

| Outcome | Meaning |
| --- | --- |
| `measured` with `data` | The value. This is what `score` reads later. |
| `skipped` with a reason | Nothing to measure, for example no file matched the glob. |
| `erroredWhileMeasuring` with a message | The instrument threw. It is caught and stored. |

If Thunderjar itself is force quit while measuring, the measurement containers are removed and the measures are discarded. The run stays `completed` with an `error` note.

### What is stored

For each measurement, the run's record holds `{ instrument, contentHash, measuredAt, outcome }` under `result[<name>]`. The record is written once without measures and again with them. **Raw values are stored, not scores.** The metrics are applied later, which is why a change to a `score` or `stat` can be re-read without re-measuring.

`thunderjar remeasure` takes a past run's measurements again, against the stored post-run image, without running the agent. It does that in a new `-remeasure-<n>` container, and keeps the earlier results in `earlierResults`. It can't do it for a run that never started, was abandoned, or whose post-run image was purged.

### From stored values to the numbers you see

This is `aggregatePermutation` (`src/execution/aggregate.ts`), called from `summariseExecution` for each permutation. `show` and `view` both read this one summary, so they agree. It's also saved to the store after each run (`saveSummary`) for pages with no project code.

For each measurement, and then each of its metrics, across one permutation's iterations:

1. **Decide which runs have a value.** A run is left out of the whole measurement, and counted with a reason, if its measure is:
   - missing (`notMeasured`),
   - `skipped`,
   - `erroredWhileMeasuring`, or
   - **`stale`**: its stored `contentHash` differs from the measurement's current one.
2. **Score each remaining value** with the metric's `score`, or the instrument's default. The result is one of:
   - a score, which must be of the kind the stat combines (booleans for `rate` and `count`, finite numbers for the rest);
   - `notApplicable`, if `score` returned `undefined`;
   - `scoreFailed`, if `score` threw or returned the wrong type.
3. **Combine** the scores with the stat. Booleans count as 1 and 0, so a `rate` is a mean and a `count` is a sum. With no scores the value is `undefined`.

Nothing is zero-filled. A run that couldn't be scored is left out, not counted as a failure. Each metric reports `value`, `applicable`, `notApplicable` and a `failed` list. The permutation also has a `leftOut` list of runs with why.

That is why "pass rate 0.5" needs a second look. It might be 1 of 2 runs passing, or it might be 1 of 2 *measured* runs with others skipped or stale. The `applicable` count and `leftOut` list say which.

**Other numbers in the same summary** don't come from measurements. They come from the run record directly:

- **Duration:** `finishedAt - startedAt` per run.
- **Tokens and cost:** from `tokenCosts`, only over runs that reported them. Cost only where it can be trusted.
- **How the agent ended:** `done`, `exited 1` and so on, tallied.
- **Unclean runs:** a run with a non-zero exit, a timeout or no result file. It gets a hint taken from the last line of stderr or the result file.

Duration, tokens and cost are shown as a spread: mean, min, max and the number of runs they cover.

**Comparing configurations.** The summary also works out which axes vary between permutations, and which parameters are common to all, so a comparison table shows only what differs. Because every permutation in a test case is scored by the same measurements, those columns are comparable, which is the point of the tool as described in `AGENTS.md`.

## Configuration

Two things configure a run: the project's `.thunderjar/thunderjar.config.ts`, and environment variables read from the shell. Thunderjar reads variables only through the `Env` service, built once in `src/cli/index.ts`. Bun also loads a `.env` file in the working directory, which is how this repo's `.env.template` gets applied.

### `thunderjar.config.ts`

The file default-exports `declareConfig({...})`. `loadProjectConfig` (`src/config/projectConfig.ts`) loads and checks it during `resolveTestCase`. Any problem is a `ConfigError` before anything is built.

| Field | Required | What it does | Default |
| --- | --- | --- | --- |
| `imageStore` | yes | `{ repository, deleteCommand? }`, or `null`. `repository` is a Docker repository name without a tag, such as `ghcr.io/acme/images`. With a store, pre-run and post-run images are pushed to it. `deleteCommand` is what `purge image` runs when a registry refuses a standard delete. | `null` keeps images in the daemon that built them. |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | None |
| `runtime` | no | `{ command, concurrency?, beforeExecution?, afterExecution? }`. `command` is any program that takes the `docker` CLI's arguments, for example `["docker", "--context", "cloud"]`. Images build on it and containers run on it. It requires `imageStore` to be non-null, because the runtime pulls the images from the store. | None: the local daemon, concurrency 1 |
| `build` | no | `{ secrets?, ssh?, concurrency? }`. `secrets` are `{ id, env }` pairs passed to `docker build --secret id=…,env=…`. `ssh: true` passes the host's SSH agent. `concurrency` is how many pre-run images build at once. | No secrets, no SSH, concurrency 1 |

Details on a few fields:

- **`runtime` hooks.** `beforeExecution` and `afterExecution` are commands run once per execution, never for `--dry-run`. If `beforeExecution` exits non-zero, nothing runs. `afterExecution` runs however the execution ends, except after a failed `beforeExecution`. The old names `beforeRun` and `afterRun` still load, with a deprecation warning on stderr. A `runner` field is rejected, since runner mode was removed.
- **`build.secrets`.** `preflight` stops the run if a secret's environment variable is unset. The value is read by Docker from Thunderjar's environment. It is never in an image layer, the run data or any hash.
- **`concurrency`.** `run` resolves it from `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then `runtime.concurrency`, then 1. `build.concurrency` is separate and only governs image builds.

The test case has its own two environment fields, covered earlier in this guide:

- **`env`:** names and values, set on each container and kept in the post-run image.
- **`secretEnv`:** names only, passed in and scrubbed from the commit.

A harness declares the names it needs in `requiredEnv`. An entry may be `{ oneOf: [...] }`, and the first one that's set is the one passed. `checkRequiredEnv` fails early if any are unset or empty.

Command-line flags that sit beside the config:

- **Test case overrides.** `--iterations <n>`, and a comma-separated list per axis, replace the test case's own values. They are recorded on the execution.
- **`--concurrency <n>`**, **`--image-prefix <name>`** (default `thunderjar`) and **`--timings`** are run-only flags.
- **`--data-dir <dir>`** replaces `runDataStore` with `<dir>/runs.sqlite`.

### Where run data is stored

`openStore` (`src/cli/dataDir.ts`) picks the store each command uses. With `--data-dir` it uses `<dir>/runs.sqlite`. Otherwise it uses the config's `runDataStore`.

| Store | Configured as | Where it lives |
| --- | --- | --- |
| SQLite | `sqliteStore({ path })` | A file. `path` is relative to the project folder, the one holding `.thunderjar/`, unless absolute. Tables are created on first use. This repo's config uses `./.thunderjar/.data/runs.sqlite`. |
| Postgres | `postgresStore({ urlEnv, schema?, adminUrlEnv? })` | A shared database. The connection URL is in the environment variable named by `urlEnv`, so no credential is in the config. If it's unset, `run` fails with a message that suggests `--data-dir`. Tables live in `schema` (default `thunderjar`). |

Postgres needs a separate admin step. `thunderjar db migrate` (alias `db setup`) creates the schema and tables with the URL in `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). The URL `run` uses only needs to select, insert and update.

Both stores hold the same data, described in "Where results end up": executions, container runs and saved summaries. `run` opens the store lazily, and `preflight` calls `check()` first, so an unusable store fails before anything is built. The location is shown to the user with the run.

Run data is only the records. Post-run images are held separately: in the runtime's Docker daemon, and in the image store if there is one.

### Environment variables

Variables that Thunderjar itself reads, which affect a run:

| Variable | Effect | Default | Read in |
| --- | --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | Containers running at once. `--concurrency` wins over it, and it wins over `runtime.concurrency`. A value that isn't a whole number of 1 or more is ignored. | The runtime's, or 1 | `src/cli/index.ts` |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more post-run images than this are waiting to upload. 0 or more. | 4 | `src/cli/index.ts` |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Post-run images pushed at once. | 2 | `src/cli/index.ts` |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run goes alone, to write the prompt cache, before its other iterations start. 0 disables it. | 5000 | `src/cli/index.ts` |
| `THUNDERJAR_DOCKER` | The Docker executable for the host daemon, in place of `docker`. It still serves the host (for example the registry check) when `runtime.command` is set. The runtime then uses `runtime.command` instead. | `docker` | `src/cli/index.ts`, `src/docker/docker.ts` |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print its start marker before it's given up on as `notStarted`. | 600 | `src/docker/docker.ts` |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | How long the post-run secret search may take. | 120 | `src/execution/secretSearch.ts` |
| `THUNDERJAR_LOG_FILE` | Where the diagnostic log goes, as with `--log-file`. | `.thunderjar/logs/<time>-<command>.log` | `src/cli/program.ts` |
| `THUNDERJAR_LOG_LEVEL` | How much the log holds, as with `--log-level`. `-v` sets debug. | The program's default | `src/cli/program.ts` |
| `HONEYCOMB_API_KEY` | Turns tracing on. Spans of the execution are sent to the `thunderjar` dataset. | Off: a no-op tracer | `src/cli/index.ts` |
| `HONEYCOMB_API_ENDPOINT` | Overrides the Honeycomb endpoint. | Honeycomb's | `src/cli/index.ts` |
| `DOCKER_CONFIG` | The folder holding Docker's `config.json`, where the registry login is read from. | `~/.docker` | `src/docker/registry.ts` |
| `HOME` | Used to find `~/.docker` when `DOCKER_CONFIG` is unset. | None | `src/docker/registry.ts` |
| `TMPDIR` | Where build contexts and `docker cp` scratch folders go. | `/tmp` | `src/execution/prerunBuilds.ts`, `src/docker/docker.ts` |

Variables whose **names come from the project**, so what Thunderjar needs depends on the config and test case:

| Where the name comes from | Needed when | If missing |
| --- | --- | --- |
| A harness's `requiredEnv`, for example `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENROUTER_API_KEY` or `COPILOT_GITHUB_TOKEN` | Any test case that uses the harness | `ConfigError` before any build |
| A test case's `secretEnv` | The test case runs | `ConfigError` before any build |
| `build.secrets[].env` | Always, when the config lists it | `ConfigError` in `preflight` |
| `postgresStore`'s `urlEnv` (this repo's scaffold uses `THUNDERJAR_DB_URL`) | The store is Postgres | `ConfigError`, suggests `--data-dir` |
| `postgresStore`'s `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`) | `thunderjar db migrate` only | Migrate fails |

Variables that Thunderjar **sets** for the processes it starts:

| Variable | Set on | Value |
| --- | --- | --- |
| `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` | The runtime's `beforeExecution` and `afterExecution` commands | The execution ID, how many containers run at once, and how many runs the execution has. For hooks, `THUNDERJAR_CONCURRENCY` is overwritten with the execution's value. |
| `THUNDERJAR_SUBJECT` | The `bun test` that `bunTestFile` runs in the measurement container | Absolute path of the file under test |
| The test case's `env` | Each agent container, and kept in the post-run image | As given |

Some variables in this repo are **not read by Thunderjar** but by this repo's own `.thunderjar/` files. They only matter for runs of this repo's config:

| Variable | Effect |
| --- | --- |
| `THUNDERJAR_REMOTE=1` | `thunderjar.config.ts` switches to the remote shape: a ghcr image store, Postgres run data and a Fly runtime. |
| `THUNDERJAR_RUN_DATA=sqlite` | With `THUNDERJAR_REMOTE=1`, keeps run data in the local SQLite file. |
| `THUNDERJAR_IMAGE_REPOSITORY` | Overrides the remote image store's repository. |
| `FLYIO_INSTANCE_SIZE`, `CONCURRENCY_RATIO` | The Fly machine's CPU count, and containers per CPU. Their product, rounded, is the remote `runtime.concurrency` and `build.concurrency`. |
| `FLYIO_TOKEN` (or `FLY_API_TOKEN`) | Authentication for the Fly client. |
| `FLY_APP`, `FLY_ORG`, `FLY_REGION`, `FLY_SLEEP_MINUTES`, `FLY_DESTROY_MINUTES`, `FLY_TIMER_FILE`, `FLY_CLIENT_DIR`, `FLY_CLIENT_POLL_MS`, `FLY_CLIENT_PROGRESS`, `FLY_CLIENT_LOG_FILE` | The Fly client's machine, idle timers and logging. See `.thunderjar/fly-client/settings.ts`. |
| `DOCKER_DEFAULT_PLATFORM` | Docker's own variable. `.env.template` sets `linux/amd64`. Thunderjar doesn't read it, but the `docker` processes it starts do. |

`THUNDERJAR_POSTGRES_URL` and `FAKE_DOCKER_*` appear only in tests. `SUPABASE_URL` and `SUPABASE_ANON_KEY` are read by `view`, not by `run`.

## Remote runtimes

By default, containers run in the Docker daemon on your machine. Setting `runtime.command` in `thunderjar.config.ts` moves the image builds and the containers to another Docker daemon. The `thunderjar` process itself stays where you started it: it drives the runtime through its Docker CLI, and writes the run records to the run data store itself. The reason for a remote runtime is capacity: a laptop can't run dozens of containers at once (`src/cli/HUMANS.md`).

This section describes only what the source does today. Everything in it was checked against `src/` and `.thunderjar/fly-client/`.

### The model: two Docker services

Thunderjar has no protocol of its own for a remote daemon. It runs the `docker` CLI, or whatever `runtime.command` names, and puts that command in front of every subcommand. Examples are `["docker", "--context", "cloud"]`, `["docker", "-H", "ssh://me@build-host"]` and this repo's Fly client. `src/cli/index.ts` builds two services:

| Service | Built from | What `run` uses it for |
| --- | --- | --- |
| `hostDocker` | `THUNDERJAR_DOCKER`, or `docker`, on your machine | Three things only: `checkLogin` in preflight, `inRegistry` (`docker manifest inspect`) in `ensureImages`, and comparing itself with the runtime to decide whether to log disk usage. |
| `runtimeDocker` | `runtime.command`, with `--pull missing` for `docker run` | Everything else: building, pushing and pulling pre-run images, running, committing and removing containers, `docker cp`, the secret search, measurement containers, and `docker system df`. With no `runtime` configured it is `hostDocker` itself. |

A runtime **requires an image store**. The config check fails with "needs an imageStore" if `runtime` is set and `imageStore` is `null`. The registry is the only way images reach the runtime. A `runner` field is rejected: runner mode was removed.

### How each stage differs

| Stage | Without a runtime | With a runtime |
| --- | --- | --- |
| Preflight | Run data store checked, and the registry login if there is an image store. | The same. The login check is your machine's `docker` login. |
| Pre-run image | With no image store, built in the local daemon if its tag is missing. With one, the same registry steps as on the right, run against the local daemon. | `hostDocker` asks the registry whether the image is there. If the runtime already has the tag, nothing happens. If the registry has it, the runtime **pulls** it. If not, the runtime **builds** it and **pushes** it. If the registry can't be reached, it counts as "not there", so the runtime builds and pushes. |
| Build context | Assembled in a temporary folder and built in place. | Assembled in a temporary folder on your machine and sent by the CLI to the runtime's daemon. Build secrets and the SSH agent are your machine's. |
| Container start | `docker run --pull never` | `docker run --pull missing`, so a runtime without the image pulls it from the store. |
| Collect and commit | `docker cp` and `docker commit` on the local daemon. | The same commands through `runtime.command`. Only `run.json`, the result file and stderr are copied to your machine. |
| Secret search and measurement | Containers on the local daemon. | Containers on the runtime. The measurement shell session sends its commands over one connection, because a `docker exec` on a far-away runtime costs several round trips. The code comment gives about 1.8 s each on Fly, from Europe or the US. |
| Post-run image | Committed locally. If there is an image store, it is pushed. | Committed on the runtime, and pushed from there by the upload queue. Pushing tags the image on the runtime and runs `docker push` through `runtime.command`, so the image doesn't pass through your machine. |

Details that follow:

- **Start timeout.** The agent's timeout starts only when the container prints its start marker. A container that doesn't print it within `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600) is `notStarted`. The generous default is because a remote start can include a pull.
- **Environment values.** Variables passed by name (`-e NAME`) are copied by the local `docker` CLI from your environment. Values aren't on a command line. Variables must be exported in the shell that runs `thunderjar`.
- **Registry logins.** `preflight` checks your login. The runtime's own login, to pull from and push to the store, is "set up on the runtime, not by Thunderjar" (`src/api/declarations.ts`). `doctor` is how you check it.
- **What the record holds.** A run's `postrunImage` is the stored reference when there is an image store, because its local name may exist only on a runtime that's gone. The tag is `postrun-e<execution>-h<hash>-i<nn>`.
- **Disk.** When the runtime isn't the host, `runManifest` logs `docker system df` for the runtime before and after the execution. It is logged only.

### Concurrency and lifecycle

- **How many containers.** `runtime.concurrency`, unless `--concurrency` or `THUNDERJAR_CONCURRENCY` says otherwise. `build.concurrency` is separate and is how many pre-run images build at once.
- **Hooks.** `beforeExecution` runs once, after planning and before any image work on the runtime, for example to start or size it. `afterExecution` runs once the execution ends, however it ended, for example to stop the runtime. Each is given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`. A failed `beforeExecution` stops the execution, and `afterExecution` isn't run for it. Neither runs for `--dry-run`.
- **Late containers.** If any run was given up on before its container started, the runtime may create that container after the run's cleanup. In that case, at the end, `runManifest` removes every container whose name starts with the execution's prefix.
- **Ctrl+C.** On the first press, `runCommand` removes every container with the execution's prefix on the runtime, then runs `afterExecution`. See "Pressing Ctrl+C".
- **Timeouts.** A container past its timeout is killed with `docker kill`, up to three tries 2 s apart. If the runtime can't be reached, the local `docker run` process is killed instead and the container is left to the end-of-execution cleanup.

### Checking it works: `thunderjar doctor`

`doctor` runs these checks in order and stops at the first failure:

1. The config loads.
2. If the run data store is Postgres, `check()` on it. A SQLite file has no check.
3. If there is an image store, your Docker login for its registry.
4. If there is a runtime, a probe (`src/execution/runtimeProbe.ts`). It builds a tiny `FROM scratch` image on your machine, pushes it to `<repository>:thunderjar-doctor` from your machine, and has the runtime pull it.

With no image store, or no runtime, the later checks are reported as `none`. A probe failure reads "The runtime couldn't pull from the image store", with a hint to check that the runtime can reach the registry and is logged in.

### Commands that touch images afterwards

| Command | Which Docker |
| --- | --- |
| `checkout` | The configured runtime. `--shell` opens a shell in the post-run image there. |
| `remeasure` | The **local** daemon, with `--pull missing`. It pulls the post-run image from the store to your machine and doesn't use `runtime.command`. |
| `purge` | The **local** daemon only, plus the registry's HTTP API with your existing `docker login`, and the image store's `deleteCommand` if the registry refuses a delete. It doesn't remove images from the runtime's daemon. |

### The Fly runtime in this repo

With `THUNDERJAR_REMOTE=1`, this repo's config sets `runtime.command` to `bun ./.thunderjar/fly-client/index.ts docker`, with `imageStore` on ghcr and run data in Postgres, unless `THUNDERJAR_RUN_DATA=sqlite`. Thunderjar knows nothing of Fly. The client (`.thunderjar/fly-client/`) does the work:

- **Starting the machine.** Each `docker` command first finds the machine, and runs `up` if it's missing or stopped. `up` sizes it to `performance-<FLYIO_INSTANCE_SIZE>x` with 2 GB a CPU.
- **Forwarding.** The command goes to the machine's daemon with `docker -H ssh://…`, over one shared SSH connection, with stdin, output and exit code passed through. Signals are passed on to it. For `build` it adds `--network host`.
- **The timer.** After each command, a timer file records when the last one finished. A detached `watch` process stops the machine after `FLY_SLEEP_MINUTES` and destroys it and its volume after `FLY_DESTROY_MINUTES`, but only if idle: no running containers and no `docker` command in flight.
- **The watchdog on the machine.** Its entrypoint runs the Docker daemon and exits once the machine has had no running containers and no SSH sessions for `FLY_SLEEP_MINUTES`. Fly then stops it. This is the backstop for when the client has gone, for example a closed laptop. It never destroys the machine.
- **Concurrency.** Both `runtime.concurrency` and `build.concurrency` are `round(FLYIO_INSTANCE_SIZE × CONCURRENCY_RATIO)`, set in the repo's config file.
- **Needs.** `FLYIO_TOKEN`, the `fly` CLI, and a `docker login` for the store that can push. The Fly client's own variables are in the configuration section.

## Where results end up

The run data store (`src/services/RunDataStore/RunDataStore.ts`) holds two kinds of record:

- **`executions`**: one row per execution. It holds the test case, task, status, start and finish times, the matrix shape and any overrides.
- **`container_runs`**: one row per (execution, permutation, iteration). It holds the full `ContainerRunRecord` above, including the `result` map of measurements. A third table of saved summaries backs `view`.

Post-run images live in the runtime's Docker daemon, and in the image store if there is one. The record points at the stored reference when there is one.

Other commands read the store afterwards: `show`, `executions`, `view`, `remeasure`. `remeasure` re-takes the measurements against stored post-run images.

## Pressing Ctrl+C

Ctrl+C is a **force quit**. There is no graceful wind-down, and no "finish the runs in flight" mode. SIGTERM is treated identically, apart from the exit code. The code is in `src/services/Interrupts/`, `runCommand.ts` and the lower levels, and the behaviour is pinned by tests in `runCommand.test.ts` and `runManifest.test.ts`.

### How the signal travels

1. **One signal.** `createInterrupts` turns SIGINT and SIGTERM into a single `AbortSignal`, `forceQuit`. The first signal's reason is kept.
2. **Listening only during `run`.** `runCommand` calls `interrupts.listen()` when it starts and stops listening in its `finally`. A SIGINT listener replaces Node's default exit, so it isn't installed for other commands, which would otherwise stop exiting on Ctrl+C.
3. **Each level reacts for itself.** Nothing orchestrates the shutdown from the top. Each level holds the same signal and listens to it:
   - `runCommand` removes the execution's containers and runs `afterExecution`.
   - `ensureImages` skips builds that haven't started.
   - The scheduler stops starting runs.
   - Each `runPermutation` removes its own container or measurement containers.
   - The upload queue cancels its pushes.
4. **The terminal signals Docker too.** The `docker` child processes share Thunderjar's process group, so the terminal sends them Ctrl+C as well. They would stop even without Thunderjar's own cleanup.

### What happens to each part of the execution

| Where the run is when you press it | What happens | Left behind |
| --- | --- | --- |
| Resolving the test case, preflight, or a `--dry-run` | No manifest exists yet, so there are no containers to remove, and the exit code is settled at once. Setup itself isn't cancelled, though: `runCommand` only starts waiting on the signal once setup has returned, so the 130 comes when setup finishes. | Nothing, apart from whatever setup had already started |
| A pre-run image waiting to be built or pulled | Not started: its status is `skipped`. | Nothing |
| A pre-run image already building, pulling or pushing | Thunderjar doesn't cancel it. The Docker process gets the terminal's signal. | Whatever Docker leaves from an interrupted build. A finished image stays and is reused next time. |
| A run waiting for a slot, the warm-up or upload backpressure | Never starts. Recorded as `abandoned` with `abandoned: "beforeStart"`. | No container, no image |
| A run whose agent is running | Its container is removed, which ends `docker run`. Recorded as `abandoned` with `abandoned: "running"`. | No commit, no post-run image, no measures |
| A run being collected, committed or secret-searched | The agent has already stopped, so the run's own handler no longer removes its container, and nothing in the run checks the signal until after it has recorded. But the execution-wide sweep removes every container with the execution's prefix, so a `docker cp` or `docker commit` on that container can fail. The run would then be recorded `crashed` with Docker's error. Which happens depends on timing. I haven't tested it. | A post-run image, only if the commit finished first |
| A committed run being measured | Its measurement containers are removed. The measures are not saved. The run stays `completed`, with the error "Measuring it was cancelled: Thunderjar was force quit". | The post-run image, recorded with `result: {}` |
| A post-run image waiting to upload, or uploading | Waiting pushes fail with "cancelled", and the push in progress is killed. | The image on the runtime, but not in the image store. The run's record still points at the stored reference. |

An abandoned run has `exitCode: null`, no post-run image, and `startedAt` and `finishedAt` that are when Thunderjar started it, or would have, and when it gave up. It is recorded in the run data store like any other, so `show` and `view` can list it. The display counts abandoned runs separately from crashed and timed-out ones.

### What `runCommand` does on the first press

In order, from `onForceQuit` in `runCommand.ts`:

1. Marks the state `stopping` and records the error "Interrupted (SIGINT)". The display shows "Force quitting."
2. If a manifest exists and it isn't a dry run, writes "Interrupted (SIGINT): stopping execution <id>'s containers." to stderr.
3. Calls `runtimeDocker.removeContainersNamed` with the execution's name prefix. This covers every container of the execution on the runtime, including ones started a moment too late for their run to clean up. A failure here is written to stderr, and the shutdown continues.
4. Runs the runtime's `afterExecution` hook, if there is one, at most once. A hook that fails is reported on stderr.
5. Resolves with exit code 130 (143 for SIGTERM).

Meanwhile the normal path continues on its own. The other levels, reacting to the same signal, write abandoned records and cancel uploads, and `runManifest` goes on to record the execution as `failed`.

### The exit

`runCommand` doesn't wait for that normal path. It races the run against the force-quit cleanup, and the cleanup wins: "Ctrl+C removes the execution's containers, and exits 130 without waiting" is the test's name. In the `run` command (`run.ts`) an exit code of 128 or more calls `process.exit(exitCode)`, so whatever was still pending is dropped. `finally` still stops the displayer, which draws a last frame, and flushes the tracer first.

### Things that follow

- **Records can be incomplete.** The abandoned-run records, and the execution's final `failed` status, are written by the level-3 path after the signal. The tests for `runManifest` show them being written, because they wait. In a real `run`, they race against step 3 and 4's Docker round trips and then `process.exit`. I haven't tested this race, so I can't say whether the final records reliably land. Over a remote runtime, where each Docker call is slower, the cleanup takes longer and the pending writes have more time.
- **Check the execution's status.** If an execution row says `running` long after you pressed Ctrl+C, it was cut off before its final write. Its completed runs are still in the store.
- **A second press does nothing new.** The signal is already aborted, and aborting twice changes nothing, so a second Ctrl+C is absorbed by the same handler. The process doesn't exit any faster. Its listener stays installed until `runCommand` finishes. This is from reading the code, not from trying it.
- **Exit codes.** 130 for Ctrl+C and 143 for SIGTERM. With `--json`, the result is still written to stdout on the way out.
- **Nothing is purged for you.** Post-run images that were committed stay on the runtime, and unpushed ones stay local. `purge` removes them.

## Things worth knowing

- **Image reuse.** Images are keyed by content hash, so unchanged parameters reuse images across executions.
- **Slot timing.** A worker stays busy until its run's measuring ends, not just until commit. `uploadQueue.ts`'s header comment says a slot frees at commit. In the code, `runPermutation` awaits measuring, so the slot frees after it. Only the upload is off the worker's path.
- **Code layout.** `runNext` still imports a lot from `src/execution/` (planning, image naming, build, measure, run script). Its `AGENTS.md` lists where it differs from the architecture plan it cites, which "Run design" summarises.

## Roadmap

This summarises `project-md/roadmap.md`, a loose notes file of 151 lines. It is not a committed plan. A shorter public page, `docs/roadmap.md`, says only that Thunderjar is in alpha, that breaking changes are expected to the images, metadata and config format, and what works poorly today: remote failures at high concurrency, remote resource use, a sparse browser UI and mostly stub documentation.

**About the markers.** Entries carry emoji such as ‼️, 🍳, 😴, 👐 and 🪖. Nothing else in the repo defines them, so I haven't guessed at what they mean. I've kept them beside the entries they come with. The right-hand column is my own check against the code, not something the roadmap says.

### The `run` command

| Roadmap item | Markers | In the code today |
| --- | --- | --- |
| `--max-cost`: stop starting iterations once spent | 😴 🍳 | Not found. Related, under "general": a spend cap that stops an execution past a token cost limit (😴 🪖). |
| Rerun only the failed iterations of an execution | 😴 🍳 | Not found. |
| Show image build status in the table (issue 157) | ‼️ 🍳 | The display tracks each image's status (`checking`, `building`, `pulling`, `pushing`, `ready`, `failed`, `skipped`), so this looks done. |
| Arbitrary test case runs, for example `run the-test-case --harness-model="claude-code/haiku,opencode/haiku"` | none | Partly. `--harness-model` and the other axis flags and `--iterations` exist, but they choose among declared parameters. |
| Graceful run abort: Ctrl+C should still save the images it already had | none | See "Pressing Ctrl+C". There is no graceful mode, but committed images stay, and abandoned runs are recorded. |
| Remote runs: pushing is often the bottleneck, so build a manifest that schedules work, for example so that post-run pushes don't all start at once | none | Largely what `plan`, the scheduler and the upload queue now are: a manifest, a backlog cap and a push concurrency limit. |
| Remote runs: use subscriptions for runs, and "batch runs" of several test cases at once | none | Not found. |
| Remove `--local` in favour of an env var with several configurations | none | No `--local` flag in `src/`. Only `src/cli/HUMANS.md` still mentions it. |

### The rest of the CLI

| Roadmap item | Markers | In the code today |
| --- | --- | --- |
| `checkout`: get a run's post-run image and run it, or SSH inside | none | A `checkout` command exists. |
| `restore`: a run's end state as a local branch, "better name than restore?" | 👐 🍳 | The same `checkout` command does this, as a `thunderjar/run/...` branch. `--shell` is the other mode. |
| `remeasure`: apply current measurements to past post-run images, "planned, not built" | 👐 🍳 | A `remeasure` command exists, so that note is out of date. |
| Purging pre-run and post-run images from the local daemon and the container store, and capture refs locally and remotely | none | A `purge` command exists, including `purge image`. I didn't check the capture-ref part. |

### Measurements

The roadmap's measurement items are all instruments:

| Roadmap item | In the code today |
| --- | --- |
| Skill invoked, with per-harness configuration | `skillInvoked` exists, and reads the harness's `collectSkillsInvoked`. |
| Tool call, the same | `toolCalled` exists. So does `fileRead`, which the roadmap doesn't mention. |
| `commits`: list the commits so a red-green TDD check can say commit 1 only touched the test and commit 2 only the code | `commits` exists. |
| Conversation contains: search the agent's session logs for text | Not found. |

Also relevant: "writing measurements (instrument → metrics → stat)" is on the documentation list, marked ‼️ 🍳. The "Measurements" section above covers that.

Two further roadmap items sit close to measurements:
- **MCP calls** (😴 🪖): a fake MCP server that records what was called with what.
- **A network policy for run containers** (👐 🪖).

Neither exists in the code.

### Everything else in the roadmap

- **Documentation.**
  - Root README and a getting-started guide past `init` (both ‼️ 🍳).
  - Installing the `tj` skills, and guides on tweaking skill descriptions and comparing models.
  - Helper functions, "how ready is this", remote runs, Thunderjar capture, and a security disclosure.
- **Skills.**
  - `tj-interpret-results` and `tj-iterate` (😴 🍳), and `tj-remote-setup` (👐 🍳).
  - Reworking quick-capture to share a mechanism with `tj-oneshot`.
- **Helpers.**
  - `codeStateAtTagOrBranch`, `codeStateAtCommit`, `promptSetAtTagOrBranch` and `promptSetAtCommit`. I found none of these by name, though `src/api/codeStateGitCheckout.ts` exists.
  - Shipping `codex`, `copilot` and `opencode` harness helpers like `claudeCode` (‼️ 🍳). Helpers for Claude Code, Copilot and OpenCode are in `src/helpers/harness/`. There's no Codex one.
- **Parameter configuration.** Task `dependsOn` code states, rejecting test cases that pair it with any other (😴 🍳).
- **Browser view.** Agent transcript, code diff and final output per run.
- **Tooling.** Real agent tests for Codex, Copilot and OpenCode (👐 🍳).

Because the file mixes items that have shipped with items that haven't, and doesn't date either, treat the right-hand columns as a snapshot of this checkout, not of the project's intent.
