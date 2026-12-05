# How a Thunderjar run works

Architecture guide, written from the code in this repo. This version has the overview. Later sections can go deeper.

`thunderjar run <test case>` loads a test case from `.thunderjar/`, builds one Docker image per distinct configuration, runs the agent in a container from each image, commits the container as a new image, scores that image with the task's measurements, and writes the results to the run data store.

## Terms

| Term | Meaning |
| --- | --- |
| Test case | `.thunderjar/test-cases/<name>.ts`. It lists values for five axes (base image, code state, prompt set, harness/model pair, initial prompt), plus one task and an iteration count. |
| Permutation | One combination of the five axes. The test case expands to the cross product (`expandPermutations`, `src/config/permutations.ts:44`). |
| Execution | One `thunderjar run`. It gets a new ULID. |
| Container run | One iteration of one permutation, in its own container. The code uses `PlannedRun` and `runPermutation` for it. |
| Prerun image | The image a permutation starts from: code, prompts, agent and prompt are all baked in. It is shared by every permutation and execution with the same image hash. |
| Postrun image | The prerun image plus whatever the agent left on disk, committed after the run. |

## The path, end to end

```mermaid
flowchart TD
  A["cli/index.ts: build services"] --> B["cli/program.ts + commands/run/run.ts: parse args"]
  B --> C["L1 runCommand: resolve test case, preflight"]
  C --> D["L2 runTestCase: plan, hooks, ensureImages"]
  D --> E["L3 runManifest: record execution, schedule"]
  E --> F["runPermutation x N: agent, collect, commit, record"]
  F --> G["measure postrun image, record again"]
  F --> H["uploadQueue: push postrun image"]
  G --> I["execution recorded complete or failed"]
  H --> I
```

### 1. Entry and wiring (`src/cli/`)

- `src/cli/index.ts` is the only place services are built: clock, env, Docker (host and runtime), run data store, displayer, tracer, interrupts, and settings from `THUNDERJAR_*` variables. The store is opened lazily.
  - The one exception is `thunderjar capture <hook>`, which skips all of that so a hook that fires twice a turn stays fast.
- `createProgram` (`src/cli/program.ts`) is a Commander program. Its `preAction` hook opens a diagnostic log at `.thunderjar/logs/<timestamp>-run.log`.
- `src/cli/commands/run/run.ts` declares `run` and its flags: `--dry-run`, `--build-only`, `--concurrency`, `--iterations` and the other overrides, `--json`, `--timings`, `--image-prefix` and `--data-dir`. It passes the services on to `runCommand` under different names. It builds none.

The code under `src/runNext/` is what `run` actually executes. It has three levels, and lower levels never print. They write to a state object (`ApplicationState`), and the displayer draws that.

### 2. Level 1: resolve and preflight (`runNext/runCommand/runCommand.ts`)

