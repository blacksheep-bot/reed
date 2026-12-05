# Thunderjar architecture guide

Written from the code in this repo (v0.6.1). 1. Overview of a run.
2. How a test case becomes permutations and prerun images, and what the hashes are for.
3. A single container run: what executes, what is collected, how the postrun image is made.
4. Measurements: how they are declared, where they execute, how results become numbers.
5. Configuration: `thunderjar.config.ts`, where run data is stored, and where environment variables are read.
6. Remote runtimes: how a run works when the containers aren't on your machine.
7. Ctrl+C: what happens when you interrupt a run.
8. Run design: the levels, the services and the scheduler, as built.
9. Glossary: the terms the guide uses.
10. Not supported: things that were asked about and are not there.

More sections can follow.

## 1. Overview: `thunderjar run <test case>` to recorded results

> **Source:** `src/cli/index.ts`, `src/cli/program.ts`, `src/cli/commands/run/run.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/types.ts`, `src/services/ApplicationState/ApplicationState.ts`, `src/services/Displayer/Displayer.ts`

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

**1. Level 1: `runCommand` (`src/runNext/runCommand/runCommand.ts`)**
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

**2. Level 2: `runTestCase` (`src/runNext/runTestCase/runTestCase.ts`)**
- `plan` is pure. It lays the config out as a `Manifest`: permutations, each with its hashes, image names and env, and one `PlannedRun` per permutation per iteration.
  - Run ID: `<executionId>-<permutation hash prefix>-i<n>`.
  - The execution ID is a ULID from the `Random` service.
- `--dry-run` stops here. The displayer shows the manifest.
- The runtime's `beforeExecution` hook runs. `afterExecution` runs in a `finally`, however the execution ended. Each hook runs once per execution.
- `ensureImages` runs next. `--build-only` stops after it.

**3. Prerun images (`ensureImages`, `src/execution/prerunBuilds.ts`, `prerunDockerfile.ts`)**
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

**4. Level 3: `runManifest` (`src/runNext/runManifest/runManifest.ts`)**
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

**5. Scheduling (`src/runNext/scheduler/scheduler.ts`)**
- There is one worker per concurrency slot. Each worker takes the next run from the shared list.
- **Cache warm-up:** the first run of each permutation goes alone. The rest of that permutation's runs wait `THUNDERJAR_CACHE_WARMUP_MS` (default 5 s) or until the first run ends, so the prompt cache is written once.
- **Backpressure:** a worker waits while more than `THUNDERJAR_UPLOAD_BACKLOG_CAP` (default 4) images are waiting to upload.
- A thrown task becomes a `crashed` record. Runs that never started become `abandoned` records.

**6. One run: `runPermutation` (`src/runNext/runPermutation/runPermutation.ts`)**
It never throws. Its stages:
1. **Agent.** `docker.run(prerunImage, container, timedRun(), …)` runs a small wrapper script (`src/execution/runScript.ts`). The wrapper records the start time to `/thunderjar/run.json`, then runs `sh /thunderjar/thunderjar-run.sh` with stderr going to `/thunderjar/stderr.log`, then records the end time and exit code. The call passes env, secret env, the timeout and a start marker. If the start marker never appears, the outcome is `notStarted`, recorded as `failedToStart`.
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
   - If the outcome is `completed` and the task has measurements, `measureContainerRun` runs (`src/execution/measure.ts`). A measurement is an instrument from `src/instruments/` (`filesChanged`, `commits`, `shell`, `toolCalled` and others) plus a config.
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

> **Source:** `src/config/testCase.ts`, `src/config/permutations.ts`, `src/execution/hashPermutations.ts`, `src/execution/planExecution.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/prerunBuilds.ts`, `src/execution/images.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`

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

## 3. A single container run

> **Source:** `src/runNext/runPermutation/runPermutation.ts`, `src/execution/runScript.ts`, `src/execution/containerRun.ts`, `src/docker/docker.ts`, `src/api/files.ts`, `src/helpers/harness/claudeCode/claudeCode.ts`, `src/execution/secretSearch.ts`, `src/execution/reply.ts`, `src/execution/tokenCosts.ts`, `src/execution/agentOutput.ts`

This is the middle of `runContainer` in `src/runNext/runPermutation/runPermutation.ts`, steps 1 to 4 of section 1, step 6. The Docker calls are in `src/docker/docker.ts`, reached through `runtimeDocker` (`src/services/Docker/`). `src/execution/containerRun.ts` has an older `runInContainer` that does the same job. `runNext` doesn't call it, but it shares `parseExecution` with it.

### 3.1 What the container executes

**What is in the image.** The prerun image already holds everything. Its harness's fragment wrote these (`src/api/files.ts`):

| Path | Written by | Holds |
| --- | --- | --- |
| `/thunderjar/thunderjar-run.sh` | harness, `writeRunScript(command)` | `#!/bin/sh` plus the one command that runs the agent. Mode 755. |
| `/thunderjar/model.txt` | harness, `writeModel` | the model ID |
| `/thunderjar/prompt.txt` | initial prompt, `writePrompt` | the prompt |

Each is a `COPY <<'EOF'` heredoc, so the Dockerfile shows its content exactly. The harness also installs the agent and switches to a non-root user.

For Claude Code (`src/helpers/harness/claudeCode/claudeCode.ts`) the fragment does this:
1. `npm install -g @anthropic-ai/claude-code@<version>`
2. `chown` of `/workspace` and `/thunderjar` to `node`
3. the three files
4. `USER node`

The command is `claude -p "$(cat prompt.txt)" --model "$(cat model.txt)" [--effort …] --output-format json --dangerously-skip-permissions > /thunderjar/result.json`. The prompt and model come from files, so quotes and newlines survive. The result file is the contract with Thunderjar: whatever the agent's output is, the run script must leave it at `RESULT_PATH`, `/thunderjar/result.json`.

**The wrapper.** Thunderjar doesn't run `thunderjar-run.sh` directly. `docker run` replaces the image's entrypoint with `sh -c <script>`, where the script is `timedRun()` (`src/execution/runScript.ts`):
1. Write `{"startedAt": <ms>}` to `/thunderjar/run.json`.
2. Delete any old `result.json`.
3. Print the start marker, `thunderjar: run script started`.
4. Run `sh /thunderjar/thunderjar-run.sh 2> /thunderjar/stderr.log`.
5. Write `{"startedAt", "finishedAt", "exitCode"}` to `run.json`. Times come from `date +%s%3N`, with a seconds-only fallback.

The agent runs in the image's last `WORKDIR`, which the initial prompt may set. It runs as the image's user.

**The `docker run` command** (`runContainer`, `docker.ts`):

```
docker run --name <container> --pull <runtime.pull> \
  -e <harness env name>... <base image runOptions>... \
  -e <testCaseEnv NAME=value>... -e <secretEnv name>... \
  --entrypoint sh <prerunImage> -c <timedRun script>
```

- Env that is secret is passed by name, `-e NAME`, so Docker copies the value from Thunderjar's own environment. The value is never on a command line or in a log.
- A test case's `env` is passed with its value, since it isn't secret. It comes after `runOptions` so it wins.
- The container name is `<prefix>-run-<executionId>-<permutation>-<iteration>`. Its prefix is what a force quit uses to remove everything in an execution.
- Stdout is discarded, except that it is watched for the start marker. Stderr is kept for error messages.

**Start and timeout.** The timeout does not run from `docker run`, because a remote runtime can be slow to create a container. It starts when the start marker appears on stdout.
- If the marker hasn't appeared in 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), or `docker run` exits before it appears, the result is `notStarted`. The container is removed. The run record has `failedToStart` set and no postrun image, and the run is `crashed`.
- After the marker, a timer for the initial prompt's `timeoutSeconds` runs. If it fires, `docker kill` is tried 3 times, 2 s apart. If that never works, the `docker run` process is killed. The result is `timedOut`, with `killedAt`. The container is kept, stopped, like one that finished.
- If the run exits non-zero before that and the marker was seen, `docker run` itself failed, and `DockerContainerError` is thrown. Note the agent's own exit code is not `docker run`'s: the wrapper script ends after writing `run.json`, so the agent failing still gives a clean exit and is found in `run.json`.

### 3.2 What is collected

When `docker run` returns, the container is stopped but still exists. Three files are read out with `docker cp` into a temp folder (`readContainerFile`). A missing file is `undefined`, not an error.

| File | Becomes |
| --- | --- |
| `/thunderjar/run.json` | `execution`: `startedAt`, `finishedAt`, `exitCode`, `timedOut`, `timeoutSeconds`. `parseExecution` checks that the times are plausible epoch milliseconds. Missing or invalid is a thrown error. For a timeout, the finish time is the kill time and `exitCode` is `null`. A finish before the start, from a stepped clock, is clamped to the start. |
| `/thunderjar/result.json` | `harnessResult`, the agent's raw output text, or `null` if it left none. |
| `/thunderjar/stderr.log` | `harnessStderr`, trimmed to its last 16 KiB (`storedStderr`). |

The outcome is then `timedOut` if it timed out, `crashed` if the exit code is non-zero, else `completed`.

Three more fields are **derived** from `harnessResult` by the harness's functions. None of them touches the container. Each is wrapped, so a throwing collector gives an `unavailable` value with a reason rather than failing the run.
- `reply`: `collectReply(harnessResult)`. For Claude Code this is the `result` field of its JSON. It is `unavailable` if there is no result file or no `collectReply`.
- `tokenCosts`: `collectTokenCosts(harnessResult, { version, modelId })`. For Claude Code it reads `modelUsage`, per model: input, output and cache tokens, and cost. It is `collected`, or `unavailable` with reason `absent`, `unparseable` or `notReported`.
- Tool calls and skills invoked are not read here. The harness's `collectToolCalls` and `collectSkillsInvoked` are passed into measuring later. For Claude Code they read session transcripts from `~/.claude/projects/` in the container.

