# Thunderjar architecture guide

Written from the code in this repo (v0.6.1). 1. Overview of a run.
2. How a test case becomes permutations and prerun images, and what the hashes are for.
3. A single container run: what executes, what is collected, how the postrun image is made.
4. Measurements: how they are declared, where they execute, how results become numbers.
5. Configuration: `thunderjar.config.ts`, where run data is stored, and every environment variable that affects a run.
6. Remote runtimes: how a run works when the containers aren't on your machine.
7. Ctrl+C: what happens when you interrupt a run.
8. Roadmap: what `project-md/roadmap.md` says is coming, checked against the code.
9. Run design: the architecture plan's levels, services and scheduler, compared with the code.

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

## 5. Configuration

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

**Things that are *not* in this file:** the test cases, the parameters, and per-harness secrets. A harness declares its own `requiredEnv`, and a test case its own `env` and `secretEnv`. See 5.3.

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

### 5.3 Environment variables that affect a run

Thunderjar reads variables once, in `createEnvService`, and passes them around as `env.variables`. A few modules still read `Bun.env` directly: the Docker module, `secretSearch`, registry credentials and the colour code. Bun also loads a `.env` file from the working directory by itself, which is why the repo has `.env.template`. I took that from how Bun works, not from reading Thunderjar's code.

The `run` flags `--concurrency`, `--image-prefix`, `--data-dir` and `--json` are not environment variables. Only `--log-file` and `--log-level` have environment equivalents.

**Thunderjar's own settings**

| Variable | Effect | Default |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | Containers run at once. Order of precedence: `--concurrency`, then this, then `runtime.concurrency`, then 1. Also **set by Thunderjar** for the runtime hooks, as the effective value. | unset |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more than this many committed images are waiting to upload. A non-negative integer. | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. 1 or more. | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long the first run of a permutation goes alone before the rest start, so the prompt cache is written once. 0 or more. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print its start marker before it is given up on as `notStarted`. Must be a positive number. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | Time limit for the search of a postrun image for secrets. | 120 |
| `THUNDERJAR_DOCKER` | The Docker binary used for the host and local runtime. A runtime's `command` overrides it for the runtime. | `docker` |
| `THUNDERJAR_LOG_FILE` | `--log-file`. An empty value means no file. | `.thunderjar/logs/…` |
| `THUNDERJAR_LOG_LEVEL` | `--log-level`: `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace`. `-v` is `debug`. | `info` |
| `HONEYCOMB_API_KEY` | If set, spans are sent to Honeycomb, dataset `thunderjar`. Without it, tracing is a no-op. | unset |
| `HONEYCOMB_API_ENDPOINT` | Overrides where spans are sent. | Honeycomb's |

The first four of those that take numbers fall back to the default if the value isn't a whole number in range, silently. I read that in `setting()` in `src/cli/index.ts`. The two timeout variables use a looser rule: any positive number, otherwise the default.

**Set by Thunderjar, for the hooks:** `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS`, given to `beforeExecution` and `afterExecution` on top of the current environment.

**Required by what you run (names are declared, values come from your shell)**

| Source | Which variables | What happens |
| --- | --- | --- |
| A harness's `requiredEnv` | For Claude Code: one of `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, or the provider's `apiKeyEnv` if the harness has a custom provider. Other harnesses declare their own. | Checked at level 1 for every harness in the test case. A missing one is a `ConfigError` listing all that are missing. For a `oneOf`, the first one that is set is passed on. Passed to the agent container as `docker run -e NAME`, so the value never appears in a command line. |
| A test case's `secretEnv` | Names you list. | The same check, and the same pass-by-name. |
| A test case's `env` | Names and values written in the test case. | Passed with their values. Not secret. They are stored on the run record and kept in the postrun image. |
| `build.secrets[].env` | Names in `thunderjar.config.ts`. | Checked in `preflight`. Passed to `docker build --secret`. |
| `runDataStore` Postgres `urlEnv` | Default name in docs: `THUNDERJAR_DB_URL`. | Needed for any command that opens the store. |
| `runDataStore` Postgres `adminUrlEnv` | Default `THUNDERJAR_DB_URL_ADMIN`. | Only `db migrate` uses it. |

Secrets given by name are scrubbed from the postrun image's config and searched for in its files (section 3.3). Measurement containers are also given them by name (section 4.2).

**From the environment around Thunderjar**

| Variable | Effect |
| --- | --- |
| `DOCKER_CONFIG`, `HOME` | Where the `docker login` credentials for the image store are read from: `$DOCKER_CONFIG/config.json`, or `~/.docker/config.json`. |
| `TMPDIR` | Where temporary folders are made: build contexts, and the folders `docker cp` copies into. Default `/tmp`. |
| `NO_COLOR`, `FORCE_COLOR`, `TERM` | Colour in the display. `NO_COLOR` turns it off, `FORCE_COLOR` (other than empty or `0`) turns it on, and `TERM=dumb` turns it off. |
| `DOCKER_DEFAULT_PLATFORM` | Read by Docker itself, not by Thunderjar. This repo's `.env.template` sets `linux/amd64` so that builds match a remote amd64 runtime. |

