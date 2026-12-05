# Thunderjar architecture guide

Written from the code in this repo (v0.6.1). 1. Overview of a run.
2. How a test case becomes permutations and prerun images, and what the hashes are for.

More sections can follow.

## 1. Overview: `thunderjar run <test case>` to recorded results

### The shape in one paragraph

A **test case** is a file in `.thunderjar/test-cases/`. It expands into a matrix of **permutations**: one choice from each parameter axis (base image, code state, prompt set, harness and model, and so on), times N **iterations**. Each permutation gets a **prerun image**, a Docker image that holds the starting workspace and the agent. Each iteration starts a container from that image and runs the agent. The container is then **committed** into a **postrun image**. The measurements run in a fresh container from the postrun image. The container run and its measures are recorded in the **run data store**.

### Pipeline

```mermaid
flowchart TD
  A["cli/index.ts<br/>build services once"] --> B["cli/program.ts<br/>Commander, log setup"]
  B --> C["commands/run/run.ts<br/>parse flags, map Services to Dependencies"]
  C --> L1["L1 runCommand<br/>resolve test case, preflight, displayer, Ctrl+C"]
  L1 --> L2["L2 runTestCase<br/>plan, hooks, ensureImages"]
  L2 --> L3["L3 runManifest<br/>record execution, scheduler, uploads"]
  L3 --> P["runPermutation (one per run)<br/>agent, commit, record, measure"]
  P --> S[("run data store")]
```

All of `run` lives in `src/runNext/`. Its levels are `runCommand`, then `runTestCase`, then `runManifest`, then `runPermutation`. `src/runNext/AGENTS.md` describes the layering. Lower levels never print. They write to the run state (`ApplicationState`), and the displayer renders that state.

### Step by step

**0. Startup (`src/cli/index.ts`, `program.ts`)**
- `index.ts` builds every service once: clock, env, io, two Docker services, run data store, random, fs, state, displayer, tracer, interrupts and run settings. Nothing below it builds a service.
- A `capture` hook command takes a fast path and skips all of this.
- There are two Docker services. `hostDocker` is the local machine, used for registry logins. `runtimeDocker` is where containers run. It is the host unless `thunderjar.config.ts` declares a `runtime`.
- The run data store is opened lazily, on first use.
- `program.ts` has a `preAction` hook. It opens a log file, `.thunderjar/logs/<timestamp>-run.log`, and with `--json` it routes text output to stderr.
- `run.ts` turns the flags into `RunOptions` and calls `runCommand`.

**1. Level 1: `runCommand` (`runNext/runCommand/runCommand.ts`)**
- `splitOptions` separates the overrides, the mode (`full`, `dry-run` or `build-only`) and the output format (interactive or `--json`).
- It starts the displayer, opens the root trace span, and calls `interrupts.listen()` for Ctrl+C.
- `resolveTestCase` reads everything the execution needs from the project:
  - It finds the `.thunderjar` root and loads the project config.
  - `loadTestCase` loads the test case and applies overrides.
  - `checkRequiredEnv` checks that the required environment variables are set.
  - `planExecution` expands the permutations and hashes them.
  - `loadMeasurements` loads the task's measurements.
  - Concurrency is the first of `--concurrency`, `THUNDERJAR_CONCURRENCY`, the runtime's value, or 1.
  - The result is a `TestCaseConfig`. After this, nothing below level 1 reads the project, except to build an image.
- `preflight` runs unless the mode is dry-run. It checks that build secrets' variables are set, that Docker is logged in to the image store's registry, and that the run data store works. It fails in seconds rather than after the agents have run.

**2. Level 2: `runTestCase` (`runNext/runTestCase/runTestCase.ts`)**
- `plan` is pure. It lays the config out as a `Manifest`: permutations, each with its hashes, image names and env, and one `PlannedRun` per permutation per iteration.
  - Run ID: `<executionId>-<permutation hash prefix>-i<n>`.
  - The execution ID is a ULID from the `Random` service.
- `--dry-run` stops here. The displayer shows the manifest.
- The runtime's `beforeExecution` hook runs. `afterExecution` runs in a `finally`, however the execution ended. Each hook runs once per execution.
- `ensureImages` runs next. `--build-only` stops after it.

**3. Prerun images (`ensureImages`, `execution/prerunBuilds.ts`, `prerunDockerfile.ts`)**
- Permutations with the same `imageHash` share one image.
- For each image, in parallel up to `buildConcurrency`, it takes the first of these that applies:
  1. The image is already in the runtime: nothing to do.
  2. With an image store, it is in the registry: pull it.
  3. Otherwise: build it, then (with an image store) push it, which tags it as the stored reference.