### 3.3 How the postrun image is made

The container is still stopped when `docker commit` runs (`commitContainer`):
1. `docker image inspect` on the **prerun** image gives its entrypoint, cmd and env.
2. `docker container inspect` on the container gives its env variable **names only**.
3. Run `docker commit --change … <container> <postrunImage>`. The changes are:
   - `ENTRYPOINT` and `CMD` copied from the prerun image. Without this, the commit would carry the `sh -c <timedRun>` entrypoint, and starting the postrun image would run the agent again. An image with no entrypoint gets `[""]`.
   - **Env scrubbing** (`scrubbedEnvChanges`). Every variable in the container that the prerun image doesn't have, such as an API key passed with `-e`, is set to `""`. Docker can't delete a variable at commit time, only set it. The variables the image does have get their image values back. The rule is by name against the image, not a list, so it covers `requiredEnv`, `secretEnv` and anything a base image's `runOptions` sets.
   - Then the test case's `env` is set to its values, so the image keeps them. These are not secret.

Everything else in the container's filesystem is kept. That includes the workspace as the agent left it, and `/thunderjar/run.json`, `result.json`, `stderr.log`, and any agent session files. Measurements later read all of this.

The image is named `<prefix>-postrun:<executionId>-<permutation>-<iteration>`. In the image store it is also tagged `postrun-e<id>-h<8 hex>-i<nn>` in the push repository. The record stores the stored name if there is one.

**Secret search.** Env scrubbing covers the image config, not its files. An agent can write a key into a log, a `.env` file or shell history. So if the agent was given variables by name, and each is a safe value (name matches `^[A-Za-z_]\w*$`, value 12 characters or more with no newline), `searchForSecrets` runs a short-lived container from the **postrun** image. That container gets those variables with `-e NAME`. It runs `find` and `grep -lF` over the filesystem, skipping `/proc`, `/sys` and `/dev`. It writes only `NAME<tab>path` lines, which are read back with `docker cp`. Values never leave Docker. The record keeps the names and up to 20 paths of each, plus the count (`secretsFound`), or `secretSearchFailed` with a reason if the search couldn't run. This is logged, but doesn't fail the run, and runs before the image is pushed.

### 3.4 After the commit

1. `record = containerRunRecord(...)` gives a first `ContainerRunRecord`, with `result: {}`. It is saved with `recordContainerRun`, and that triggers a summary save.
2. If there is an image store, the postrun image goes onto the upload queue. At the same time, if the outcome is `completed` and the task has measurements, they run. Measuring is covered in a later section.
3. In `finally`, `docker rm --force <container>` removes the container. This happens on every path, with errors ignored. The image is the only thing kept.

Timing: `agent`, `collect`, `commit` and `secretSearch` are each timed (`timed()`), and show up in the displayer with `--timings`.

### 3.5 Failure and Ctrl+C paths

| Situation | What is recorded | Postrun image? |
| --- | --- | --- |
| Agent exits 0 | `completed`, measured | yes |
| Agent exits non-zero | `crashed`, not measured | yes, committed |
| Agent times out | `timedOut`, not measured | yes, committed. `exitCode` is `null`. |
| Container never starts | `crashed`, `failedToStart` | no |
| Docker or `docker cp` or `docker commit` throws | `crashed` with the message | only if the commit had finished |
| Ctrl+C before the agent finishes | `abandoned`, `abandoned: "running"`. The container is removed. | no |
| Ctrl+C before the run starts | `abandoned`, `"beforeStart"` | no |

A `crashed` run that did commit still has its postrun image and is still uploaded, so you can inspect what the agent left.

### 3.6 Caveats

- **`turns` is vestigial in this path.** `parseExecution` accepts an optional `turns` array in `run.json`, and `remeasure` reads it for multi-turn replies. The wrapper in `runScript.ts` never writes it, so for `run` there is a single turn.
- **Not run.** I read the code. I did not run a container, so the `docker run` argument order and the timeout behaviour come from reading `docker.ts`, not from observation.

## 4. Measurements

> **Source:** `src/config/measurements.ts`, `src/api/declarations.ts`, `src/instruments/instruments.ts`, `src/instruments/instrument.ts`, `src/execution/measure.ts`, `src/execution/measurementContext.ts`, `src/docker/shellSession.ts`, `src/execution/aggregate.ts`, `src/execution/scoreOf.ts`, `src/execution/executionSummary.ts`, `src/execution/remeasure.ts`, `src/measureTesting/measure.ts`

A measurement is a check that scores a container run after the agent has finished. It never touches the agent's own container. The pipeline has four stages:
1. **Declare**: a file per measurement, loaded and hashed at level 1.
2. **Measure**: an *instrument* is run against a throwaway container from the postrun image, once per run.
3. **Store**: the raw value is saved on the container run record.
4. **Score and combine**: when results are read, each metric turns each run's value into a score, and a statistic combines the scores across a permutation's iterations.

Only the first three happen during `run`. Scoring and combining happen later, whenever results are read.

### 4.1 How they are declared

A task is a folder, `.thunderjar/parameters/tasks/<task>/`, with `description.md`, `initial-prompts/` and `measurements/`. Each measurement is one `.ts` file in `measurements/`. Its **name is the file name**, so `commits.ts` is the measurement `commits`. A file whose name has a further dot, like `isPrime.test.ts`, is a helper or a test that comes with a measurement, not a measurement itself. Because the measurements belong to the task, every permutation of a test case is scored by the same set.

```ts
export default declareMeasurement({
  instrument: "commits",
  config: {},
  metrics: { commitCount: { score: (v) => v.length, stat: "mean" } },
});
```