1. `splitOptions` turns the flags into overrides, a mode (`full`, `dry-run` or `build-only`) and an output format.
2. It starts the displayer, opens a root trace span, and listens for Ctrl+C (`interrupts.listen()`). On Ctrl+C it removes the execution's containers, runs `afterExecution`, and exits 130 (143 for SIGTERM).
3. `resolveTestCase` reads everything the run needs from the project, so nothing below this level reads project files except to build an image:
   - finds the `.thunderjar/` root and loads `thunderjar.config.ts`, warning about deprecated fields;
   - loads and validates the test case, applying overrides;
   - checks that the environment variables the harness and test case need are set;
   - calls `planExecution`, which loads each parameter and hashes every permutation (`execution/hashPermutations.ts`);
   - loads the task's measurements;
   - picks the concurrency: `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then the runtime's, then 1.
4. `preflight` runs unless the mode is `dry-run`. It checks that build secrets are set, that Docker is logged in to the image store's registry, and that the run data store works (`runStore.check()`). The aim is to fail in seconds, not after the agents have run.

### 3. Level 2: plan and build (`runNext/runTestCase/runTestCase.ts`)

1. `plan()` is pure. It builds a `Manifest`: every permutation with its hashes, image names and environment, and every run with its `runId`, container name and postrun image name.
   - `runId` is `<execution id>-<8-char permutation hash>-i<iteration>`.
   - Images and containers are named in `execution/images.ts`: prerun `thunderjar-prerun:<hash8>`, postrun `thunderjar-postrun:<exec>-<perm>-<iter>`.
2. `--dry-run` stops here and shows the manifest.
3. The runtime's `beforeExecution` hook runs. Its `afterExecution` runs in a `finally`, so it runs however the execution ends.
4. `ensureImages` makes sure each distinct prerun image exists in the runtime, at up to the build concurrency at once:
   - already in the runtime: nothing to do;
   - with an image store and the image already in its registry: pull it;
   - otherwise build it, and with an image store, push it.
5. `--build-only` stops here.

How an image is built:

- **The Dockerfile** is the permutation's fragments joined in a fixed order (`execution/prerunDockerfile.ts`). The order is: base image (`FROM`), `WORKDIR /workspace`, code state, prompt set, a `git update-ref refs/thunderjar/start HEAD` tag, harness, initial prompt.
  - The harness fragment installs the agent and writes `/thunderjar/thunderjar-run.sh` and `model.txt`. The initial prompt fragment writes `prompt.txt` and may change `WORKDIR`.
  - The start tag gives measurements a fixed commit to diff against.
- **The build context** is a temporary folder holding the Dockerfile and each parameter's `files/` folder (`execution/prerunBuilds.ts`). It is deleted afterwards.
- **The image hash** covers the rendered fragments and `files/` content, never the parameters' source. Fragments must be deterministic. Anything that changes over time, such as a branch head, goes in a `resolve` step, which is recorded.

### 4. Level 3: schedule (`runNext/runManifest/runManifest.ts`)

1. It records the execution in the store with status `running`.
2. It creates an upload queue and a scheduler (`runNext/scheduler/scheduler.ts`).
3. The scheduler runs `concurrency` workers. Each takes the next run in manifest order, so a permutation's iterations run close together. Three rules apply:
   - A permutation's first run goes alone for `THUNDERJAR_CACHE_WARMUP_MS` (default 5 s) or until it finishes, whichever is sooner. This lets it write the model's prompt cache before the other iterations start.
   - No run starts while the upload backlog is above `THUNDERJAR_UPLOAD_BACKLOG_CAP` (default 4).
   - After Ctrl+C no run starts, and those that never did are recorded as `abandoned`.
4. After every container run is recorded, it saves a summary copy of the execution, so a page reading a shared store can show progress.
5. When all runs finish it waits for the uploads (`uploads.drain()`). It records the execution as `complete`, or `failed` if any run didn't complete, any run hit an error, an upload failed, or it was interrupted.

### 5. One container run (`runNext/runPermutation/runPermutation.ts`)

`runPermutation` never throws. Failures come back as a `RunRecord` with an outcome (`completed`, `crashed`, `timedOut` or `abandoned`).

1. **Agent.** `docker.run` starts a container from the prerun image (the stored one when there is an image store) and runs `timedRun()` (`execution/runScript.ts`). That script:
   - writes `{"startedAt": …}` to `/thunderjar/run.json`;
   - deletes any old result file;
   - prints a start marker, which is when the timeout clock starts;
   - runs `sh /thunderjar/thunderjar-run.sh`, sending its stderr to `/thunderjar/stderr.log`;
   - writes `startedAt`, `finishedAt` and `exitCode` to `run.json`.

   The harness's required environment variables are passed in by name, along with any `env` and `secretEnv` from the test case. If the container never starts, the run is recorded as `crashed` with `failedToStart` and nothing is committed.
2. **Collect.** It reads `run.json`, the harness result file and `stderr.log` from the container. If the agent was killed at the timeout, `run.json` only holds the start, so the finish time is the kill time.
3. **Commit.** `docker.commit` turns the container into the postrun image. This happens even if the agent exited non-zero or timed out, so the leftover files can be inspected.
4. **Secret search.** It searches the postrun image's files for the values of the secret variables the agent was given, and records the paths of any it finds, never the values.
5. **Record.** It builds a `ContainerRunRecord` and writes it to the store. The record holds:
   - the parameters and their hashes, and the harness, version and model;
   - the timing and exit status;
   - the harness result, stderr, the agent's reply and token costs (from the harness's `collectReply` and `collectTokenCosts`);
   - an empty `result: {}`, which measuring fills in.

   The run is now durable. Its outcome comes from `run.json`.
6. **Upload.** With an image store, the postrun image goes onto the upload queue (`runNext/uploadQueue/uploadQueue.ts`). The queue has its own concurrency (`THUNDERJAR_UPLOAD_CONCURRENCY`, default 2), so the run's slot is free at commit time and doesn't wait for the push.
7. **Measure.** This only happens for a `completed` run. A crashed or timed-out run is recorded and uploaded but not measured.
   - `measureContainerRun` (`execution/measure.ts`) takes the task's measurements. Instruments that need the filesystem or a shell share one throwaway container started from the postrun image, so measuring can't change what was committed. Instruments that only read the record (reply, harness result) use a context with no container.
   - The instrument logic runs on the host. Each file read or command goes into the measurement container.
   - An instrument that throws gets an `erroredWhileMeasuring` measure, and the others still run. Each measure holds the instrument, a content hash of the measurement, a timestamp and an outcome.
   - The record is written again, now with `result` filled in.

   If measuring fails as a whole, the run stays `completed` and the reason goes in `error`.
8. The container is always removed in a `finally`.

### 6. Where results end up

- **Run data store** (`src/services/RunDataStore/RunDataStore.ts`). The default is a local SQLite file, or Postgres if the config says so. It has three tables:
  - `executions`: one JSON record per execution;
  - `container_runs`: one per run, keyed by execution, permutation and iteration, replaced each time the run is recorded again;
  - `execution_summaries`: the saved summary.
- **Image store**, if configured: prerun and postrun images pushed to a registry. The record's `postrunImage` names the pushed image, because the local name may only exist on a runtime that is gone.
- **Later commands** read the store: `show`, `view`, `executions`, `remeasure`, `checkout` and `purge`.

## From test case to permutations and prerun images

All of this happens in `hashPermutations` (`src/execution/hashPermutations.ts`), which `planExecution` calls during level 1's `resolveTestCase`. It runs before anything is built, so even `--dry-run` shows real hashes and image names.

### Expanding the matrix

- `expandPermutations` (`src/config/permutations.ts:44`) takes the cross product of the test case's five axes, the last axis varying fastest. The axes are `baseImage`, `codeState`, `promptSet`, `harnessModel` and `initialPrompt`. The `task` is a single value, not an axis.
  - Permutation numbers count from 1 in this order. Each runs `iterations` times.
- A harness/model pair is a string `<harness>/<model ID>`, split at the first `/` (`parsePair`). The model ID may itself contain a `/`.
- Each axis names a declaration file:
  - base image, code state and prompt set: `parameters/<kind>/<name>/index.ts`;
  - harness: `parameters/harnessModels/<harness>/index.ts`;
  - initial prompt: `parameters/tasks/<task>/initial-prompts/<name>.ts`.

### Pipeline

`hashPermutations` works in four passes. Each parameter is loaded, resolved and rendered once, however many permutations use it.

1. **Load.** Each declaration is imported. Problems are collected rather than thrown one at a time.
2. **Resolve.** Every parameter's optional `resolve(config, { exec })` runs first, once, in plan order. `exec` runs a shell command on the host, in the git repository root. Its result must be JSON-shaped.
   - This is how anything that changes over time (a tag, a branch head) enters a build: `resolve` returns the commit, and `applyParameter` writes it into the fragment as text.
   - If any `resolve` fails, nothing is rendered.
3. **Render.** `applyParameter(config, ctx)` returns a Dockerfile fragment (`renderFragment` in `execution/prerunDockerfile.ts`). `ctx` carries `dir` (the parameter's folder inside the build context), `resolved`, and for a harness `version`, `modelId` and `model`.
   - A base image fragment must start with `FROM`.
   - A fragment that names another parameter's folder in the build context is an error.
   - The joined Dockerfile must contain `/thunderjar/thunderjar-run.sh`, or the harness is rejected.
4. **Hash.** See below.

The fragments are joined in this order (`joinFragments`): base image, `WORKDIR /workspace`, code state, prompt set, the start-tag `RUN`, harness, initial prompt.

### What gets hashed

Hashes are of what a parameter outputs, never of its source. Editing a comment in `index.ts` changes nothing.

| Parameter | Its hash covers |
| --- | --- |
| Base image, code state, prompt set | The rendered fragment, its `files/` folder, and for a base image its `runOptions` |
| Harness | The fragment rendered with a placeholder model ID (`<modelId>`) and placeholder model settings, plus `requiredEnv` and its `files/` |
| Initial prompt | The rendered fragment and `timeoutSeconds` |

- `files/` is hashed as a sorted list of `[relative path, SHA-256 of content]`.
  - The `files/` folder's own name and its parameter's name are left out, so renaming keeps the hash.
  - Symlinks are followed, so editing a linked file changes the hash. A dangling link is listed with no content.
- The harness is hashed with placeholders so that the model ID doesn't change the harness's own hash. The real model goes into the permutation hash and the image.

From the parameter hashes come two more hashes, with different jobs:

| Hash | Covers | Used for |
| --- | --- | --- |
| **Parameter hash** (one per axis) | As in the table above | Recorded on every run, so a result says exactly which version of each parameter produced it. `show` prints it beside each parameter. |
| **Permutation hash** | All five parameter hashes, the model ID, and the model's settings if it has any | Identifies a configuration across executions. It goes into `runId` and the stored postrun image tag, and the record's `permutationHash`. It is also the scheduler's key for cache warm-up, and `checkout` uses it to name a run within an execution. |
| **Image hash** | The final Dockerfile text (with the real model ID) and each folder parameter's `files/` hashes | The prerun image tag, `thunderjar-prerun:<first 8 hex>`, or `<repo>:prerun-h<8 hex>` in an image store. |

Details that matter:

- **The model's settings join the permutation hash only when it has some.** A model without settings keeps the hash it had before settings existed.
- **Same image, different permutation.** The image hash ignores everything that doesn't change the build. Two permutations that produce the same Dockerfile and files share one prerun image. `ensureImages` dedupes on the image hash, so it builds or pulls each image once.
- **Same permutation, different image.** This can't happen by accident: the image hash is derived from inputs that are all in the permutation hash. But the harness fragment writes the model ID and the initial prompt writes the prompt, so in practice most permutations that differ in either get their own image.
- **The tag is abbreviated.** Tags use the first 8 hex characters (`abbreviateHash`). Comparisons use the full hash.

### What the hashes are used for

- **Caching.** If `thunderjar-prerun:<hash8>` is already in the runtime, or the image store has it, no build happens. An unchanged configuration reuses its image across executions, and any change that affects the Dockerfile or files produces a new one.
- **Comparing runs.** Runs with the same permutation hash are the same configuration, whichever execution they came from, so their results are comparable. Within one execution, `executionSummary` combines a permutation's iterations (`execution/aggregate.ts`). I didn't find code that groups by hash across executions.
- **Telling which parameter changed.** Compare per-axis parameter hashes between two runs.
- **Identity in names.** Run IDs, container names and stored image tags are built from execution ID, permutation hash and iteration (`execution/images.ts`, `runNext/plan/plan.ts`).
- **Staleness of measures.** Measurements have their own hash: `contentHash`, of the instrument name, the instrument's version, its config and its files (`config/measurements.ts:126`). Each recorded measure stores it. `show` and `aggregate` mark a measure `stale` when it no longer matches the current measurement, which is how `remeasure` knows what needs redoing.

Why `applyParameter` must be deterministic: images are cached by the text it returns. If a fragment fetched a moving tag at build time, the text would stay the same, a stale image would be reused, and the record couldn't say which commit the run started from. `resolve` exists to avoid this, and its result is recorded on each run under the parameter's `resolved` field.

## A single container run

The overview listed the steps of `runPermutation`. This section covers the container itself: what it executes, what is read back, and how it becomes the postrun image. The code is `runNext/runPermutation/runPermutation.ts`, `execution/runScript.ts` and `src/docker/docker.ts`.

### What the container executes

Everything the agent needs is already in the prerun image, so a run adds only timing around it.

**The image's contents** come from the fragments (see the previous section):

| Path | Written by | Holds |
| --- | --- | --- |
| `/workspace` | code state, then prompt set | The code and the prompt files (`AGENTS.md`, skills, ...) |
| `/thunderjar/model.txt` | harness | The model ID |
| `/thunderjar/thunderjar-run.sh` | harness (`writeRunScript`) | The one command that runs the agent |
| `/thunderjar/prompt.txt` | initial prompt (`writePrompt`) | The prompt |

The harness also installs the agent and sets the image's `USER`. The initial prompt may set the final `WORKDIR`, which is where the agent works. For Claude Code, `CLAUDE_CODE_COMMAND` (`helpers/harness/claudeCode/claudeCode.ts`) is `claude -p "$(cat prompt.txt)" --model "$(cat model.txt)" [--effort …] --output-format json --dangerously-skip-permissions > /thunderjar/result.json`.

**The `docker run`** (`runContainer`, `src/docker/docker.ts`):

```
docker run --name <container> --pull <never|missing> \
  -e <harness env, by name> <base image runOptions> \
  -e <test case env, NAME=value> -e <secretEnv, by name> \
  --entrypoint sh <prerun image> -c "<timed script>"