**Specific to this repo's own config and Fly client** (`.thunderjar/thunderjar.config.ts`, `.thunderjar/fly-client/`). These are not part of Thunderjar. They exist because this repo's config chooses to read them, and another project's config wouldn't.

| Variable | Effect | Default |
| --- | --- | --- |
| `THUNDERJAR_REMOTE` | `1` switches to the remote setup: Fly runtime, ghcr image store, Postgres. | local |
| `THUNDERJAR_RUN_DATA` | With `THUNDERJAR_REMOTE=1`, `sqlite` records to the local file instead of Postgres. | Postgres |
| `THUNDERJAR_IMAGE_REPOSITORY` | The image store repository when remote. | `ghcr.io/dwjohnston/thunderjar-images` |
| `FLYIO_INSTANCE_SIZE` | CPUs of the Fly machine, and so the concurrency base. | 16 in the config; unset keeps an existing machine's size |
| `CONCURRENCY_RATIO` | Containers per CPU. Concurrency is `max(1, round(size × ratio))`. It is also the prerun build concurrency. | 2 |
| `FLYIO_TOKEN` (or `FLY_API_TOKEN`) | Fly API token. | none |
| `FLY_APP`, `FLY_ORG`, `FLY_REGION` | Which Fly app, org and region hold the runtime machine. | `thunderjar-runtime-dwj`, `personal`, the recipe's region |
| `FLY_SLEEP_MINUTES`, `FLY_DESTROY_MINUTES` | How long the machine is idle before it is stopped, and before it and its volume are destroyed. | 30, 10080 (7 days) |
| `FLY_TIMER_FILE`, `FLY_CLIENT_DIR`, `FLY_CLIENT_POLL_MS`, `FLY_CLIENT_PROGRESS`, `FLY_CLIENT_LOG_FILE` | Internals of the Fly client: its timer file, working folder, poll interval, progress output and log. | see `fly-client/settings.ts` |

**Not about `run`:** `THUNDERJAR_CAPTURE` and `THUNDERJAR_CAPTURE_STORE` (session capture), `SUPABASE_URL` and `SUPABASE_ANON_KEY` (read by `view`), and `THUNDERJAR_DOCKER_TESTS`, `THUNDERJAR_AGENT_TESTS`, `THUNDERJAR_FLY_TESTS`, `THUNDERJAR_POSTGRES_URL` and `THUNDERJAR_GAUNTLET_PAIRS` (they select slow tests). `THUNDERJAR_SUBJECT` is set for a `bunTestFile` measurement's test, inside the measurement container.

### 5.4 Caveats

- **The variable list is from a search, not a full audit.** I searched `src/` and `.thunderjar/` for `Bun.env`, `process.env`, `env.variables` and for `THUNDERJAR_`, `FLY_`, `FLYIO_` and `HONEYCOMB_` names. A variable read some indirect way, such as through a dynamic name, would be missed. Harness-specific variables beyond Claude Code's (Copilot, OpenCode) are declared in each harness and I did not list them.
- **Silent fallbacks.** A malformed `THUNDERJAR_UPLOAD_*` or `THUNDERJAR_CACHE_WARMUP_MS` value is ignored and the default used, with no warning.
- **Not run.** I read the code and did not run a command with different settings. The precedence for concurrency comes from `resolveTestCase`: `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then `runtime.concurrency`, then 1.

## 6. Remote runtimes

A **runtime** is where Docker commands execute. By default it is the Docker daemon on your machine. With `runtime` in `thunderjar.config.ts` (section 5.1) it is any other daemon, reached by a command that takes the `docker` CLI's arguments. The run pipeline in section 1 doesn't change shape: the same levels, scheduler and run steps are used. What changes is **which daemon each Docker call goes to**, and so how images move.

### 6.1 The core idea: a command prefix

Thunderjar never talks to a Docker API. It runs the `docker` CLI as a child process. `runtime.command` is put in front of every subcommand: with `["docker", "-H", "ssh://me@host"]`, a build is `docker -H ssh://me@host build …`. Any program that accepts docker's arguments works, including a wrapper script that does extra work first (the Fly client, 6.5).

So Thunderjar is a client, and the daemon, the images and the containers all live remotely. Your machine runs Thunderjar, the `docker` CLI processes, and holds the project files.

### 6.2 Two Docker services

`src/cli/index.ts` builds two `DockerService`s (`src/services/Docker/Docker.ts`), and they are the same code with a different command:

| Service | Command | Used for |
| --- | --- | --- |
| `hostDocker` | `THUNDERJAR_DOCKER`, or `docker` | `checkLogin` (the registry login check), `inRegistry` (is this image in the registry), and `doctor`'s probe build and push. Always local. |
| `runtimeDocker` | `runtime.command`, built with `remote: true` | everything else: `build`, `imagesIn`, `pull`, `push`, `run`, `commit`, `readFile`, `openShellSession`, `removeContainer`, `removeContainersNamed`, `diskUsage`. |

With no runtime, or outside a project, `runtimeDocker` **is** `hostDocker`, the same object. The code in `runManifest` uses that identity (`deps.hostDocker === runtimeDocker`) to skip the disk-usage log for a local run. `remote: true` sets `pull: "missing"`, which adds `docker run --pull missing`. The local daemon uses `--pull never`, because its images were built there and a pull would fail.

Note: `src/cli/HUMANS.md` mentions a `--local` flag that makes a command use `hostDocker`. I found no such flag in the code, so I would treat that line as a plan rather than behaviour.

### 6.3 What the image store is for

A remote daemon can't see your local images, and your machine can't see the remote's. The **image store** (a registry repository) is the meeting point, which is why config loading refuses a `runtime` with `imageStore: null`.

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
  P -- "build context, streamed" --> B
  T -- "docker commands" --> remote
  B -- "push prerun" --> R
  R -- "pull prerun (other runs)" --> remote
  C -- "commit, push postrun" --> R