A declaration has three parts:
- **`instrument`**: one of the 11 built-in instruments (`src/instruments/instruments.ts`): `fileCreated`, `grep`, `jsAst`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits` and `filesChanged`. There are no user-written instruments. Custom logic goes through `shell`, which runs any command, or through a `score` function.
- **`config`**: the instrument's own settings, for example `{ glob, pattern }` for `grep` or `{ command }` for `shell`.
- **`metrics`**: at least one, by name. Each is `{ score?, stat, better? }`.
  - `score(value)` reads the instrument's value and returns a number, a boolean, or `undefined`. `undefined` means "doesn't apply to this run".
  - `stat` is a statistic across iterations. For boolean scores it is `rate` or `count`. For numbers it is `mean`, `median`, `min`, `max` or `sum`.
  - `better` is `"higher"` or `"lower"`, or left out if neither is better.

One measurement can give several metrics, all read from the same stored value.

Some instruments have a **default score**: `shell` scores `exitCode === 0`, `bunTestFile` scores `passed / total`, and the rest of the value-is-the-score instruments (`fileCreated`, `grep`, `replyMatches`) use the value itself. The others (`commits`, `filesChanged`, `jsAst`, `skillInvoked`, `toolCalled`, `fileRead`) return a structure, so a metric needs its own `score`.

**Checks at load time.** `checkMeasurements` (`src/config/measurements.ts`) runs while the test case is resolved, so mistakes fail before anything is built. It checks:
- that the instrument exists, and that its `checkConfig` accepts the config, for example a valid regex;
- that any bundled file exists, for example `bunTestFile`'s `test`, resolved relative to the measurement file;
- that every metric has a valid identifier name, a known `stat`, and a valid `better`;
- that a metric without a `score` has an instrument default, and that the `stat` fits that default's kind. For example `rate` can't combine a numeric `passed / total`.

The old `aggregate` field is rejected with a message pointing to `metrics`.

**The content hash.** Each measurement gets a `contentHash`: SHA-256 of the instrument name, the instrument's `version`, the config, and the hashes of its bundled files. It does **not** cover the measurement's name, or its metrics. That is deliberate: the stored value depends only on what was measured, so you can change a metric's `score` or `stat` and re-read old runs without re-measuring. The instrument's `version` is the version of the shape of its value. Bumping it marks old stored values stale.

### 4.2 Where they actually execute

The split is the main thing to know: **the instrument's code runs on the host, in Thunderjar's own process. Only the commands it asks for run in a container.**

Each instrument's `evaluate(config, ctx)` is plain TypeScript on the host. It uses a `MeasurementContext` (`src/api/declarations.ts`):

| `ctx` member | What it does |
| --- | --- |
| `exec(command)` | runs `sh -c` in the container, in `workdir`, and returns `{ stdout, stderr, exitCode }` |
| `readFile(path)` | `cat` in the container |
| `writeFile(path, contents)` | writes in the container, never reaching the postrun image |
| `glob(pattern)` | runs `find` in the container, then matches the pattern on the host. Results are relative to `workdir` and sorted. |
| `workdir` | the postrun image's working directory, so wherever the agent worked |
| `harnessResult`, `reply`, `replies` | the recorded result text and replies, held on the host |
| `skillsInvoked()`, `toolCalls()` | the harness's collectors, run against `exec` and `readFile` |

So `shell` calls `ctx.exec(command)` and records the exit code and stdout. `grep`, `fileCreated`, `commits` and `filesChanged` use `glob`, `exec` (git commands) and `readFile`. `bunTestFile` writes the test file into `.thunderjar-measure/` inside the container with `writeFile`, runs `bun test` with `exec` and `THUNDERJAR_SUBJECT` set, and reads a JUnit XML report back. The test file is read from the host, and it counts passes, skips and failures from the report.

**Two kinds of context** (`src/execution/measurementContext.ts`):
- **Container context** (`openMeasurementContext`): a fresh container from the **postrun** image, named `<container>-measure-<n>`. It is a *shell session*: a single `docker run --interactive` running a small `sh` loop (`SESSION_SCRIPT` in `src/docker/shellSession.ts`), which reads length-framed commands from stdin and writes length-framed results to stdout. So each `exec` costs one round trip on the one connection, not a `docker exec`. That matters for a remote runtime, where the comment in the code puts a `docker exec` at about 1.8 s on Fly. The container gets the harness's and test case's secret variables by name, which is safe because it is never committed. It is removed when its measurements are done.
- **Recorded context** (`recordedContext`): no container. `exec`, `readFile`, `glob` and the rest throw. It is used for instruments marked `usesContainer: false`, which only read the record: `replyMatches`. The other instruments need the container.

`measureContainerRun` (`src/execution/measure.ts`) schedules them:
- All measurements that need a container share **one** container and run **one after another** in it, so a measurement that writes files can in principle affect the next one's view of the filesystem.
- Record-only measurements each get their own recorded context and run in parallel with the container ones.
- An instrument that throws is caught and stored as `erroredWhileMeasuring` with its message, and the others carry on. Only a failure of the context itself (for example the container not starting) rejects the whole call, and then the run's `result` stays `{}` and the run gets an error such as "Measuring it failed: …".

An instrument returns one of three outcomes: `measured` with `data`, `skipped` with a reason (nothing to measure, for example no file matched, or the workspace isn't a git repo), or `erroredWhileMeasuring`.

**When it happens during `run`:** at the end of `runContainer` (section 3), after the commit, and in parallel with the postrun image upload. It happens only if the agent's outcome is `completed` and the task has at least one measurement. `crashed` and `timedOut` runs are never measured. It is skipped or cancelled on Ctrl+C. Because it reads the **postrun image**, the measuring container sees exactly the files the agent left. `commits` and `filesChanged` rely on the `refs/thunderjar/start` tag that the prerun Dockerfile set (section 1, step 3).

**Remeasuring** (`thunderjar remeasure`, `src/execution/remeasure.ts`) is the same call, `measureContainerRun`, made later. It uses the stored `harnessResult` and replies and a new container from the stored postrun image. So adding a measurement or fixing one doesn't require running the agents again. It is refused for a run that never started, was abandoned, or whose postrun image was purged. The old results are kept in `earlierResults`.

### 4.3 What is stored

`measureContainerRun` returns a record keyed by measurement name. Each entry is:

```
{ instrument, contentHash, measuredAt, outcome }
```

where `outcome` is `{ outcome: "measured", data }`, a `skipped` with a reason, or an `erroredWhileMeasuring` with the message. This is saved as `result` on the `ContainerRunRecord`, in a second `recordContainerRun` call (section 1, step 6). What is stored is the **raw instrument value** (for example, the full list of commits, or `{ passed, total }`), not the score. Neither the metrics nor the stat are stored with it.

### 4.4 How results turn into the numbers you see

This happens on read, in `src/execution/aggregate.ts`, with `scoreOf` in `src/execution/scoreOf.ts`. The same code serves `show`, `view`, and the summary saved during `run`.

For one permutation, it takes its container runs and the task's measurements **as declared today**. Then, for each measurement:

1. **Pick the usable values.** A run is left out of the measurement, and counted with a reason, if:
   - `notMeasured`: no entry was stored for it;
   - `skipped` or `erroredWhileMeasuring`: the stored outcome says so;
   - `stale`: the stored `contentHash` differs from the current one. It was measured before the measurement or its instrument changed. The cure is `remeasure`.

   Only `measured` entries whose hash matches continue.
2. **Score** each remaining value with each metric (`scoreOf`). The score is the metric's `score(value)`, or else the instrument's default. The result is one of:
   - a score, which must be a finite number, or a boolean for a boolean statistic;
   - `notApplicable`, if `score` returned `undefined`;
   - `failed`, with a reason, if `score` threw, returned a non-finite number, or returned the wrong type for the `stat`.
3. **Combine** the scores with the metric's `stat`. Booleans count as 1 and 0. `rate` is the mean, `count` is the sum, and `mean`, `median`, `min`, `max` and `sum` are as named. The median of an even count is the mean of the middle two.

Nothing is zero-filled. A run with no value, or no applicable score, is **left out**, not counted as 0 or as a failure. So a `rate` is over the runs where the metric applied. If there are no scores at all, the metric's value is `undefined`.

Each metric's result is:

```
{ kind, stat, better?, value, applicable, notApplicable, failed: [{ iteration, reason }] }
```

and each measurement also has `measured`, the number of runs with a usable value. A `leftOut` list says which iteration was left out of which measurement or metric and why.

**What you see.** `executionSummary.ts` builds a `PermutationSummary` per permutation, with the metric values and `leftOut`. It also has spread (mean, min, max) for agent duration, tokens and cost, and how the agents ended, but those come from the run record, not from measurements. `thunderjar show` prints it as a table or JSON, and `view` renders it. During `run`, `renderRun` and `showMeasures` draw each run's measures live, and `saveSummary` writes the summary to the store after each recorded run so that a page reading the store, for example on Supabase, can show progress without project code to score the values.

`better` plays no part in the calculation. It is metadata for display and for comparing permutations.

### 4.5 Testing a measurement

The package exports `thunderjar/testing` (`src/measureTesting/`) with a `measure()` helper. It runs a measurement against a fake context over a folder and applies the real `scoreOf`, so a measurement's logic and metrics can be unit-tested without Docker. The repo's tasks keep tests next to the measurements (`measurements/tests/`), run with `bun run test:measurements`.

### 4.6 Caveats

- **Raw values, not scores, are stored.** That makes a change to a `score` or `stat` take effect immediately on all stored runs. But a change to anything in the content hash makes stored runs `stale` and they drop out of the numbers until remeasured. The summary says how many were left out, so a rate over fewer runs shouldn't be mistaken for a rate over all of them.
- **One shared container.** Container measurements share one filesystem and run in order. I did not check whether an instrument in the repo writes anywhere that could affect another, except that `bunTestFile` writes to `.thunderjar-measure/` and `filesChanged` could in principle see that folder. I did not verify how it is excluded, if it is.
- **Not run.** I read the code and did not run a measurement. I did not read `show.ts` or `view` in detail, so the exact table layout is not described. I read the `renderRun` and `showMeasures` file names but not their contents.

## 5. Configuration

> **Source:** `src/api/declarations.ts`, `src/config/projectConfig.ts`, `src/config/requiredEnv.ts`, `src/config/testCaseEnv.ts`, `src/cli/dataDir.ts`, `src/store/runDataStore.ts`, `src/services/RunDataStore/RunDataStore.ts`, `src/services/RunDataStore/migrations.ts`, `src/cli/index.ts`, `src/cli/program.ts`, `src/cli/commands/init/scaffold.ts`, `.thunderjar/thunderjar.config.ts`

Configuration comes from three places: `.thunderjar/thunderjar.config.ts` (the project), command-line flags, and environment variables. A fourth, the test case and its parameters, says *what* to run and is covered in section 2.

### 5.1 `thunderjar.config.ts`

The file is `.thunderjar/thunderjar.config.ts`, with a default export from `declareConfig({...})` (`src/api/declarations.ts`). `loadProjectConfig` (`src/config/projectConfig.ts`) loads and validates it at level 1, so every mistake fails before anything is built. It is TypeScript, so it can read `Bun.env` and branch. This repo's own config does: `THUNDERJAR_REMOTE=1` switches between a local setup and a Fly.io one.

| Field | Required | What it is |
| --- | --- | --- |
| `imageStore` | yes | `null`, or `{ repository, deleteCommand? }`. |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. |
| `runtime` | no | `{ command, concurrency?, beforeExecution?, afterExecution? }`. Where containers run. |
| `build` | no | `{ secrets?, ssh?, concurrency? }`. Options for prerun image builds. |

**`imageStore`**
- `null`: images stay in the local Docker daemon, and nothing is pushed or logged into.
- `{ repository: "ghcr.io/acme/images" }`: a repository name without a tag. Prerun images are pushed as `<repository>:prerun-h<hash>` and postrun images as `:postrun-e…` (section 2.5). The first path component is taken as a registry host if it contains `.` or `:` or is `localhost`, otherwise the host is `docker.io`.
- At the start of `run`, `preflight` checks that `docker login` exists for that host. It reads the credentials from `$DOCKER_CONFIG/config.json`, or `~/.docker/config.json`.
- `deleteCommand` is a command that `purge image` runs once per image, with the image reference as its last argument. It is for registries that refuse the standard delete.

**`runDataStore`**: see 5.2.

**`runtime`**
- `command` is a prefix put in front of every `docker` subcommand, for example `["docker", "--context", "cloud"]`, `["docker", "-H", "ssh://me@host"]` or `["podman", "--remote"]`. It makes the runtime *remote*: `run` is then given `pull: "missing"`, so containers pull images the runtime lacks. The local daemon never pulls, since its images were built there.
- A runtime **requires** an `imageStore`: the runtime pulls prerun images from it and pushes postrun images to it. Config loading rejects a runtime with `imageStore: null`.
- `concurrency`: how many containers run at once. Default 1.
- `beforeExecution` and `afterExecution`: commands, run once per execution. `beforeExecution` runs before anything is built, and if it exits non-zero nothing runs. `afterExecution` runs however the execution ended (and on a force quit), and not if `beforeExecution` failed. They get `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` as variables. `--dry-run` doesn't run them. The older names `beforeRun` and `afterRun` still work, with a deprecation warning.
- This runtime is also used for registry operations such as pull and push, and for the disk usage log. Registry logins and the `doctor` probe use the **host** Docker. So there are two Docker services (section 1, step 0).

**`build`**
- `secrets`: a list of `{ id, env }`. Each is passed as `docker build --secret id=<id>,env=<env>`, so a Dockerfile fragment can mount it for one `RUN` (for example to clone a private repo). It is never in a layer, the run data, or any hash. `preflight` fails if the variable is unset.
- `ssh: true`: passes the host's SSH agent, as `docker build --ssh default`.
- `concurrency`: how many prerun images build at once. Default 1.

**What the loader checks:** the repository name is a valid Docker name, `runtime.command` is a non-empty list of non-empty strings, concurrency values are whole numbers of at least 1, secret IDs and env names are valid, a Postgres `schema` is a plain lowercase name, and the old `runner` field gives an error because runner mode was removed.

**Things that are *not* in this file:** the test cases, the parameters, and per-harness secrets. A harness declares its own `requiredEnv`, and a test case its own `env` and `secretEnv`.

### 5.2 Where run data is stored

All run data goes through the `RunDataStore` service (`src/services/RunDataStore/`, with the implementations in `src/store/runDataStore.ts`). It holds three kinds of thing:
- an **execution record** per execution;
- a **container run record** per run, including the stored measures (sections 3 and 4);
- a **summary** per execution, saved as runs land.

Records are stored as JSON columns, so a record can gain fields without a migration.

**SQLite** (`sqliteStore({ path })`)
- A local file. `init` writes `./.thunderjar/.data/runs.sqlite`, and `.thunderjar/.gitignore` ignores `.data/`.
- A relative `path` is relative to the **project folder**, the one holding `.thunderjar/`, not to `.thunderjar/` itself and not to the current directory.
- It is opened with `bun:sqlite`.

**Postgres** (`postgresStore({ urlEnv, schema?, adminUrlEnv? })`)
- One database shared by every machine and CI, so everyone sees the same runs.
- The config holds the **name** of the variable with the connection URL (`urlEnv`), never the URL.
- Tables live in `schema` (default `thunderjar`).
- **Tables are created and updated only by `thunderjar db migrate`**, using the URL in `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). A normal run uses a URL with just select, insert and update rights. At the start of a run, `runStore.check()` verifies that the database has every migration this version of thunderjar knows. If not, it tells you to run `db migrate`.
- If the URL variable isn't set, the run stops with an error naming it, and suggests `--data-dir`.