```

- The image's own entrypoint is replaced by `sh -c`.
- Secrets are passed by name, so Docker copies the value from Thunderjar's environment and it never appears on a command line. Only a test case's non-secret `env` is passed with a value.
- `--pull` is `never` on the local daemon and `missing` on a remote runtime, which may need to fetch the image.
- The container's stdout is discarded apart from watching for one marker line.

**The timed script** (`timedRun()`, `execution/runScript.ts`) is a short shell wrapper:

1. Define `now_ms`, which uses `date +%s%3N` and falls back to whole seconds on busybox.
2. Write `{"startedAt": <ms>}` to `/thunderjar/run.json`.
3. `rm -f /thunderjar/result.json`, so any result found afterwards belongs to this run.
4. Print `thunderjar: run script started`.
5. `sh /thunderjar/thunderjar-run.sh 2> /thunderjar/stderr.log`.
6. Write `{"startedAt", "finishedAt", "exitCode"}` to `run.json`.

The wrapper itself always exits 0, because the last command is the `run.json` write. The agent's exit status is recorded in `run.json`, not in `docker run`'s.

**Timeout.** The timeout belongs to the agent, not to Docker's startup. Its clock starts when the marker line arrives on `docker run`'s stdout, not when the process is spawned. A slow remote runtime pulling an image therefore doesn't count against the agent.
- If the marker hasn't arrived within `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600), or `docker run` fails first, the container never started. `runContainer` returns `notStarted` with a reason. Nothing is committed, and the run is recorded as `crashed` with `failedToStart`.
- If the agent is still going after `timeoutSeconds` (from the initial prompt), `docker kill` stops the container, retried three times 2 s apart. If that never works, the `docker run` process is killed instead. The container is left stopped, as if it had finished.