- The Dockerfile is assembled from each parameter's `applyParameter` fragment, in this order:
  1. Base image (starts with `FROM`)
  2. `WORKDIR /workspace`
  3. Code state
  4. Prompt set
  5. A start tag, `refs/thunderjar/start`, if `/workspace` is a git repository
  6. Harness (installs the agent and writes `/thunderjar/thunderjar-run.sh` and `model.txt`)
  7. Initial prompt (writes `/thunderjar/prompt.txt`)
- Everything the agent needs is baked into the image.

**4. Level 3: `runManifest` (`runNext/runManifest/runManifest.ts`)**
- It writes an `ExecutionRecord` with status `running`.
- It creates an upload queue and a scheduler.
- It wraps the store, so that every `recordContainerRun` also saves a summary (`saveSummary`). A page reading the store can then show progress live.
- `scheduler.run` returns one record per run.
- `uploads.drain()` waits for the pushes.
- In `finally`, it removes containers that started too late. It then records the execution as `complete` or `failed` and saves the final summary. `complete` needs all of these:
  - no exception;
  - no force quit;
  - every run `completed` with no error;
  - no upload failures.

**5. Scheduling (`runNext/scheduler/scheduler.ts`)**
- There is one worker per concurrency slot. Each worker takes the next run from the shared list.
- **Cache warm-up:** the first run of each permutation goes alone. The rest of that permutation's runs wait `THUNDERJAR_CACHE_WARMUP_MS` (default 5 s) or until the first run ends, so the prompt cache is written once.
- **Backpressure:** a worker waits while more than `THUNDERJAR_UPLOAD_BACKLOG_CAP` (default 4) images are waiting to upload.
- A thrown task becomes a `crashed` record. Runs that never started become `abandoned` records.