**Choosing the store, in order:**
1. `--data-dir <dir>` selects a SQLite file `<dir>/runs.sqlite`, overriding the config. It is read from the raw argv in `src/cli/index.ts`, before Commander runs, because the store is built there.
2. Otherwise, `runDataStore` in the config.

The store is opened **lazily**, on first use. `run` shows where it is recording (`recordedIn`) in the display. `preflight` opens it early so a bad store fails in seconds.

**Other state that lives in files:**
- **Logs:** `.thunderjar/logs/<timestamp>-<command>.log`, or wherever `--log-file` says. There is no log outside a project unless `--log-file` is given. The level is `info` by default.
- **Images:** the local Docker daemon, or the runtime's, and the image store if there is one. Postrun images are kept until `purge` removes them.
- **Capture data** (the `capture` command, for recording coding-agent sessions) is separate: git refs, or branches. It is not read by `run`.

### 5.3 Environment variables

Thunderjar reads the environment in `src/cli/index.ts`, through the `Env` service: its own settings (concurrency, the upload limits, the warm-up delay, the Docker binary and tracing) become `RunSettings` and the services built there. The log options are read in `src/cli/program.ts`, and a few modules in `src/docker/` and `src/execution/` read `Bun.env` directly. A harness's `requiredEnv`, a test case's `secretEnv` and a build secret's `env` only *name* variables, whose values come from your shell. Your `thunderjar.config.ts` can read `Bun.env` too, as this repo's does.

## 6. Remote runtimes

> **Source:** `src/services/Docker/Docker.ts`, `src/docker/docker.ts`, `src/docker/shellSession.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/hooks/hooks.ts`, `src/execution/runtimeHooks.ts`, `src/execution/runtimeProbe.ts`, `src/cli/commands/doctor/doctor.ts`, `src/cli/commands/checkout/checkout.ts`, `src/cli/commands/remeasure/remeasure.ts`, `.thunderjar/thunderjar.config.ts`, `.thunderjar/fly-client/docker.ts`, `.thunderjar/fly-client/connection.ts`, `.thunderjar/fly-client/watch.ts`, `.thunderjar/fly-client/machine/entrypoint.sh`

A **runtime** is where Docker commands execute. By default it is the Docker daemon on your machine. With `runtime` in `thunderjar.config.ts` (section 5.1) it is another daemon, reached by a command that takes the `docker` CLI's arguments. The run pipeline in section 1 keeps its shape: the same levels, scheduler and run steps. What changes is **which daemon each Docker call goes to**, and so how images move. Everything below is what the code does today; I checked each point against `src/` and `.thunderjar/fly-client/`.

### 6.1 A command prefix

Thunderjar runs the `docker` CLI as a child process. `runtime.command` is put in front of every subcommand: with `["docker", "-H", "ssh://me@host"]`, a build runs as `docker -H ssh://me@host build …`. Any program that accepts docker's arguments works, including a wrapper that does work first (the Fly client, 6.7). Thunderjar itself, the `docker` CLI processes it starts, and your project files stay on your machine. The daemon, its images and the containers are where the command points.

### 6.2 Two Docker services

`src/cli/index.ts` builds two `DockerService`s (`src/services/Docker/Docker.ts`) from the same code with different commands:

| Service | Command | What `run` uses it for |
| --- | --- | --- |
| `hostDocker` | `THUNDERJAR_DOCKER`, or `docker` | `checkLogin`, the registry login check in `preflight`, and `inRegistry`, which runs `docker manifest inspect` to see whether a prerun image is in the registry. |
| `runtimeDocker` | `runtime.command`, built with `remote: true` | everything else: `build`, `imagesIn`, `pull`, `push`, `run`, `commit`, `readFile` (`docker cp`), `openShellSession`, `removeContainer`, `removeContainersNamed`, `diskUsage`. |

With no runtime, or outside a project, `runtimeDocker` **is** `hostDocker`, the same object. `runManifest` tests that (`deps.hostDocker === runtimeDocker`) to log the runtime's disk use only when the runtime is somewhere else. `remote: true` makes `docker run` use `--pull missing`; the local daemon uses `--pull never`.

Not every command goes through these two services. `doctor`, `purge`, `remeasure` and `checkout` still call the functions in `src/docker/docker.ts` directly, and pick their runtime themselves (6.6).

### 6.3 How images move

A remote daemon can't see your local images, and your machine can't see the remote's. The **image store**, a registry repository, is how they meet. That is why config loading rejects a `runtime` while `imageStore` is `null`: the runtime pulls the images it runs from the store.

```mermaid
flowchart LR
  subgraph local["your machine"]
    T["thunderjar + docker CLI"]
    P["project files"]
  end
  subgraph remote["runtime daemon"]
    B["build prerun image"]
    C["containers (agent runs)"]
    M["measurement containers"]
  end
  R[("registry: image store")]
  P -- "build context" --> B
  T -- "docker commands" --> remote
  B -- "push prerun" --> R
  R -- "pull prerun" --> remote
  C -- "commit, push postrun" --> R
```

**Prerun images** (`ensureImages`, `src/runNext/ensureImages/ensureImages.ts`). It asks the runtime once for each repository what it already has: `runtimeDocker.imagesIn(<prefix>-prerun)` (built there) and, with an image store, `imagesIn(<repository>)` (pulled there). Then for each distinct image, using the stored reference `<repository>:prerun-h<hash>`:
1. If the runtime already has the stored reference: ready.
2. Else if `hostDocker.inRegistry(reference)` says it is in the registry: `runtimeDocker.pull(reference)`. The runtime pulls it itself.
3. Else build it: `buildPrerunImage` assembles the build context in a temporary folder on your machine and runs `docker … build` against the runtime, unless the runtime already has the locally built tag. Then `runtimeDocker.push(prerunImage, reference)` tags it as the stored reference, in the runtime, and pushes it from there. That tag is the name its containers start from.

With no image store the reference doesn't exist, so it only builds. The first execution of a test case builds each image once. A later execution, or another machine using the same registry, finds it by hash and pulls it (section 2.4). Images are handled in parallel up to `build.concurrency`. If one fails, no further images start, the rest finish, and `ensureImages` throws. The execution then fails before any container runs.

**Containers.** `runtimeDocker.run` starts the agent with `docker run --name … -e NAME …` from the stored reference. Secret variables are passed by name, so Docker takes the value from Thunderjar's environment and it never appears on a command line (section 3.1).

**Postrun images.** `docker commit` runs on the runtime, and the image exists only there until the upload queue pushes it: `runtimeDocker.push(postrunImage, storedPostrunImage)`. The run is recorded under the **stored** name, `run.storedPostrunImage ?? run.postrunImage`, because the local name "may exist only on a runtime that's gone" (a comment in `runPermutation.ts`). The queue pushes with its own concurrency, and `THUNDERJAR_UPLOAD_BACKLOG_CAP` makes new runs wait while too many images are still waiting (section 1, step 5).

**Measuring** also starts its container on the runtime, from the postrun image, as one `docker run --interactive` shell session. The instrument code runs on your machine (section 4.2).

### 6.4 Where each piece of work happens