### What gets collected

`runPermutation` reads three files with `docker cp` (`readContainerFile`). A missing file is `undefined`, not an error.

| File | Becomes | Notes |
| --- | --- | --- |
| `/thunderjar/run.json` | `execution`: `startedAt`, `finishedAt`, `exitCode`, `timedOut`, `timeoutSeconds` | `parseExecution` validates it. If the run was killed, `run.json` holds only the start. Then `finishedAt` is the kill time, `exitCode` is `null` and `timedOut` is `true`. A finish time earlier than the start (clock stepped back on a fresh VM) is clamped to the start. An unusable file throws. |
| `/thunderjar/result.json` | `harnessResult`: the agent's raw output text, or `null` | The agent's own output, written by the run script's redirect |
| `/thunderjar/stderr.log` | `harnessStderr` | Only the last 16 KiB is kept (`storedStderr`) |

The outcome comes from `execution` (`outcomeOf`): `timedOut` if killed, `crashed` if the exit code is non-zero, otherwise `completed`.

Two values are derived from `result.json` right away, by functions the harness supplies:
- **`reply`**, the agent's final message, from `harness.collectReply(text)`. Without a result file it is `unavailable`, with the reason "the agent left no result file".
- **`tokenCosts`**, from `harness.collectTokenCosts(text, { version, modelId })`. It is validated, and anything malformed becomes `unavailable: unparseable`. The harness may not report costs at all (`notReported`).

