# Thunderjar architecture guide

Written from the code in this repo (v0.6.1). 1. Overview of a run.
2. How a test case becomes permutations and prerun images, and what the hashes are for.
3. A single container run: what executes, what is collected, how the postrun image is made.
4. Measurements: how they are declared, where they execute, how results become numbers.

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

## 3. A single container run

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