| Step | Where |
| --- | --- |
| Load config, resolve the test case, hash, plan | your machine |
| Registry login check; `docker manifest inspect` | your machine, through `hostDocker` |
| Build context assembled | your machine; `docker build` sends it to the runtime |
| Prerun image build and push | runtime |
| Prerun image pull | runtime |
| Agent container, `docker cp` of its files, commit, secret search | runtime. The three files read back are copied into a temporary folder on your machine. |
| Postrun image push | runtime, to the registry |
| Measurement containers | runtime |
| Instrument logic and scoring | your machine |
| Run data store | wherever the config puts it (section 5.2), independent of the runtime |

### 6.5 Lifecycle hooks

`runtime.beforeExecution` and `afterExecution` (section 5.1) are commands run once per execution, given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`. A hook can use them to start a machine and size it. `runTestCase` runs `beforeExecution` after planning and before `ensureImages`. (The registry login check and the run data store check in `preflight` come earlier.) If it exits non-zero the execution fails, nothing is built or run, and `afterExecution` does not run. `afterExecution` runs in a `finally`, however the execution ended. `--dry-run` runs neither. After Ctrl+C, `runCommand` runs `afterExecution` itself, and `runHook` makes sure it runs once. This repo's own config sets no hooks.

### 6.6 Other commands and the runtime

- **`doctor`** checks the runtime. It builds a tiny probe image and pushes it from your machine, using the local Docker functions, then pulls it **through the runtime**. It reports whether the runtime can reach the registry. The runtime's own registry login is set up on the runtime, not by Thunderjar.
- **`checkout`** uses the configured runtime, so a postrun image on a remote host can be checked out.
- **`remeasure`** does **not** use the configured runtime. It uses the local Docker with `--pull missing`, so a remote run's postrun image has to be pulled from the registry first, and was only pushed if there is an image store and its push succeeded.
- **`purge`** and the registry checks use the local Docker.

### 6.7 Failure modes

| Problem | What happens |
| --- | --- |
| Runtime unreachable | `runtimeDocker.imagesIn` throws `DockerUnavailableError` in `ensureImages`, so the execution fails before any container runs. |
| No registry login on your machine | `preflight` fails with `ImageStoreLoginError` before anything is built. |
| A prerun image can't be built, pulled or pushed | `ensureImages` fails the execution, as in 6.3. `thunderjar doctor` tests the runtime's pull access beforehand. |
| Container slow to start (an image pulling, a cold machine) | The agent's timeout starts only when the script prints its start marker. If the marker doesn't appear within `THUNDERJAR_START_TIMEOUT_SECONDS` (600 s), the run is `notStarted` (section 3.1). |
| Timeout, and `docker kill` fails | `docker kill` is tried 3 times, 2 s apart. Then the local `docker run` client is killed instead, and the container may remain on the runtime. |
| A container started after its run gave up | At the end of the execution, `runManifest` removes all containers with the execution's name prefix. |
| Ctrl+C | `runCommand` removes the execution's containers on the runtime by name prefix, then runs `afterExecution` (section 7). |
| Runtime disk | `runManifest` logs `docker system df` before and after, only for a runtime that isn't the local machine. It doesn't clean up. |
| `docker cp` of the result files fails | `collect` throws, and the run is `crashed` with Docker's message. |

A comment in `src/docker/shellSession.ts` puts a `docker exec` on Fly at about 1.8 s from Europe or the US. That is why measuring sends all of a container's commands over one session.

### 6.8 Example: this repo's Fly runtime

Thunderjar knows nothing about Fly. This repo's config (`.thunderjar/thunderjar.config.ts`), with `THUNDERJAR_REMOTE=1`, sets `runtime.command` to `["bun", "./.thunderjar/fly-client/index.ts", "docker"]`, the image store to `THUNDERJAR_IMAGE_REPOSITORY` (default `ghcr.io/dwjohnston/thunderjar-images`), and both `runtime.concurrency` and `build.concurrency` to `max(1, round(FLYIO_INSTANCE_SIZE × CONCURRENCY_RATIO))`. So every Docker command becomes `fly-client docker <args>`, which (in `.thunderjar/fly-client/docker.ts`):
1. **Makes sure the machine is started.** It finds the Fly machine for `FLY_APP`, and runs `up` if there is none or it isn't started.
2. **Opens one shared SSH connection** (`ensureConnection` in `connection.ts`): an SSH certificate from `fly ssh issue` (24 hours), then a connection that later commands reuse. One process sets it up under a lock while the others wait.
3. **Runs the command** as `docker -H ssh://<host> <args>`, passing stdin, stdout, stderr and the exit code through, and forwarding SIGHUP, SIGINT and SIGTERM to it. For `build` it adds `--network host`, because the machine's only DNS server is IPv6 and builds on the bridge network can't resolve names.
4. **Resets an idle timer** when the command ends, however it ends, and starts a detached `watch` process if none is running. `watch` checks the timer and stops the machine once `FLY_SLEEP_MINUTES` have passed since the last command, and destroys the machine and its volumes after `FLY_DESTROY_MINUTES`. It does either only if the machine is idle: no `docker` command in flight from any client, and no running container (`docker ps`).
5. **Shows progress on `/dev/tty`**, since Thunderjar captures the command's output. `FLY_CLIENT_PROGRESS=0` turns that off.

On the machine, `machine/entrypoint.sh` runs the Docker daemon and a watchdog. The watchdog stops the machine after `FLY_SLEEP_MINUTES` with no running container and no SSH session. It is the backstop if the client is gone, and it never destroys the machine. `bun run test:fly` runs the client's tests against fake `fly`, `docker` and `ssh`.

### 6.9 How this section was checked

I read `src/cli/index.ts`, `src/services/Docker/Docker.ts`, `src/docker/docker.ts`, `src/runNext/` (`runCommand`, `runTestCase`, `ensureImages`, `runManifest`, `runPermutation`, `uploadQueue`, `hooks`), `src/execution/runtimeProbe.ts`, `inParallel.ts`, `src/config/projectConfig.ts`, the `doctor`, `remeasure` and `checkout` commands, and the Fly client's `docker.ts`, `connection.ts`, `watch.ts`, `idle.ts`, `timer.ts`, `settings.ts` and `machine/entrypoint.sh`. I did not run anything against a remote daemon. I did not read the Fly client's `up.ts`, `fly.ts` or `lifecycle.ts`, so how `up` creates a machine isn't described.

## 7. Pressing Ctrl+C in the middle of a run

> **Source:** `src/services/Interrupts/Interrupts.ts`, `src/services/Io/Io.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/hooks/hooks.ts`, `src/cli/commands/run/run.ts`, `src/services/Displayer/renderRun/renderRun.ts`

There is **one** interruption mode, a force quit. There is no graceful wind-down: no "finish the runs in flight" and no "press again to force". The code is in `src/services/Interrupts/`, `src/runNext/runCommand/runCommand.ts`, and the reactions in each lower level. `src/runNext/AGENTS.md` has a short table of it, which section 1 repeats.

### 7.1 How the signal is caught

- `thunderjar run` installs SIGINT and SIGTERM handlers only while `runCommand` is running (`interrupts.listen()`, removed in its `finally`). A SIGINT listener replaces Node and Bun's default exit, so no other command installs one: they die on Ctrl+C as normal. **Before `runCommand` starts** (during startup and service building) and after it ends, Ctrl+C also kills the process the default way.
- The handler aborts one `AbortSignal`, `interrupts.forceQuit`, with the signal name as the reason (`"SIGINT"` or `"SIGTERM"`). Aborting an already aborted signal does nothing, so the **first signal's reason is kept** and its exit code decides the result.
- Every level reacts to that one signal itself. There is no central cancel call. They either listen (`addEventListener("abort", …)`) or check `forceQuit.aborted` between steps.

The terminal also sends SIGINT to every process in the foreground group. The `docker` CLI children (build, run, push, cp, and the `ssh` behind a remote runtime) therefore receive it directly and stop on their own, at the same moment as the handler runs. `AGENTS.md` says this is why there is no wind-down: they would stop anyway. (SIGTERM, from `kill`, goes only to the Thunderjar process, so its children are stopped by the cleanup code below, not by the signal.)

### 7.2 The sequence, in order

```mermaid
sequenceDiagram
  participant U as Ctrl+C
  participant C as runCommand
  participant L as lower levels
  participant D as runtime Docker
  U->>C: SIGINT, forceQuit aborts
  C->>C: state: stopping, error "Interrupted (SIGINT)"
  par each level reacts to the signal
    L->>D: running agents: remove container
    L->>D: measuring: remove measurement containers
    L->>L: uploads: cancel pushes, fail the waiting
    L->>L: scheduler: start nothing new
  and runCommand's own cleanup
    C->>D: remove every container of this execution by name prefix
    C->>C: run afterExecution hook, once
  end
  C->>C: return exit code 130 (143 for SIGTERM), without waiting for the rest
  C->>C: finally: stop displayer, flush trace
  C->>U: run.ts: process.exit(130)
```

1. **State.** `run.stopping = true` and `run.error = "Interrupted (SIGINT)"` (or SIGTERM) go into the run state. The display now shows "Force quitting." under the table, until the execution has a finish time.
2. **If nothing has started yet**: that is, there is no manifest (the test case is still being resolved, or preflight is running), or the mode is `--dry-run`: it returns the exit code at once. No Docker command is run.
3. **Otherwise**, `runCommand` writes `Interrupted (SIGINT): stopping execution <id>'s containers.` to stderr, and calls `runtimeDocker.removeContainersNamed("<prefix>-run-<executionId>-")`. This lists the containers whose names start with that prefix, running or stopped, and `docker rm --force`s them. It is the backstop that catches any container the lower levels have not cleaned up. If it fails, `Couldn't remove its containers: …` is printed and the containers may still exist.
4. **`afterExecution`** is run (section 5.1), through `runHook`, which runs each hook once per execution, however many callers ask. The normal place for it, a `finally` in `runTestCase`, will also ask, and is told it has been done. A failure is printed as `The runtime's afterExecution failed: …`.
5. **The exit code is returned**, 130 for SIGINT or 143 for SIGTERM. `runCommand` uses `Promise.race` between the real run and the interrupted promise, so it does **not wait for the rest of the run to finish unwinding**. `finally` stops the displayer (which draws the last frame, or with `--json` prints the state, including `stopping` and `error`), and flushes the Honeycomb trace.
6. `src/cli/commands/run/run.ts` sees an exit code of 128 or more and calls `process.exit(code)`. Any work still in flight is dropped at that point.