Some data is not collected at run time. Skills invoked and tool calls are read later, by a measurement, from files the agent left in the postrun image, such as Claude Code's transcripts under `~/.claude/projects`. That is why the filesystem must be preserved exactly as the agent left it.

### How the postrun image is made

1. **Commit.** `commitContainer` runs `docker commit` on the stopped container, tagging it `thunderjar-postrun:<execution>-<perm>-<iter>`. This happens for every container that started, whatever the agent's exit status or timeout. Only the container's filesystem changes are saved. Running processes and the container's stdout are not.
2. **Metadata is reset to the prerun image's.** The `docker commit` carries `--change` flags that restore the prerun image's `ENTRYPOINT` and `CMD`. Without them, starting the postrun image would rerun the `sh -c` script.
3. **The environment is scrubbed.** `docker commit` would otherwise save every variable the container was given, including API keys, into the image config, and that config is pushed with the image. `scrubbedEnvChanges` fixes this by rule rather than by list:
   - every variable the prerun image doesn't have is set to the empty string (Docker can't remove a variable from a commit, only set it);
   - every variable the prerun image does have is reset to the prerun image's value;
   - the test case's `env`, which isn't secret, is set to its value, so measurements see it.

   Only variable names are read from the container. Values never leave Docker.
4. **Secret search**, before any push. `searchForSecrets` starts a container from the postrun image and looks through its files for the values of every variable given to the agent by name (harness `requiredEnv` plus `secretEnv`). It records matching file paths in `secretsFound`, never values. If the search can't run, `secretSearchFailed` records why.
5. **Record.** The `ContainerRunRecord` stores the postrun image name: the pushed reference if there is an image store, otherwise the local name.
6. **Afterwards.**
   - **Upload.** The image is pushed asynchronously.
   - **Measure.** Each measurement container starts from the postrun image and is removed afterwards, never committed. So measuring can't alter the image. The agent's secret variables are re-supplied to those containers by name, because the image has them blank.
   - **Cleanup.** The agent's container is removed in a `finally`, whatever happened.