```

**Prerun images** (`ensureImages`, `src/runNext/ensureImages/ensureImages.ts`). For each image, in this order:
1. Ask the runtime what it has: `runtimeDocker.imagesIn(<prefix>-prerun)` for locally built tags, and `imagesIn(<repository>)` for pulled ones. If the stored reference `<repository>:prerun-h<hash>` is already there, it's ready.
2. Else ask the **registry**, from your machine (`hostDocker.inRegistry`, which runs `docker manifest inspect`). If it is there, `runtimeDocker.pull(reference)`: the runtime pulls it directly. The image doesn't pass through your machine.
3. Else **build on the runtime** and push from it: `buildPrerunImage` makes the build context in a temporary folder on your machine, and `docker … build` streams it to the daemon. Then `runtimeDocker.push(prerunImage, reference)` tags and pushes it from the runtime. Pushing tags it as the stored reference in the runtime, which is the name its containers then start from.

So the first execution of a test case builds each image once on the runtime. Later executions, or another machine with the same registry, pull it. The reuse comes from the hash (section 2.4), and the registry makes it work across machines.

**Containers.** `docker run` runs on the runtime, from the stored reference. The environment variables are passed by name: `docker -H … run -e NAME`. The docker **client** reads the value from your environment and sends it with the request, so secrets reach the runtime's container but are not stored on the command line. (Environment variable values still cross the connection to the daemon.)

**Postrun images.** After the agent, `docker commit` happens on the runtime. The image exists only there until the upload queue pushes it: `runtimeDocker.push(postrunImage, storedPostrunImage)`. This matters: a remote runtime can be destroyed, so the **recorded** image name is the stored one (`record.postrunImage = run.storedPostrunImage ?? run.postrunImage`, section 3), because the local name "may exist only on a runtime that's gone". Pushing is why the upload queue and backpressure exist (section 1, step 5): postrun images are large, and a worker is freed at commit time rather than waiting for the push.

**Measuring** also happens on the runtime. The measurement container is started from the postrun image there, over one `docker run --interactive` shell session so that each command isn't another round trip (section 4.2). The instrument code still runs on your machine.

### 6.4 Where each piece of work happens

| Step | Where |
| --- | --- |
| Load config, resolve test case, hash, plan | your machine |
| Registry login check, `manifest inspect` | your machine (`hostDocker`) |
| Build context assembled | your machine, sent to the runtime's daemon |
| Image build, push | runtime |
| Pull of prerun images | runtime |
| Agent container, collect (`docker cp`), commit, secret search | runtime. Files are copied back into a temp folder on your machine. |
| Postrun push | runtime to registry |
| Measurement containers | runtime |
| Instrument logic, scoring | your machine |
| Run data store | wherever it's configured: SQLite on your machine, or Postgres. It is independent of the runtime. |
| The agent's API calls | from the runtime. The agent's network is the runtime's, not yours. |

### 6.5 Lifecycle hooks

`beforeExecution` and `afterExecution` (section 5.1) let a runtime be started and stopped around an execution. `beforeExecution` runs before anything else touches Docker. It gets `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`, so a hook can size a machine to the number of containers. If it fails, nothing runs and `afterExecution` doesn't. `afterExecution` runs in a `finally`, however the execution ended, including on Ctrl+C (`runCommand` calls it itself, once, guarded by the `ran` WeakMap in `src/runNext/hooks/hooks.ts`). This repo's config doesn't use the hooks. It uses the wrapper instead.

### 6.6 Concurrency and the runtime

Concurrency is the number of containers at once (section 5.3). On a remote runtime it is the main reason to have one: the comment in `src/cli/HUMANS.md` says a laptop can't run dozens of containers. Set `runtime.concurrency` to what the machine's CPU and memory support. `build.concurrency` is how many images build at once, on the same machine. Scheduling is unchanged (section 1, step 5).

With a runtime, the scheduler's per-permutation **warm-up** and the **upload backlog cap** matter more than they do locally, since the pushes are slow.

### 6.7 Failure modes

| Problem | What happens |
| --- | --- |
| Runtime unreachable | `imagesIn` throws `DockerUnavailableError` in `ensureImages`, so the execution fails before any container runs. |
| No registry login on your machine | `preflight` fails (`ImageStoreLoginError`) before building. |
| Runtime can't pull or push to the registry | The build or pull step fails (`DockerPullError`, `DockerPushError`) for that image. Its runs are not started. Run `thunderjar doctor` first: it builds a tiny image, pushes it from your machine, then pulls it **through the runtime**, and says if the runtime can't reach the registry or isn't logged in. The runtime's login is set up on the runtime, not by Thunderjar. |
| Container slow to start (image pull on the runtime, cold machine) | The agent's timeout starts only when the script prints its start marker, so this time isn't charged to the agent. Up to `THUNDERJAR_START_TIMEOUT_SECONDS` (600 s), then `notStarted` (section 3.1). |
| Timeout and `docker kill` can't reach the runtime | `docker kill` is retried 3 times, then the local `docker run` client is killed instead. The container may still exist on the runtime. |
| Container started too late to be removed with its run | At the end of the execution, `runManifest` removes all containers by the execution's name prefix. |
| Ctrl+C | `runCommand` removes the execution's containers on the runtime by name prefix, and runs `afterExecution`. The runtime's disk may keep images. |
| Disk filling on the runtime | `runManifest` logs `docker system df` before and after, for runtimes that aren't the local machine only. It doesn't clean up. |
| The `docker cp` of a result fails | `collect` throws, and the run is `crashed` with the message. |

Remote `docker` commands are slow, from the comments in the code: about 1.8 s a `docker exec` on Fly from Europe or the US. That is why measuring uses one shell session per container rather than a `docker exec` per command.

### 6.8 Example: this repo's Fly runtime

Thunderjar knows nothing about Fly. This repo's config (`.thunderjar/thunderjar.config.ts`, with `THUNDERJAR_REMOTE=1`) sets the runtime command to `bun ./.thunderjar/fly-client/index.ts docker`, the image store to `ghcr.io/dwjohnston/thunderjar-images`, and concurrency from `FLYIO_INSTANCE_SIZE × CONCURRENCY_RATIO`. So each Docker command Thunderjar runs becomes `fly-client docker <args>`, which:
1. **Makes sure the machine is up** (`up`): finds the one Fly machine for `FLY_APP`, and creates or starts it if it's missing or stopped. Its image is a Docker daemon plus a watchdog (`fly-client/machine/`).
2. **Keeps one shared SSH connection** to the machine (`ensureConnection`), so each command isn't a fresh SSH handshake.
3. **Forwards the command** as `docker -H ssh://<host> <args>`, with stdin, stdout, stderr and the exit code passed through. For `build` it adds `--network host`, since the machine's only DNS server is IPv6 and bridge builds can't resolve names.
4. **Resets an idle timer** when the command exits, however it exits, and ensures a detached `watch` process is running. The `watch` process stops the machine after `FLY_SLEEP_MINUTES` of idleness, and destroys it and its volume after `FLY_DESTROY_MINUTES`, in both cases only when no containers are running and no `docker` command is in flight. A watchdog on the machine also stops it when it is idle if the client has gone away, for example a closed laptop. It never destroys it.
5. Shows progress on `/dev/tty`, because Thunderjar captures the command's output.

So a run on Fly starts the machine on its first Docker command and leaves it to the idle timer afterwards. `bun run test:fly` tests this client with fake `fly`, `docker` and `ssh`. `THUNDERJAR_DOCKER` can also point at `fly-client/docker` so that the *host* Docker is the Fly one: `.thunderjar/AGENTS.md` describes that for builds in cloud sandboxes.

### 6.9 Caveats

- **Section mostly from reading, not from running.** I read `src/docker/`, `src/services/Docker/`, `ensureImages`, `runManifest`, `doctor` and the Fly client. I did not run anything against a remote daemon, so the statements about the order of Docker commands and timing come from the code and its comments.
- **I did not read all of the Fly client.** I read `index.ts`, `docker.ts`, `settings.ts`, and the part of `connection.ts` that builds the command, and `AGENTS.md` for the rest (the timer, watch and idle logic, `up`). Its behaviour in section 6.8 beyond those comes from `AGENTS.md`.
- **`remeasure` and `checkout`.** I did not check which runtime `remeasure` uses. `checkout` uses the configured runtime, so a postrun image on a remote host can be checked out. Whether `remeasure` can reach a postrun image that exists only on a remote runtime, rather than in the registry, I did not verify.
- **Secrets cross the wire.** Values passed with `-e NAME` are sent by the local client to the daemon. With an `ssh://` runtime that goes over SSH. I did not check how another kind of runtime connection (for example a TCP socket) protects them.