### 7.3 What each stage of a run does

| Where the run is | What happens | Recorded |
| --- | --- | --- |
| Test case being resolved, or `--dry-run` | Returns at once. | Nothing. No execution record: that is written only once `runManifest` starts. |
| Prerun image being checked, built or pulled | A build or pull that hasn't started is `skipped`, with no new one starting. One already running is **not** cancelled by Thunderjar's code: it is stopped by the terminal's SIGINT to the docker child, and by `process.exit`. | Nothing about runs. The image statuses in the display only. |
| Run waiting for a slot (queued, or waiting for the warm-up or the upload backlog) | The scheduler's workers stop taking runs, and their sleeps wake early. Each run never started is written as `abandoned`. | A container run record with `execution.abandoned: "beforeStart"`, no exit code, no postrun image. |
| Agent running | `runPermutation` removes its container (`docker rm --force`), which ends the `docker run` call. It then sees `forceQuit.aborted` and writes the run as abandoned. **No commit, no postrun image.** | `abandoned: "running"`, with the start time. Whatever the agent had written to the container's files is gone. |
| Collecting or committing, after the agent stopped | `runPermutation`'s own removal is switched off once the agent has stopped. Only the execution-wide removal by name prefix reaches the container. See 7.5, caveat 1. | |
| Measuring | The measurement containers are removed (`<container>-measure-`), and the measures **are not saved**. | The run keeps its `completed` outcome and its record from the commit, with `result: {}` and the error "Measuring it was cancelled: Thunderjar was force quit". It can be measured later with `thunderjar remeasure`. |
| In the upload queue | Images still waiting fail at once with `cancelled: Thunderjar was force quit`. A push in progress has its local `docker push` client killed, which makes the daemon cancel the push. `enqueue` after the signal also fails at once. | The run stays `committed`, and has the error "Its postrun image wasn't pushed to …". See 7.5, caveat 2. |

Runs that finished before the signal are kept as they were: their records are in the store, and their postrun images exist (and were pushed, if the push had finished).

### 7.4 What state you are left in

- **The execution record** is rewritten with status `failed` at the end of `runManifest`'s `finally`, for any execution that was interrupted: `clean` requires no force quit. The summary is saved at the same time. In the tests this happens, but see 7.5, caveat 3.
- **Containers:** the execution's agent and measurement containers are removed. This is the aim of step 3 above.
- **Images:** prerun images that were built stay, locally or on the runtime, and are reused next time (section 2.4). Postrun images that were committed stay on the runtime, and `purge` can remove them. An image whose build was interrupted does not exist, since Docker tags only a completed build.
- **Run data:** abandoned runs have records so the matrix is complete. They can't be remeasured: `remeasure` refuses a run that `never started` or was `abandoned: no postrun image`.
- **Hooks:** `afterExecution` has run once.
- **Exit code:** 130, or 143 for SIGTERM, which is what CI sees. `--json` still prints the state first.

### 7.5 Caveats and things I did not verify

1. **Signal during collect or commit.** `pastAgent` is set once the agent has stopped, and from then `runPermutation` no longer removes its own container on a signal. The execution-wide removal by name prefix will remove it, which kills the `docker cp` or `docker commit` that is using it. I believe the run then ends in the `catch` as `crashed`, with Docker's error, not `abandoned`. The tests cover Ctrl+C during the agent, measuring and uploads, not this window, so this is an inference.
2. **A cancelled push leaves a name that doesn't exist.** The recorded `postrunImage` of an image-store run is the *stored* reference (section 3.3), set at commit time, before the push. If the push is cancelled, the record points at a reference that was never pushed, and the image is only on the runtime. The run's `error` says so. I did not check whether anything reads that error before trusting the name.
3. **The final records race with `process.exit`.** `runCommand` doesn't wait for the lower levels to unwind, and `run.ts` exits right after it returns. Writing the abandoned records, the `failed` execution record and the summary are in-flight promises when that happens. The cleanup, the container removal and the hook, takes real time, which gives them a window to finish, and the tests (which await `runManifest` itself) show they do. But the CLI does not wait for them, so I can't say they are always written, in particular with a slow Postgres. The result would be an execution still recorded as `running`.
4. **A second Ctrl+C does nothing.** The handler is registered once, and `forceQuit` is already aborted, so another press isn't acted on. The default exit isn't restored until `runCommand`'s `finally` runs. If the cleanup hangs, for example `removeContainersNamed` waiting on an unreachable runtime, or a slow `afterExecution`, I don't see any code that lets another Ctrl+C get out. `SIGKILL` would. This is from reading the code, not from trying it.
5. **Remote runtimes.** The removal is a new `docker` command through the runtime's command, so it works as long as the runtime is reachable. If the connection is what failed, the containers keep running on the remote daemon until their own timeout. With this repo's Fly client, `AGENTS.md` says the machine isn't stopped while containers are running, so leaked containers keep it up until they finish. I did not read that logic.
6. **SIGTERM and children.** A SIGTERM sent to Thunderjar alone doesn't reach the docker children, so an in-flight build or push is stopped only by `process.exit`, not by a signal. I did not check what the docker client does when its parent dies.
7. **Only `run` handles interrupts.** Others (`remeasure`, `checkout`, `purge`) get the default behaviour, and I did not check how they clean up.

## 8. Run design

> **Source:** `src/runNext/types.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/plan/plan.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/timed/timed.ts`, `src/cli/index.ts`, `src/cli/services.ts`, `src/cli/commands/run/run.ts`, `src/services/`, `src/services/ApplicationState/ApplicationState.ts`, `src/services/Displayer/Displayer.ts`, `src/services/Interrupts/Interrupts.ts`, `src/services/Tracer/Tracer.ts`

How `thunderjar run` is put together, from the code in `src/` (`src/runNext/`, `src/services/`, `src/cli/`). Sections 1 to 7 followed one run through it. This section describes the structure: the levels, the services they are given, and the scheduler. I read the `.ts` files, and nothing here comes from design notes.

### 8.1 The levels

`run` is four functions in `src/runNext/`, each calling the next. Each does one job and passes down a narrower thing.

| Level | Function | Takes | Returns | Its job |
| --- | --- | --- | --- | --- |
| 1 | `runCommand(name, options, deps)` | the command line | `{ exitCode, records?, error? }` | Splits the options, loads and checks everything, drives the displayer, listens for Ctrl+C. |
| 2 | `runTestCase(config, deps, mode)` | a `TestCaseConfig` and a mode | `RunRecord[]` or nothing | Plans, runs the runtime hooks, builds images, and stops early for `--dry-run` and `--build-only`. |
| 3 | `runManifest(manifest, config, deps)` | the `Manifest` and the config | `RunRecord[]` | Records the execution, schedules the runs, drains the uploads, records the end. |
| run | `runPermutation(run, context, deps, uploads)` | one `PlannedRun` | one `RunRecord` | The agent, the commit, the record, measuring. |

**Level 1** (`runCommand/runCommand.ts`)
- `splitOptions` sorts the options into three kinds that go different ways. **Overrides** (the test-case list overrides, from `src/cli/overrides.ts`) go into the config. **Mode** (`--dry-run`, `--build-only`, giving `dry-run`, `build-only` or `full`) goes to level 2. **Output** (`--json`) goes only to the displayer. `--concurrency`, `--image-prefix` and `--timings` go into `resolveTestCase`, or the state. Giving both `--dry-run` and `--build-only` is a `ConfigError`.
- It sets the displayer's mode and starts it, opens the root trace span, and calls `interrupts.listen()`.
- `resolveTestCase` finds the project, loads its config and the test case, checks required env, hashes the permutations (section 2) and loads the measurements, and returns a `TestCaseConfig`. `preflight` checks build secrets, the registry login and the run data store, unless the mode is `dry-run`.
- It owns the displayer: `displayer.stop()` is in its `finally`, so the final frame, or the `--json` output, is written however the run ended.
- It races the real run against a force quit (section 7), and turns the outcome into an exit code: 1 if the execution `failed` or the state has an `error`, otherwise 0.

**Level 2** (`runTestCase/runTestCase.ts`)
- `plan(config, { concurrency, executionId })` makes the `Manifest`, and it is put in the state. The execution ID is `deps.random.ulid()`.
- `dry-run` returns here. Otherwise `beforeExecution` runs, then `ensureImages`. `build-only` returns after that. Otherwise `runManifest`. `afterExecution` runs in a `finally`.

**The planner** (`plan/plan.ts`) is a pure function of the config, the concurrency and the execution ID. It doesn't touch Docker, the filesystem or the environment. The `Manifest` it returns is plain data:
- `executionId`, `testCaseName`, `task`, `concurrency`, `buildConcurrency`, `imagePrefix`, `imageStore` (the repository name or `null`), `overrides`;
- `permutations`: each with its number, hash, `imageHash`, parameters (layer, name and hash), model ID, harness version, `prerunImage` and `storedPrerunImage`, env names, `testCaseEnv`, `secretEnv`, `runOptions` and `timeoutSeconds`;
- `runs`: one per permutation per iteration, each with its run ID, permutation hash and number, iteration, container name, `postrunImage` and `storedPostrunImage`.