`thunderjar checkout` and `remeasure` rely on this. Because the postrun image is the agent's workspace exactly as left, it can be reopened or re-measured later without re-running the agent.

### Failure cases

| What happened | Committed? | Outcome | Measured? |
| --- | --- | --- | --- |
| Container never started | No | `crashed`, `failedToStart` | No |
| Agent exited non-zero | Yes | `crashed` | No |
| Agent hit the timeout | Yes | `timedOut` | No |
| Docker or the store failed under the run | Depends on when | `crashed`, reason in `error` | No |
| Ctrl+C before commit | No | `abandoned` | No |
| Agent exited 0 | Yes | `completed` | Yes |

## Measurements

A measurement turns a finished run into a value, and a metric turns that value into a score that is combined across iterations. Taking the measurement and scoring it happen at different times, and the code keeps them apart on purpose.

```mermaid
flowchart LR
  D["declaration: instrument + config + metrics"] --> M["measureContainerRun: instrument.evaluate against a context"]
  M --> S[("stored measure: raw value, contentHash, timestamp")]
  S --> SC["scoreOf: metric.score(value)"]
  SC --> AG["aggregatePermutation: stat over iterations"]
  AG --> UI["show / view: the numbers"]
```

### How they're declared

A measurement is one file, `parameters/tasks/<task>/measurements/<name>.ts`. The file name is the measurement's name. It calls `declareMeasurement`:

```ts
export default declareMeasurement({
  instrument: "bunTestFile",
  config: { subject: "**/isPrime.ts", test: "./isPrime.test.ts" },
  metrics: { passRate: { stat: "mean" } },
});
```