## 7. Pressing Ctrl+C in the middle of a run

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

## 8. Roadmap

This summarises `project-md/roadmap.md` (151 lines, last committed 2026-12-05), for the `run` command, the CLI and measurements. It is a loose list of notes, not a plan with dates or owners. Each item below is followed by what the code in this repo shows, where I checked.

**How to read it.** Items carry emoji markers (‼️, 🍳, 😴, 👐, 🪖). I found no legend for them in the roadmap or in `project-md/`, so I don't interpret them here. Two items say outright "(planned, not built)", and I report that wording. The file is in places **out of date**: it lists as planned some things that already exist, and I say so under each.

### 8.1 The `run` command

| Roadmap item | What the code shows |
| --- | --- |
| `--max-cost`: stop starting iterations once a cost is spent | Not in the code. No flag of that name, and `runSettings` has no cost limit. The scheduler's only stop is `forceQuit` (section 5). |
| A "spend cap": stop an execution past a token cost limit (in *general* functionality) | Same: not present. Token costs are collected per run (section 3.2) but nothing compares them to a limit. |
| Rerun only the failed iterations of an execution | Not in the code. `run` always plans a new execution with a new ID. |
| Show image build status in the table (issue #157) | Image statuses (`checking`, `building`, `pulling`, `pushing`, `ready`, `failed`, `skipped`) **are** in the run state and used by `renderRun`, so some of this looks done. I did not check what the table shows against the issue. |
| Graceful run abort: on Ctrl+C, still save whatever images the run already had | **Opposite of today.** An agent still running is removed with no commit and no postrun image, and a push in flight is cancelled (section 7). Only runs already committed keep their images. |
| Arbitrary test-case runs, for example `run the-test-case --harness-model="claude-code/haiku,opencode/haiku"` | Partly there: `run` has override options (`withOverrideOptions`, `overridesOf` in `src/cli/overrides.ts`), and `loadTestCase` applies overrides that replace a whole list. I did not check which axes have a flag. |
| Remove `--local`, and use an env var with multiple configurations instead | There is no `--local` flag in the code. The only mention is a line in `src/cli/HUMANS.md` (section 6.2). The env var approach is how this repo's config already works: `THUNDERJAR_REMOTE` switches the whole config (section 5). |

### 8.2 Remote runs and scheduling

These are under "Functionality – Remote runs":
- **Pushing is often the bottleneck.** The roadmap wants optimisation here.
- **A manifest-driven scheduler.** It wants the permutation list turned into a manifest that decides when things run, with the example of not pushing all the postrun images at once. This largely matches what is built: the `Manifest` and `plan` (section 1), the scheduler, and the upload queue with its own concurrency and a backlog cap that stops new runs starting (section 1, step 5). The notes may predate it.
- **Use subscriptions** to do runs. Claude Code's harness already accepts `CLAUDE_CODE_OAUTH_TOKEN` as an alternative to an API key (section 5.3). I did not check whether that is what this item means.
- **Batch runs:** schedule several test cases in one big batch. Not in the code: `run` takes one test case.
- **Network policy for run containers** (under general functionality). Not in the code. A base image's `runOptions` can add `docker run` options, so a policy can be approximated by hand, but nothing in Thunderjar sets one.

### 8.3 Other CLI commands

| Roadmap item | What the code shows |
| --- | --- |
| `checkout`: for a run, get its saved postrun image and run it, SSH inside | **Exists.** `src/cli/commands/checkout/` has a `--shell` mode, and a mode that brings the end state back as a local branch. It uses the configured runtime. |
| `remeasure`: apply current measurements to past postrun images ("planned, not built") | **Exists** (`src/cli/commands/remeasure/`, `src/execution/remeasure.ts`). The roadmap line is stale. |
| `restore`: a run's end state as a local branch ("planned, not built"; "better name than restore"?) | The behaviour exists as `checkout`, which writes a branch `thunderjar/run/<test case>/<execution>/<run>`. So the naming question looks to have been settled by calling it `checkout`. |
| Purging: prerun and postrun images from the local and container store; capture refs from local and remote | `purge` exists (`src/cli/commands/purge/`, with `age` and `capture` files, and `purge image`). I did not check whether it covers every case listed. |

### 8.4 Measurements

Under "Measurement instruments":
- **Skill invoked** (needs per-harness configuration) and **Tool call**. Both exist as the instruments `skillInvoked` and `toolCalled`, with per-harness collectors on the harness declaration (`collectSkillsInvoked`, `collectToolCalls`, section 4.2). The roadmap lines are stale.
- **Commits:** "a helper that lists all the commits and allows easy assessment", for example a red/green TDD check that commit 1 has the test failing and touches only the test, and commit 2 has it passing. The `commits` instrument exists and returns the list of commits since `refs/thunderjar/start`, with a metric's `score` function doing the assessment (section 4.1). The repo has a `thunderjar-gauntlet-tdd` code state and `red`, `green` and `blue` measurements in `gauntlet-nested-agents-md`, which look like this idea in use. I did not read them.
- **Conversation contains:** search the agent's session logs for given text. **Not in the code.** `replyMatches` matches only the final reply (or one turn), and `harnessResult` is available to `shell` and custom scores, but there's no instrument for searching a whole session.
- **MCP calls:** "a fake MCP server that records what was called with what". Not in the code.

Under "Documentation", relevant to measurements: a guide for **writing measurements** ("instrument → metrics → stat"), marked with ‼️🍳. Section 4 of this document covers the same ground. The roadmap lists it as missing.

### 8.5 Helpers and harnesses

- **Helpers:** `codeStateAtTagOrBranch`, `codeStateAtCommit`, `promptSetAtTagOrBranch`, `promptSetAtCommit`. I found none of these names in `src`. `codeStateGitCheckout` is in `src/api/`, which may be related.
- **Ship `codex`, `copilot` and `opencode` helpers like `claudeCode`**, since reply and token-cost parsing "currently lives in project files". `src/helpers/harness/` already has `copilot` and `opencode` next to `claudeCode`. There is no `codex`. So that line is at least partly done.
- **Tooling:** real agent tests for Codex, Copilot and OpenCode. The `THUNDERJAR_AGENT_TESTS` variable (section 5.3) selects slow tests, but I did not check which agents they cover.

### 8.6 Other items worth knowing

- **Parameters:** a task's `dependsOn` code states, rejecting test cases that pair it with any other (marked 😴🍳). Not in the code.
- **Browser view** (`view`): run agent transcripts, code diffs and the agent's final output. The roadmap lists them as wanted. I did not check `view`'s code, so I can't say which exist.
- **Skills:** `tj-interpret-results`, `tj-iterate` and `tj-remote-setup` are listed. Of these, the skills listed in this session are `tj-base-image`, `tj-codestate`, `tj-config`, `tj-create-from-capture`, `tj-general`, `tj-harness-model`, `tj-measurements`, `tj-promptset` and `tj-test-case`, and `.agents/skills/` also has `tj-oneshot` and `tj-quick-capture` links. I found none of the three roadmap names. "Rework quick-capture to use the same capture mechanism as tj-oneshot" is also listed.
- **Documentation:** a README (the roadmap says there is none, "so the npm and GitHub pages are blank"), getting started past `init`, installing the tj skills, remote runs, capture, and a security disclosure.

### 8.7 Caveats

- **Stale in both directions.** At least `remeasure`, `checkout`, `skillInvoked`, `toolCalled`, `commits`, the `copilot` and `opencode` helpers and the manifest scheduler exist while the roadmap lists them as wanted. Treat it as notes written at various times, not as the current backlog.
- **I checked by searching the code, not by running it.** "Not in the code" means I found no flag, function or instrument of that name or purpose. A feature under a different name could be missed.
- **The emoji markers are uninterpreted.** If they encode priority or status, this section doesn't carry that.
- **Referenced issues and documents.** The roadmap links to GitHub issues #157 and #112 and to an external project (`compose-md`). I did not follow them.

## 9. Run design

This summarises `project-md/human-safe-space/refactor-work/architecture-plan.md` (413 lines, "session notes"), which lays out the design that became `src/runNext/`. I compare it with the code from sections 1 to 7. The plan marks each point **Decided**, **Suggested** (not yet agreed) or **Open**, and I keep those labels. It links a second note, `interrupts.md`, which I did not read.

### 9.1 The shape

One idea runs through the plan: **a pipeline of levels, each doing one job, with every effect injected.**

```mermaid
flowchart TD
  main["main: composition root, builds every service"] --> L1
  L1["Level 1 runCommand<br/>options, test case lookup, displayer"] --> L2
  L2["Level 2 runTestCase<br/>plan (pure), ensureImages, mode"] --> L3
  L3["Level 3 runManifest<br/>scheduler + upload queue"] --> P["runPermutation<br/>one run, never throws"]
  P --> S[("state")]
  P --> R[("run store")]
  S --> D["Displayer"]
```

- **Lower levels never print.** They write to a run state, and an injected displayer draws it, polling every second for interactive output, or printing JSON when it stops (`--json`). `--dry-run` goes through the displayer as well, so there is no separate `printManifest`. (Decided)
- **No ambient effects.** `main` is the only place that reads `process.env` or builds real adapters, so time, randomness, the filesystem, Docker and signals can all be faked in tests. (Decided: "pure DI with no framework".)

### 9.2 The levels

**Level 1, `runCommand(testCaseName, options, deps)`** (Decided)
- Looks up the test case on the filesystem and splits the options into three kinds, which go different ways:
  - **overrides** (`--iterations`, `--harness-model`) are merged into the `TestCaseConfig`;
  - **mode** (`--dry-run`, `--build-only`, giving `full`, `dry-run` or `build-only`) goes to level 2 and never enters the config;
  - **output** (`--json`) only sets the displayer's mode.
- Owns the displayer: `setMode`, `start`, then `stop` in a `finally`.

**Level 2, `runTestCase(config, deps, mode)`** (Decided)
- `plan(config, { concurrency })` makes the manifest, which is written to the state.
- `dry-run` stops there. Otherwise `ensureImages`. `build-only` stops there. Otherwise `runManifest`.

**The planner, `plan`** (Decided): a pure function of the resolved config and the concurrency value. It computes every permutation.

**The manifest** (the *list* of what is in it is Suggested):
- the execution ID (a ULID), the test case name, and the concurrency;
- per permutation: its hash (one-to-one with a prerun image), each parameter's value, apply function text and hash in layer order, and the prerun image reference;
- per run: a run ID `<execution id>-<permutation hash>-i<n>`, with its permutation hash and iteration.
- **"Needs building" is deliberately not in it** (Decided). The manifest lists every image the runs need, and `ensureImages` works out which are missing. That keeps `plan` pure, at the cost that `--dry-run` shows which images are needed, not which would be built.

**`ensureImages`** (Decided): builds prerun images that don't already exist. The **host** checks which exist on the remote, and the **runtime** pulls or builds the rest.

**Level 3, `runManifest(manifest, deps)`** (Decided): creates the upload queue and the scheduler, runs every planned run through the scheduler, then waits for the uploads to drain.

**`runPermutation`** (Decided), per run: start the container from the prerun image, inject secrets from `Env`, run the agent script, wait, commit as a postrun image. Then, **in parallel**: upload the postrun image through the queue, and measure.
- Measuring happens in a **throwaway container from the postrun image**, so the uploaded image is exactly what the agent left (Decided). Results go to the run data store.
- A run that crashes or times out is **not measured, but is recorded** (Decided).
- **It must never throw.** It returns a `RunRecord` with a crashed status. If it threw, its worker would die and `Promise.all` would reject early while other workers kept running containers nobody was waiting for.
- Crash and timeout are distinct run statuses, and cost, tokens and wall-clock time are recorded on every run (from earlier sessions).

### 9.3 The services

`Dependencies` is built once in `main`, and passed down. The plan lists:

| Service | What it is |
| --- | --- |
| `env` | settings read from `process.env`: concurrency, upload backlog cap, log path, secrets |
| `clock` | time and timers |
| `random` | randomness |
| `fs` | filesystem |
| `hostDocker`, `runtimeDocker` | two instances of one `DockerService` interface |
| `logger` | writes to `env.logPath` |
| `state` | the run state store |
| `stdout`, `stderr` | output streams |
| `displayer` | shows the state, interactive or JSON |
| `interrupts` | abort signals for Ctrl+C |
| `runStore` | the run data store (the plan says Postgres) |

**Two Docker services** (Decided). The split exists because some operations should be local only, such as asking what is in the registry. `main` reads the config to decide where `runtimeDocker` points. The plan's table of which operation goes to which (marked Suggested, "to confirm"):

| Operation | Host | Runtime |
| --- | --- | --- |
| Inspect which images exist on the remote or registry | ✓ | |
| Build missing prerun images | | ✓ |
| Pull prerun images | | ✓ |
| Start the container, inject secrets, run the agent | | ✓ |
| Commit the image | | ✓ |
| Push the committed image | | ✓ |

They are **one port with two instances**, not two ports (Suggested). For a fully local run, both can be the same daemon. In tests, both are a `FakeDockerService`, so a test can check which one an operation went to. There is no separate registry service: registry operations are methods on `DockerService` (Suggested).

The construction of a Docker service doesn't connect or authenticate, so a dry run pays nothing for it. `main` builds everything up front (Decided).

**Application state and the displayer** (Decided): lower levels call `state.update(...)`, and tests assert on state and on `renderState(state, now)` separately.

**Interrupts** (Suggested): Ctrl+C is turned into two general signals, `windDown` (finish what has started, start nothing new) and `forceQuit` (stop everything now). It is not specific to `run`: any long command reacts in its own way, for example a remeasure would let measurements in progress finish on `windDown`. `FakeInterrupts` has a `press()` method for tests.

### 9.4 The scheduler

**Decided:** it runs each task itself, with **one worker per concurrency slot**. A worker starts its next run only when its current one finishes, and so knows a slot is free because it is the one awaiting. Its dependencies: a clock, a `windDown` signal, an `isBackedUp()` check, and settings (`cacheWarmupMs: 5000`, `backpressurePollMs: 1000`).

**Suggested behaviours:**
- **Prompt-cache grouping.** Iterations of one permutation run close together, and the first gets a few seconds to write the cache before the rest start. The reason given is Anthropic's default cache TTL of 5 minutes, refreshed on each hit.
- **Backpressure.** Committed images waiting to push take up disk, so new runs pause while the upload backlog is above `uploadBacklogCap`.

**The upload queue** (Suggested): a separate queue with its own concurrency limit, with `enqueue`, `backlog` and `drain`. The upload goes through it, not inline, so the run slot is freed at once (Decided).

**Caveats the plan names:**
- `runPermutation` must never throw (above).
- **Workers can sit idle during warm-up.** If the next run belongs to a permutation still warming up, the worker waits rather than skipping to a different permutation. That is simpler but wastes slots. **Open:** whether to pick the next ready run instead.

### 9.5 Ctrl+C in the plan (Suggested)

The plan wants **two** stages:
- **1st Ctrl+C** (`windDown`): running containers are removed and their runs `abandoned` (no commit, no image, no measurement). Runs not yet started never start. **Committed runs carry on**: measurements finish and are saved, and queued uploads are still pushed.
- **2nd Ctrl+C** (`forceQuit`): measurement containers are killed with their results lost, pushes are cancelled, and it exits 130.

Abandoned runs, and runs that never started, are recorded in the run data store with the one status `abandoned` (Decided). The displayer would show "Stopping: 2 uploads left. Ctrl+C again to force quit."

### 9.6 Open questions in the plan

- If a measurement fails, is that a run status, or only a missing metric?
- What goes in `--json`: the final `RunState`, the `RunRecord[]`, or a dedicated shape?
- Where do the logs live: in `Env`, or in the config?
- Whether the scheduler should pick the next ready run during warm-up.

### 9.7 How the code differs from the plan

Most of the plan was built as written: the three levels, the pure `plan`, `ensureImages` taking host and runtime, the scheduler with warm-up and backpressure, the upload queue, the state and the displayer, the two Docker services, and `runPermutation` never throwing. The differences, from sections 1 to 7 and `src/runNext/AGENTS.md`, which has its own "Where it differs from the architecture plan" list:

| Plan | Code |
| --- | --- |
| Two-stage Ctrl+C: `windDown`, then `forceQuit` | **One** signal, `forceQuit`. Ctrl+C removes running containers at once and kills measuring and pushes. There is no stage where committed runs finish measuring and uploading (section 7). The scheduler takes `stop: forceQuit`. |
| Committed runs finish their measurements on the first Ctrl+C | Measuring is cancelled, its results not saved. |
| Measurement functions copied into the postrun container and run there | The instrument's code runs on **your machine**. Only the commands it asks for (`exec`, `readFile`, `glob`) run in the container, through a shell session (section 4.2). |
| The runtime machine connects to Postgres | Thunderjar's own process, on your machine, writes to the store. I found no code where the runtime writes to it. The store is SQLite or Postgres, chosen in the config (section 5.2). |
| Run ID uses the permutation hash | It uses the **first 8 characters** of it. |
| `plan(config, { concurrency })` | Also takes the execution ID, which `runTestCase` makes with `random.ulid()`. |
| `concurrency` etc. from `deps.env` | From `RunSettings`, passed as `deps.settings`, not on `Env`. |
| `Dependencies` has `logger` | No `logger`: modules call `moduleLogger` (as the rest of `src/` does). |
| `ensureImages(manifest, deps)` and `runManifest(manifest, deps)` | Both also take the `TestCaseConfig`. The manifest is data only, so that `--dry-run --json` can print it, and the Dockerfiles and functions stay in the config. |
| The manifest holds each parameter's apply function text | `PlannedParameter` has no apply source: parameters aren't loaded that way yet. |
| Displayer polls every second | Same (`POLL_MS = 1000`). |
| `--json` content is open | It prints the whole run state, `state.get().run`, from `displayer.stop()`. |
| Log location is open | Resolved in `program.ts`: `--log-file`, or a new file in `.thunderjar/logs/`. |
| Measurement failure: run status or a missing metric? (open) | A **per-measure** outcome, `erroredWhileMeasuring`. The run keeps its outcome, and gets an error string if the measuring as a whole failed (section 4.2). |
| Prerun image reuse | Beyond the plan: images are named by `imageHash`, and permutations that share one build it once (section 2). |
| Tracing | Not in the plan: the code has a `tracer` service sending spans to Honeycomb when a key is set. |

### 9.8 Caveats

- **The plan is a snapshot.** It reads as session notes, and I can't date it. Where it and the code disagree, the code is the current behaviour. `src/runNext/AGENTS.md` is the maintained list of differences, and my table adds the Ctrl+C, measurement and store differences, which that file covers only partly.
- **Not read.** I did not read `interrupts.md`, so its detail on the interrupts service is not summarised beyond what the plan says. I read the plan in full, and compared it with code I had read for sections 1 to 8.
- **The "what the code does" column is from reading, not running.**