The manifest says which images the runs need. It does not say which are missing: `ensureImages` works that out by asking the daemon and the registry. So `--dry-run` shows images needed, not images that would be built. The Dockerfiles, the harness functions and the measurements are **not** in the manifest. They stay in the `TestCaseConfig`, which `ensureImages`, `runManifest` and `runPermutation` are also given (the last as a `RunContext` of manifest and config). That keeps the manifest printable as JSON for `--dry-run --json`.

**Level 3** (`runManifest/runManifest.ts`)
- It makes the upload queue and the scheduler, writes the execution record as `running`, and marks every run `queued` in the state.
- It wraps the run data store, so each `recordContainerRun` also triggers a summary save, one at a time and in order.
- `scheduler.run` runs every planned run. Then `uploads.drain()`.
- In `finally` it removes containers that started too late, and records the execution as `complete` or `failed` with a final summary.

**`runPermutation`** (`runPermutation/runPermutation.ts`) is the whole life of one run: start the container, run the agent, collect, commit, secret search, record, then measure while the upload goes (sections 3 and 4). It **never throws**: every failure becomes an outcome (`completed`, `crashed`, `timedOut` or `abandoned`) on a `RunRecord`, with an `error` string if Docker or the store failed under it. The scheduler also catches a throw and records `crashed`, as a second guard.

### 8.2 The services

Everything with an effect is a service in `src/services/`: an interface, a real implementation, and a `Fake*` for tests. **All services are built once, in `src/cli/index.ts`**, put in the `Services` type (`src/cli/services.ts`), and passed down. `src/cli/commands/run/run.ts` maps `Services` onto `Dependencies` (`src/runNext/types.ts`) by renaming and picking, and builds nothing.

| Service | Interface | What it is |
| --- | --- | --- |
| `env` | `Env` | `cwd` and a copy of the environment variables. |
| `clock` | `Clock` | `now`, `setTimeout`, `clearTimeout`, `sleep`. All the run's timers and timestamps. |
| `random` | `Random` | In `run`, only `ulid()`, for the execution ID. |
| `fs` | `Fs` | The filesystem. It is in `Dependencies`, but I found no use of it under `src/runNext/`. |
| `hostDocker`, `runtimeDocker` | `DockerService` | The same interface at two commands (section 6.2). |
| `runStore` | `RunDataStore` | `recordExecution`, `recordContainerRun`, `recordSummary`, `listExecutions`, `containerRunsOf`, `markPostrunsPurged`, `check`. SQLite or Postgres (section 5.2). |
| `runStoreLocation` | function | Where the store is, for the display. Opens it. |
| `state` | `ApplicationStateService<Manifest>` | The in-memory run state: `get()` and `update(fn)`. |
| `displayer` | `Displayer` | Draws the state. |
| `tracer` | `Tracer` | Spans, sent to Honeycomb when a key is set, otherwise a no-op. |
| `interrupts` | `Interrupts` | Ctrl+C as an abort signal. |
| `stdout`, `stderr` | `Output` | From `io`. |
| `settings` | `RunSettings` | Concurrency, upload backlog cap, upload concurrency and warm-up, read from the environment variables in `src/cli/index.ts` (section 5.3). |

**The state and the displayer** are how the lower levels report. They never print. They call `state.update(fn)`, where `fn` returns a new state object. The `RunState` holds:
- the manifest;
- per run: its status (`queued`, `running`, `committing`, `committed`, `uploading`, `uploaded`, `crashed`, `timedOut`, `abandoned`), times, whether it is measuring, its record, and its error;
- per image: `checking`, `pulling`, `building`, `pushing`, `ready`, `failed` or `skipped`;
- `uploadBacklog`, `mode`, `execution`, `recordedIn`, per-phase `timings`, `stopping`, `notes` and `error`.

The displayer reads it with `get()`. In interactive mode on a terminal it redraws every second (`POLL_MS`), moving the cursor up over the last frame, and draws a last frame on `stop()`. Not on a terminal, it draws only that last frame. With `--json` it prints nothing until `stop()`, then writes the whole run state as JSON to stdout (and, at start, a `Logs: <path>` line to stderr). `renderRun` (`src/services/Displayer/renderRun/`) is the frame used by the real CLI, given to the displayer as `render`. `--dry-run` goes through the same path: the manifest is in the state, and the displayer shows it.

**Two Docker services.** `hostDocker` is the local `docker` CLI and is used for the registry checks. `runtimeDocker` runs where the containers are. With no `runtime` in the config they are the same object. See section 6.

**`timed` and the tracer.** `timed(deps, phase, job)` (`src/runNext/timed/timed.ts`) wraps one phase (`build`, `pushPrerun`, `pullPrerun`, `agent`, `collect`, `commit`, `secretSearch`, `pushPostrun`, `measure`): it runs the job as a trace span, and adds its duration to the state's `timings` whether it returns or throws. `--timings` shows them.

**Interrupts** (`src/services/Interrupts/Interrupts.ts`) has a single `forceQuit: AbortSignal` and `listen()`, which registers SIGINT and SIGTERM handlers and returns a function that removes them. Every level reads that one signal itself (section 7). `FakeInterrupts` lets a test press Ctrl+C.

**Fakes make the whole pipeline testable without Docker.** `FakeDockerService`, `FakeClock`, `FakeRunDataStore`, `FakeApplicationState`, `FakeDisplayer`, `FakeInterrupts`, `FakeEnv`, `FakeFs`, `FakeIo` and `FakeRandom` exist, and `src/runNext/` tests build `Dependencies` out of them (`src/runNext/testing/fixtures.ts`).

### 8.3 The scheduler

`createScheduler` (`src/runNext/scheduler/scheduler.ts`) is given a clock, a stop signal (the `forceQuit` signal), an `isBackedUp()` function and settings. `run(manifest, task, abandon?)` returns one `RunRecord` per run, in the manifest's order.

- **One worker per slot.** It starts `min(manifest.concurrency, number of runs)` workers, at least one. They share a counter into `manifest.runs`. A worker takes the next run, awaits its task to the end, then takes another. So a slot is free exactly when its worker finishes awaiting, and the scheduler needs no other bookkeeping. The task is `runPermutation`, but the scheduler knows only that it returns a promise of a `RunRecord`.
- **Order.** Runs are taken in manifest order: permutation by permutation, iterations of a permutation together.
- **Cache warm-up.** The first run taken of a permutation is its *lead*. Runs of that permutation taken after it wait until the lead has started and then until `cacheWarmupMs` (default 5 s) has passed or the lead has ended, whichever is sooner. The aim is that the prompt cache is written once, by the lead, before the others read it. A worker holding a run that is waiting does **not** skip to another permutation's run: it waits, so a slot can sit idle during a warm-up. `cacheWarmupMs: 0` turns warm-up off.
- **Backpressure.** Before starting a run, a worker waits while `isBackedUp()` is true and polls every second. `runManifest` supplies `uploads.backlog() > uploadBacklogCap`. So new runs pause while too many committed images are waiting to push.
- **Stopping.** The loop condition and the waits check the stop signal, and the sleeps wake when it fires. After the workers stop, every run that never got a record is passed to the `abandon` function, which `runManifest` sets to write an `abandoned: "beforeStart"` record (section 7).
- **Errors.** A task that throws becomes a `crashed` record with the message, so one run can't end its worker, or reject `Promise.all` for the others.

**The upload queue** (`uploadQueue/uploadQueue.ts`) is the other half of the slot logic. `enqueue` adds a committed image, and a pump pushes up to `uploadConcurrency` (default 2) at once through `runtimeDocker.push`, updating the run's status to `uploading` and `uploaded`. `backlog()` is the waiting plus the active count, `drain()` resolves once it is empty, and `failures()` lists what couldn't be pushed. Because the push goes through the queue and not inline, a run's slot is released at the commit. A failed push is kept as a failure and becomes an `error` on the run, and makes the execution `failed`.

### 8.4 How the pieces share the work

```mermaid
flowchart TD
  index["src/cli/index.ts: builds every service"] --> run["commands/run/run.ts: Services to Dependencies"]
  run --> L1["runCommand"]
  L1 -->|"TestCaseConfig, mode"| L2["runTestCase"]
  L2 -->|"plan: Manifest"| ens["ensureImages"]
  L2 --> L3["runManifest"]
  L3 --> sch["scheduler"]
  sch -->|"PlannedRun, up to concurrency"| rp["runPermutation"]
  rp -->|"enqueue"| uq["uploadQueue"]
  rp --> rs[("runStore")]
  ens --> st[("state")]
  rp --> st
  uq --> st
  st --> disp["displayer"]
  ens -.-> rt["runtimeDocker / hostDocker"]
  rp -.-> rt
  uq -.-> rt
```

- **Data flows down, effects go out through services.** Each level receives what it needs, either as arguments or as `Dependencies`, and none reads the environment, clock or Docker directly. The levels below `resolveTestCase` read nothing from the project except to build an image.
- **Reporting goes up through the state.** Nothing prints below level 1, and the displayer is the only thing that writes frames.
- **The same function is used for each distinct job.** `measureContainerRun` serves both `run` and `remeasure`, while `plan` is used by `run` only.

### 8.5 Caveats

- **Where it isn't `runNext`.** `runNext` still imports a lot from `src/execution/` (`planExecution`, `hashPermutations`, `prerunBuilds`, `measure`, `saveSummary`, `images`), and other commands (`remeasure`, `checkout`, `doctor`, `purge`, `show`) call the older functions in `src/docker/` and `src/execution/` directly, not these services. This section describes `run` only.
- **`fs`** is part of `Dependencies` but unused under `src/runNext/`, as far as I found by searching.
- **From reading, not running.** I read the source and its types, and did not run a command.