**6. One run: `runPermutation` (`runNext/runPermutation/runPermutation.ts`)**
It never throws. Its stages:
1. **Agent.** `docker.run(prerunImage, container, timedRun(), …)` runs a small wrapper script (`execution/runScript.ts`). The wrapper records the start time to `/thunderjar/run.json`, then runs `sh /thunderjar/thunderjar-run.sh` with stderr going to `/thunderjar/stderr.log`, then records the end time and exit code. The call passes env, secret env, the timeout and a start marker. If the start marker never appears, the outcome is `notStarted`, recorded as `failedToStart`.
2. **Collect.** It reads `run.json`, the harness result file and stderr from the container.
3. **Commit.** `docker.commit` turns the container into the postrun image. Test-case env is baked in. Secret values are not.
4. **Secret search.** If the agent was given env vars by name, it scans the postrun image's files for their values and records the names and paths found.
5. **Record.** It builds a `ContainerRunRecord` and calls `recordContainerRun`. The record holds:
   - parameters and their hashes;
   - harness, version and model;
   - the execution (timing, exit code, timed out, abandoned or failed to start);
   - the raw harness result and the stderr;
   - the reply (from the harness's `collectReply`);
   - token costs (from `collectTokenCosts`);
   - an empty `result: {}`.

   The outcome is `completed`, `crashed` (non-zero exit) or `timedOut`.
6. **Upload and measure, at once.** Both only read the postrun image.
   - If there is an image store, the postrun image goes onto the upload queue, which pushes it with its own concurrency. This frees the run slot at commit time.
   - If the outcome is `completed` and the task has measurements, `measureContainerRun` runs (`execution/measure.ts`). A measurement is an instrument from `src/instruments/` (`filesChanged`, `commits`, `shell`, `toolCalled` and others) plus a config.
     - Instruments that need the filesystem share one throwaway container started from the postrun image.
     - Instruments that read only the record (reply, tool calls) use the recorded context and need no container.
     - A throwing instrument becomes an `erroredWhileMeasuring` outcome.
7. **Record again.** The record is re-saved with `result` filled in, one entry per measurement: instrument, content hash, time and outcome. `recordContainerRun` is an upsert, so this replaces the first record.
8. **Cleanup.** The container is removed in `finally`.

Non-`completed` runs are committed and recorded but not measured.

**7. End of the execution**
- `runCommand`'s `finally` stops the displayer. This draws the final frame, or in `--json` mode prints the result to stdout.
- It then flushes the Honeycomb trace if `HONEYCOMB_API_KEY` is set.
- The exit code is 1 if the execution `failed` or there is an error in the state. It is 0 otherwise.

### Ctrl+C

`interrupts.forceQuit` is one abort signal, fired by SIGINT or SIGTERM. The effect depends on where each run is:

| Where the run is | Effect |
| --- | --- |
| Image not yet ready | `skipped` |
| Waiting for a slot | Never starts: `abandoned` |
| Agent running | Container removed: `abandoned`, with no commit |
| Measuring | Measurement containers killed, result lost |
| In the upload queue | Push cancelled |

On a force quit, `runCommand` also removes every container of the execution by name prefix and runs `afterExecution`. The exit code is 130, or 143 for SIGTERM.

### What is recorded

- **Execution record:** ID, test case, task, start and finish time, status (`running`, then `complete` or `failed`), matrix shape and overrides.
- **Container run record:** one per run, as described in step 6.
- **Summary:** an aggregate of the measurements, saved as runs land and once more at the end.
- **Store:** SQLite locally, or Postgres if configured. It lives behind the `RunDataStore` service (`src/services/RunDataStore/`). `--data-dir` overrides the location.

### Things to know

- **Legacy code.** `src/execution/` is partly legacy, and `runNext` still imports helpers from it: `planExecution`, `prerunBuilds`, `measure`, `saveSummary`, `images`. The orchestration is all in `runNext`.
- **Services and fakes.** Every service in `src/services/` has a `Fake*` twin, so the whole pipeline can be tested without Docker.
- **Not traced end to end.** I read the code of the `run` path and spot-checked the store. I did not run a real execution, and I did not read `uploadQueue`'s remaining logic or the Docker service internals.

## 2. From test case to permutations and prerun images

All of this happens in level 1, inside `resolveTestCase`, which calls `planExecution` (`src/execution/planExecution.ts`). That calls `hashPermutations` (`src/execution/hashPermutations.ts`). The result lands in `TestCaseConfig.permutations`. The pure `plan` step later turns them into the manifest. Nothing is built or run here.

### 2.1 The matrix

`loadTestCase` (`src/config/testCase.ts`) reads `.thunderjar/test-cases/<name>.ts`. It applies any CLI overrides, which replace a whole list, and checks every name against the declarations it points at. A test case has:
- one `task`;
- five arrays, one per **axis**: `baseImage`, `codeState`, `promptSet`, `harnessModel`, `initialPrompt` (`AXES` in `src/config/permutations.ts`);
- `iterations`.

`expandPermutations` takes the cross product of the five arrays, with the last axis varying fastest. Each combination is a **permutation**. Their number is the product of the axis sizes (`matrixShape`). Permutations are numbered from 1 in that order, and the number is part of the postrun image name. Iterations are not part of the matrix: they repeat each permutation later, in `plan`.

Where each axis is declared:

| Axis | Declared in | Folder with `files/`? |
| --- | --- | --- |
| baseImage | `parameters/baseImages/<name>/index.ts` | yes |
| codeState | `parameters/codeStates/<name>/index.ts` | yes |
| promptSet | `parameters/promptSets/<name>/index.ts` | yes |
| harnessModel | `parameters/harnessModels/<harness>/index.ts`. The test case names a pair, `<harness>/<model>`. | yes |
| initialPrompt | `parameters/tasks/<task>/initial-prompts/<name>.ts` | no, a single file |

The `task` is not an axis. It selects the initial prompts and the measurements.

### 2.2 What `hashPermutations` does

It works in four passes:

1. **Load.** It loads each permutation's declarations, each once, cached. Problems are collected, and thrown together as one `ConfigError`.
2. **Resolve.** If a parameter declares `resolve(config, { exec })`, it runs once per parameter, on the host. `exec` runs a shell command in the repository root. This is how a code state can turn a branch name into a commit SHA. The result must be JSON-like. A `resolve` that throws, or returns something else, is a config error.
3. **Render.** Each parameter's `applyParameter(config, ctx)` returns a Dockerfile fragment. The context includes `ctx.dir` (where its `files/` lands in the build context), the resolved value, and for a harness the version, model ID and model settings. Each parameter is rendered once and shared across permutations.
4. **Hash and assemble.** It computes the hashes below and joins the fragments into the permutation's Dockerfile (`joinFragments`, in the order listed in section 1, step 3). A harness whose Dockerfile doesn't write `/thunderjar/thunderjar-run.sh` is a config error.

### 2.3 What gets hashed

Hashes are SHA-256 over the JSON of what a parameter **outputs**, never its source. Editing a TypeScript comment in a declaration changes no hash. Changing the text it renders, or a file it copies, does.

**Parameter hash**, one per axis:

| Axis | Hashed |
| --- | --- |
| baseImage | the fragment, its `files/`, and its `runOptions` |
| codeState | the fragment and its `files/` |
| promptSet | the fragment and its `files/` |
| harnessModel | the fragment (including its version), `requiredEnv`, and its `files/`. The fragment is rendered with a **placeholder model ID** (`<modelId>`, and `<key>` for each model setting), so one harness has one hash across all its models. |
| initialPrompt | the fragment and `timeoutSeconds` |

`files/` is hashed as a sorted list of `[path, sha256(content)]`. Symlinks are followed, a dangling link counts as `null`, and symlink cycles are cut. Only `files/` is hashed and copied. The declaration's `index.ts` and any other sibling files are neither.

`resolve` results are not hashed directly. They matter only through the text of the fragment.

**Permutation hash** (`HashedPermutation.hash`): the five parameter hashes, the model ID, and the model's settings if it has any. This is the identity of "this configuration". It is deliberately **not** affected by:
- `iterations`, the task name or the measurements;
- whether the harness is called with a different model that renders to the same thing, since the model ID is hashed separately.

**Image hash** (`imageHash`): the permutation's full Dockerfile, with the harness rendered for the **real** model, plus the `files/` of the four folder parameters. It covers only what the image is built from. Two consequences:
- The harness writes the model ID into the image, and the initial prompt writes the prompt. So permutations that differ in model or prompt normally get different images.
- Permutations that differ only in things outside the image share an image but have different permutation hashes. Examples are base image `runOptions`, harness `requiredEnv` and `timeoutSeconds`. These are applied at `docker run` time, not baked into the image.

### 2.4 Prerun images

- The image name is `<prefix>-prerun:<first 8 hex of imageHash>`. The prefix is `thunderjar` unless `--image-prefix` sets another. With an image store the stored reference is `<repository>:prerun-h<8 hex>`. All the naming code is in `src/execution/images.ts`.
- `plan` carries `imageHash` and `prerunImage` on each permutation. `ensureImages` dedupes by `imageHash`, so N permutations that share an image cause one build, pull or push.
- A prerun image name is shared across executions. If the hash matches and the image exists, it is reused with no rebuild.
- To build, `buildPrerunImage` makes a fresh temp folder with the Dockerfile and, for each of the four folder roles, a copy of its `files/` at `parameters/<role>/`. The folder is named by role, not by parameter name, so the Dockerfile depends only on content. A fragment may not mention another role's folder. The temp folder is deleted afterwards, even if the build fails.

### 2.5 What the hashes are used for

| Hash | Used for |
| --- | --- |
| `imageHash` | The prerun image tag (8-hex prefix), the pull-or-build cache key, and sharing one build between permutations. |
| Permutation `hash` | The run ID (`<executionId>-<8 hex>-i<n>`). The container run record's `permutationHash`. The scheduler's cache-warm-up grouping, where a permutation's first run goes alone. Checkout and `show` also identify a container run by it. |
| Parameter hashes | Stored per axis on each container run record, next to the parameter name and any resolved value. `show` displays them, so you can see which axis changed between two runs that share a name. |
| Measurement `contentHash` | A separate hash. It covers the instrument, its version, its config and any files it uses. It is stored with each measure, and `aggregate.ts` marks a measure `stale` if the stored hash differs from the current one. This is how a changed measurement is detected. It is not part of any permutation or image hash. |

The execution's postrun image names use the permutation **number**, not a hash: `<prefix>-postrun:<executionId>-<permutation>-<iteration>`. In an image store the tag includes the permutation hash prefix: `postrun-e<id>-h<8 hex>-i<nn>`, where `nn` counts from 0.

### 2.6 Caveats

- **Abbreviated hashes.** Tags and run IDs use only 8 hex characters. Comparisons in code use the full hash.
- **Caching hazard.** Because the image tag is keyed by the hash of what is rendered, a prerun image is trusted by name. If a `resolve` result changes the text (a new commit SHA), the hash changes and a new image is built. But anything that changes the image without changing the rendered text or `files/` (for example a moving upstream tag in a `FROM` or `git clone` of a branch) will not be noticed. That is the reason `resolve` exists: pin it into the text.
- **Resolve runs once per execution.** `resolve` is called inside `hashPermutations`, from `planExecution` in `resolveTestCase`. `plan` is pure and reuses the result. I did not check whether other commands hash again on their own.
- **Not run.** I read the code and did not execute it. In particular, I did not confirm hash stability with a test.