- **`instrument`** is one of the built-ins in `src/instruments/instruments.ts`: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged` and `jsAst`.
- **`config`** is that instrument's config, for example a glob, a pattern or a shell command.
- **`metrics`** is required, with at least one entry. Each metric has:
  - `stat`, one statistic across iterations: `rate` and `count` combine booleans; `mean`, `median`, `min`, `max` and `sum` combine numbers;
  - `score`, an optional function from the instrument's value to a number, a boolean or `undefined`;
  - `better`, an optional `"higher"` or `"lower"`.
- A file whose name has a further dot (`isPrime.test.ts`, `isPrime.reference.ts`) is a file that comes with a measurement, not a measurement.

Loading (`checkMeasurements`, `src/config/measurements.ts`) runs at level 1 and fails the run before anything is built if a measurement is wrong. It checks the instrument name, the instrument's own `checkConfig`, and that each metric is well formed. A metric with no `score` falls back to the instrument's `defaultScore`. That default has a kind, boolean or number, and the metric's `stat` must combine that kind. Some instruments have no default (`jsAst`, for one), so each of their metrics needs its own `score`. An old `aggregate` field is rejected with a pointer to `metrics`.

Some instruments bring files along. `bunTestFile`'s `test` is a file in the measurements folder, listed in the instrument's `bundledFiles`. The loader checks it exists and turns it into an absolute host path.

**`contentHash`** identifies what was measured: the SHA-256 of the instrument name, the instrument's `version`, the config, and the hashes of any bundled files. It leaves out the measurement's name and its metrics. This choice decides what is stale and what isn't (see the last subsection).

### Where they execute

Measurements run on the host, but they reach into the run through a `MeasurementContext`. Level 3's `runPermutation` takes them after the commit, and only for a `completed` run.

- **Instrument logic runs on the host process.** `instrument.evaluate(config, ctx)` is ordinary TypeScript in the Thunderjar process. It is unit-testable against a fake context over a folder.
- **Everything it asks of the run runs in a measurement container.** `openMeasurementContext` (`execution/measurementContext.ts`) starts a fresh container from the postrun image, named `<container>-measure-<n>`. It opens one shell session in it, in the image's working directory, which is where the agent worked.
  - Each `ctx.exec`, `readFile`, `writeFile` and `glob` is one command in that session, so on a remote runtime it costs one round trip.
  - `ctx.workdir` is that working directory.
  - Because the container is made from the committed image, whatever a measurement writes (the `bunTestFile` instrument writes its test into `.thunderjar-measure/` and deletes it afterwards) never reaches the postrun image. The container is removed afterwards and never committed.
  - The agent's secret variables are passed to it by name, because the image has them blank.
- **Not every instrument needs the container.** `replyMatches` sets `usesContainer: false` and reads only what was recorded: `ctx.reply`, `ctx.replies` and `ctx.harnessResult`. It gets a context with no container, and calling `exec` or `readFile` on that context throws.
- **Some instruments use the container for harness data.** `skillInvoked` and `toolCalled` call `ctx.skillsInvoked()` and `ctx.toolCalls()`. These run the harness's `collectSkillsInvoked` and `collectToolCalls` inside the container, for example by reading Claude Code's transcripts under `~/.claude/projects`. If the harness has no collector, or it throws, the result is `unavailable`, with a reason.

`measureContainerRun` (`execution/measure.ts`) orchestrates one run's measurements:

- All container-using measurements **share one container**. It is opened for the first and closed after the last. They run one after another in declared order, so what one writes the next can see. Starting a container is much slower than the commands inside it, especially on a remote runtime.
- Measurements that only read the record run **in parallel** with those, each with a context that has no container.
- Each instrument returns one of three outcomes: `measured` with `data`, `skipped` with a reason (for example, no file matched the glob), or `erroredWhileMeasuring`. If an instrument throws, that measurement is recorded as `erroredWhileMeasuring` with the message, and the rest are still taken.
- Failing to open or close a context throws, once the measurements already in progress have settled. `runPermutation` then keeps the run `completed`, sets `error` to "Measuring it failed: …", and leaves `result` as it was.
- Each measure is stored as `{ instrument, contentHash, measuredAt, outcome }`, in the order the measurements are declared.

The run's record is written to the store a second time with `result` filled in. `thunderjar remeasure` calls the same `measureContainerRun`. It takes the record's stored reply and harness result and a container from the stored postrun image, with the harness collectors as they are on disk now. A run that never started, was abandoned, or has had its postrun image purged is skipped.

Ctrl+C while measuring removes the measurement containers (`<container>-measure-*`), and the measures are not saved. Where the record has already been written, the run stays `completed`, with its `error` saying the measuring was cancelled.

### From stored values to the numbers

**The store keeps the instrument's raw value, not a score.** For `bunTestFile` that is `{ passed, total }`. For `shell` it is `{ exitCode, stdout, stdoutTruncated }`. Scoring happens each time results are read, using the metrics as declared *now*. So editing a metric's `score`, `stat` or `better` takes effect on old runs at once, with no re-measure.

The reading pipeline:

1. **Score one value.** `scoreOf(instrument, metric, value)` (`execution/scoreOf.ts`) runs the metric's `score`, or else the instrument's default. Its result is one of:
   - a score: a number, or a boolean of the kind the `stat` combines;
   - `undefined`, meaning *not applicable* (for example, `bunTestFile`'s default score is `undefined` when the test file ran zero tests, so a pass rate doesn't apply);
   - a failure, if `score` throws, or returns something that is not finite or not the right kind.

   Instrument defaults include `fileCreated`, which is true when the glob matched, `shell`, which is true when the exit code is 0, and `bunTestFile`, which is `passed / total`.
2. **Decide whether a run's measure counts.** `aggregatePermutation` (`execution/aggregate.ts`) first checks each run's measure. It is left out entirely, with a recorded reason, if it is missing (`notMeasured`), `skipped`, `erroredWhileMeasuring`, or **`stale`**: its `contentHash` differs from the current measurement's. The run is left out of every metric of that measurement.
3. **Combine across iterations.** The remaining scores of one permutation's iterations go through the metric's statistic: booleans count as 1 and 0, so `rate` is a mean and `count` is a sum. The result is that metric's `value`. It is `undefined` if no iteration contributed.
4. **Nothing is zero-filled.** A run with no usable score is excluded, not counted as 0. Each metric reports `applicable` (scores used), `notApplicable`, and `failed` (iteration and reason). Every excluded run also appears in the permutation's `leftOut` list, with a `why`: `skipped`, `erroredWhileMeasuring`, `notMeasured`, `stale`, `notApplicable` or `scoreFailed`.
5. **Summarise.** `summariseExecution` (`execution/executionSummary.ts`) builds one `PermutationSummary` per permutation in the matrix, including any with no runs. Besides each measurement's aggregated metrics it carries:
   - duration, token and cost spreads (mean, min, max across the runs that reported them);
   - how the agents ended, and the runs that didn't end cleanly, with a hint from stderr or the result file;
   - the runs with no token costs collected, any purged postrun images, and secrets found.

   It also works out which axes vary across the runs and which parameters are shared, which is what lets the output compare configurations.
6. **Display.** `show` prints the summary as a table, or as JSON with `--json`. `show <container run>` instead prints one iteration's stored values and each metric's score. `view` renders the same summary, so the two agree. During a run, `saveSummary` also stores a copy of the summary in the run data store after every recorded container run. It exists for pages that can't score measures themselves, such as one reading Supabase.

### What counts as stale

The `contentHash` controls re-measuring, not re-scoring:

| You change | Effect on old runs |
| --- | --- |
| A metric's `score`, `stat` or `better`, or add or remove a metric | Re-scored at once on the next `show`. No re-measure. |
| The instrument, its `version`, the config, or a bundled file (for example, the test) | Old measures show as `stale` and drop out of the aggregates. Run `thunderjar remeasure`. |
| Rename the measurement file | Its old measures no longer match any declared measurement and are ignored, and the new name shows as `notMeasured`. |
| Delete a measurement | The recorded measure is ignored. |

An instrument's `version` is the version of the *shape of its value*. It is bumped when that shape changes, so a stored value is never read by a score written for a different shape.

## Where the code lives

| Concern | Path |
| --- | --- |
| CLI and wiring | `src/cli/` |
| The run: three levels, scheduler, upload queue | `src/runNext/` |
| Loading and validating test cases and config | `src/config/` |
| Hashing, Dockerfile rendering, image builds, run script, measuring | `src/execution/` |
| Docker, run data store, clock and other injectable services (each with a fake for tests) | `src/services/` |
| Public declaration API that parameters are written against | `src/api/` |
| Harness helpers (Claude Code, Copilot, OpenCode) | `src/helpers/harness/` |
| Built-in measurement instruments | `src/instruments/` |

## Loose ends

- `src/runNext/AGENTS.md` refers to `project-md/human-safe-space/refactor-work/architecture-plan.md`. It is not in this checkout, so I couldn't check the design intent against it.
- `src/runNext/` is the live path. `src/execution/containerRun.ts` has an older `runInContainer` with similar logic. I didn't check whether anything still calls it. I'd confirm that before relying on it.
- I read the code but didn't run a real execution. Everything above comes from reading source.