## 9. Glossary

Terms as this guide uses them, alphabetically, with the section that explains each.

| Term | Meaning |
| --- | --- |
| **abandoned** | A run outcome: Ctrl+C came before the run was committed, or before it started. It has a record but no postrun image (7). |
| **agent** | The coding tool a harness installs and runs in the container, for example Claude Code. |
| **axis** | One of the five lists in a test case that are crossed to make permutations: `baseImage`, `codeState`, `promptSet`, `harnessModel`, `initialPrompt` (2.1). |
| **backpressure** | New runs wait while too many committed images are still waiting to upload (1, 8.3). |
| **backlog** | How many committed postrun images are waiting or being pushed in the upload queue. |
| **base image** | The axis that gives the Dockerfile's `FROM` line and any `runOptions` for `docker run` (2.1). |
| **build context** | The temporary folder, made on your machine, with the Dockerfile and each parameter's `files/`, from which a prerun image is built (2.4). |
| **build-only** | A `run` mode: build the missing prerun images, then stop (1). |
| **cache warm-up** | The first run of a permutation goes alone for a few seconds, so the prompt cache is written once (8.3). |
| **code state** | The axis that puts the codebase in `/workspace`, for example by cloning a commit (2.1). |
| **commit** | `docker commit` of a stopped agent container into a postrun image, with its environment scrubbed (3.3). |
| **concurrency** | How many containers run at once. Set by `--concurrency`, `THUNDERJAR_CONCURRENCY`, `runtime.concurrency`, or 1 (5). |
| **container run** | One iteration of one permutation: one agent container, from start to record. Also called a *run* (3). |
| **container run record** | What the run data store keeps of a run: parameters, timing, result file, reply, token costs and measures (3, 4.3). |
| **content hash** | A measurement's hash: its instrument, the instrument's version, its config and its bundled files. A stored measure with a different one is *stale* (4.1). |
| **declaration** | The default export of a parameter, measurement, test case or config file, made with `declareX()`. |
| **dependencies** | The services `runNext` is passed, built once at the entry point (8.2). |
| **displayer** | The service that draws the run state, or prints it as JSON with `--json` (8.2). |
| **dry-run** | A `run` mode: plan and show the manifest, then stop. It builds and runs nothing (1). |
| **execution** | One invocation of `thunderjar run`, with a new ULID. It holds every run of the test case (1). |
| **execution record** | The run data store's record of an execution: its status (`running`, `complete` or `failed`), matrix shape and times (1, 4.3). |
| **ensureImages** | The step that makes sure the runtime has each prerun image, by pulling or building it (2.4, 6.3). |
| **fake** | A test double of a service, named `Fake*`, so the pipeline runs without Docker (8.2). |
| **force quit** | Ctrl+C or SIGTERM: the one interruption mode. It aborts a single signal that every level reads (7). |
| **fragment** | The Dockerfile text a parameter's `applyParameter` returns (2.2). |
| **harness** | The declaration that installs an agent at a pinned version and writes its run script. It has `collectReply`, `collectTokenCosts` and other collectors (3.1). |
| **harness model pair** | The `<harness>/<model>` name in a test case, for example `claude-code-2.1.326/claude-haiku-5-5` (2.1). |
| **harness result** | The text of `/thunderjar/result.json`, the agent's raw output, kept on the run record (3.2). |
| **hook** | A runtime's `beforeExecution` or `afterExecution` command, run once around an execution (6.5). |
| **host / `hostDocker`** | Your machine, and the Docker service for it: registry checks and login (6.2). |
| **image hash** | The hash of a prerun image's Dockerfile and the `files/` it copies. It names the image, and permutations with the same one share it (2.3). |
| **image prefix** | What image and container names start with. `thunderjar` by default, or `--image-prefix` (2.4). |
| **image store** | The registry repository that prerun and postrun images are pushed to, set by `imageStore` in the config. It is how a remote runtime and your machine share images (5.1, 6.3). |
| **initial prompt** | The axis that writes the prompt to `/thunderjar/prompt.txt` and sets the run's `timeoutSeconds` (2.1, 3.1). |
| **instrument** | A built-in kind of check, such as `shell`, `grep` or `commits`. Its logic runs on your machine (4.1, 4.2). |
| **iteration** | One repeat of a permutation, counted from 1. A test case's `iterations` says how many (2.1). |
| **level** | One of the functions `run` is built from: `runCommand` (1), `runTestCase` (2), `runManifest` (3), then `runPermutation` per run (8.1). |
| **manifest** | The pure, printable plan of an execution: its permutations, runs, image names and concurrency (8.1). |
| **measure** | The stored result of one measurement for one run: instrument, content hash, time and outcome (4.3). |
| **measurement** | A file in a task's `measurements/` folder that declares an instrument, its config and its metrics (4.1). |
| **measurement container** | A throwaway container from a postrun image where an instrument's commands run (4.2). |
| **measurement context** | The object an instrument is given: `exec`, `readFile`, `writeFile`, `glob`, the recorded reply and result (4.2). |
| **metric** | A named score from a measurement's value, with a `stat` to combine it across iterations, and an optional `better` (4.1). |
| **outcome** | How a run ended: `completed`, `crashed`, `timedOut` or `abandoned` (3.5). |
| **parameter** | A declared piece of a permutation: a base image, code state, prompt set, harness or initial prompt (2). |
| **parameter hash** | A parameter's hash, from what it outputs, not from its source (2.3). |
| **permutation** | One combination of the five axes. Its hash identifies it (2.1, 2.3). |
| **permutation hash** | The hash of the five parameter hashes, the model ID and its settings. It appears, shortened, in run IDs (2.3). |
| **planned run** | One entry in the manifest's `runs`: a permutation and an iteration, with its names (8.1). |
| **postrun image** | The image committed from a run's container: exactly what the agent left. Measured, and pushed with an image store (3.3). |
| **preflight** | The checks before anything is built: build secrets, registry login and the run data store (1). |
| **prerun image** | The image a permutation's containers start from: the workspace, the agent and the prompt, built from its Dockerfile (2.4). |
| **prompt set** | The axis that puts instruction files, such as `AGENTS.md`, over the code state (2.1). |
| **record** | To write a container run, or an execution, to the run data store. |
| **remeasure** | Take a task's current measurements of a past run from its postrun image, without running the agent again (4.2). |
| **resolve** | A parameter's optional function, run once per execution on the host, to turn something such as a branch name into text a fragment can use (2.2). |
| **run** | See *container run*. As a command, `thunderjar run`. |
| **run data store** | Where records go: a SQLite file or a Postgres database, from `runDataStore` (5.2). |
| **run ID** | `<executionId>-<8 hex of permutation hash>-i<n>`: names one run (2.5). |
| **run script** | `/thunderjar/thunderjar-run.sh`, written by the harness. The one command that runs the agent. The wrapper `timedRun()` calls it and times it (3.1). |
| **run state** | The in-memory `RunState` that lower levels update and the displayer reads (8.2). |
| **runtime / `runtimeDocker`** | Where Docker commands run, by default your machine, or the `runtime.command` in the config. The Docker service for it (6). |
| **scheduler** | The part of `runManifest` that runs the planned runs, one worker per concurrency slot (8.3). |
| **score** | One value, a number or boolean, that a metric reads from an instrument's value for one run, or `undefined` if it doesn't apply (4.4). |
| **secret search** | After a commit, a scan of the postrun image's files for the values of secret variables given by name (3.3). |
| **secretEnv / `env` / `requiredEnv`** | Variable names or values given to the container. `requiredEnv` is a harness's, `secretEnv` a test case's names, and `env` a test case's names with values (5.3). |
| **service** | A built-in effect, such as the clock, Docker or the store, behind an interface with a fake, built once at the entry point (8.2). |
| **shell session** | One `docker run --interactive` container that runs many commands over one connection, for measuring (4.2). |
| **stale** | A stored measure whose content hash differs from the measurement's current one. It is left out of the numbers until remeasured (4.4). |
| **start marker** | The line `thunderjar: run script started`. A container's timeout counts from when it appears (3.1). |
| **start tag** | `refs/thunderjar/start`, the git tag on the starting commit, which `commits` and `filesChanged` compare against (4.2). |
| **stat** | The statistic that combines a metric's scores across iterations: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum` (4.1, 4.4). |
| **summary** | An execution's results combined per permutation, saved to the store as runs land (4.4). |
| **task** | A folder under `parameters/tasks/` holding the initial prompts and measurements (4.1). |
| **test case** | A file in `.thunderjar/test-cases/` that names one task and a list for each axis, plus iterations (2.1). |
| **timeoutSeconds** | How long an agent may run, from its initial prompt (3.1). |
| **upload queue** | Pushes committed postrun images, with its own concurrency, so a run's slot is freed at the commit (8.3). |
| **worker** | One of the scheduler's loops, one per concurrency slot (8.3). |

## 10. Not supported

- **Codex as a built-in harness.** Dropped in 0.6.0: there is no `codex` helper, `init` scaffolds no Codex harness, and `capture` takes no `--harness codex`. You can declare one yourself with `declareHarness`.
- **A spending limit.** `run` has no cost flag or setting. Token costs are recorded and shown, but nothing stops a run on them. The only automatic limit is each agent's `timeoutSeconds`.
- **Multi-turn tasks.** An initial prompt is one prompt and the agent runs once. `turns` was removed in 0.3.0, so a follow-up prompt in the same session isn't possible.

