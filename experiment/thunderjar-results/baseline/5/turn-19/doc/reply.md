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

- **Run data store** (`src/services/RunDataStore/RunDataStore.ts`). Which one is used comes from the config's required `runDataStore`: a local SQLite file or Postgres (see Configuration below). It has three tables (prefixed `thunderjar_` in Postgres):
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

## Configuration

There are three places configuration comes from: `.thunderjar/thunderjar.config.ts` (project-wide), the test case file (per experiment), and the environment and command line (per invocation). Secrets only ever travel as environment variable *names*, never values.

### `thunderjar.config.ts`

The file default-exports `declareConfig({...})` (`src/api/declarations.ts`). `loadProjectConfig` (`src/config/projectConfig.ts`) validates it, and every problem is reported at once as a `ConfigError`. `thunderjar init` scaffolds one. The config is loaded in several places rather than once: `src/cli/index.ts` reads it early to pick the Docker command, `resolveTestCase` reads it for the run, and `openStore` reads it to open the store.

| Field | Required | What it does |
| --- | --- | --- |
| `imageStore` | Yes: `null` or `{ repository, deleteCommand? }` | `null` keeps images in the Docker daemon where they are built. A repository such as `"ghcr.io/acme/thunderjar-images"` (no tag) makes `run` push every prerun and postrun image there and check `docker login` for its registry in preflight. `deleteCommand` is a program and arguments that `purge image` runs with the image reference appended, for registries that can't delete through the standard API. |
| `runDataStore` | Yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See the next subsection. |
| `build` | No | Options for prerun image builds: `secrets: [{ id, env }]`, each passed as `docker build --secret id=…,env=…` and checked as set in preflight; `ssh: true` to forward the SSH agent, for example to clone a private repository; `concurrency`, how many images build at once (default 1). |
| `runtime` | No | Where containers run, as `{ command, concurrency?, beforeExecution?, afterExecution? }`. Without it, the local Docker daemon is used. |

**`runtime`** in more detail:
- `command` is a program and arguments put in front of every `docker` subcommand, for example `["docker", "--context", "cloud"]`. Both `run` and `build` go through it. Because the remote daemon can't see images built on this machine, `runtime` **requires an `imageStore`**: the runtime pulls what it runs from there.
- `concurrency` is how many containers run at once (default 1). It is overridden by `THUNDERJAR_CONCURRENCY`, which is overridden by `--concurrency`.
- `beforeExecution` and `afterExecution` are commands run once per execution, around everything except a dry run. `afterExecution` runs however the execution ends. Each gets `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` (the resolved value) and `THUNDERJAR_CONTAINERS` (the number of runs) added to its environment. `beforeRun` and `afterRun` are the old names and still work, with a warning.
- `runner` was removed, and giving it is an error.

**Because a config file is TypeScript, it can compute values.** This repository's own config (`.thunderjar/thunderjar.config.ts`) switches on `THUNDERJAR_REMOTE=1` between "everything local" and "Fly.io machine, ghcr images, Supabase Postgres", and sizes concurrency from `FLYIO_INSTANCE_SIZE × CONCURRENCY_RATIO`. Those variables belong to this repo's config, not to Thunderjar itself. The Thunderjar core reads none of them.

**Per-test-case settings** live in the test case file, not the config: `iterations`, `env` (non-secret variables, given with values; recorded, kept in the postrun image, and not part of any hash) and `secretEnv` (names, passed by name and scrubbed from the postrun image). A harness's `requiredEnv` and a base image's `runOptions` are the equivalents on those parameters.

### Where run data is stored

The run data store is the one required choice with no default, because the config requires `runDataStore`. A project made by `init` gets SQLite at `./.thunderjar/.data/runs.sqlite`. `run` (and every other command that reads results) opens the store through `openStore` (`src/cli/dataDir.ts`) in this order:

1. **`--data-dir <dir>`**: a SQLite file `<dir>/runs.sqlite`, whatever the config says. Resolved against the current directory.
2. **The config's `runDataStore`**:
   - **SQLite**: the `path` is relative to the project folder (the parent of `.thunderjar/`) unless absolute. The file and its folder are created on the first write. Reading a store that doesn't exist yet gives no rows and never creates the file. `.thunderjar/.data/` is gitignored by the scaffold.
   - **Postgres**: the connection URL is read from the environment variable named in `urlEnv` (the URL itself is never in the config, and never printed). If it's unset, the command fails and suggests `--data-dir`.

The store is opened lazily, on first use, so a command that never touches it never fails on it. `preflight` calls `runStore.check()` before anything is built.

**Postgres specifics** (`src/services/RunDataStore/`):
- Tables are named `thunderjar_executions`, `thunderjar_container_runs`, `thunderjar_execution_summaries` and `thunderjar_migrations`, in `schema` (default `thunderjar`). The SQLite tables are the same, without the prefix.
- `run` only reads and writes rows. It never creates or alters tables. `thunderjar db migrate` (alias `db setup`) does that, with a separate, more privileged URL from the variable named by `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). If the tables are missing or behind, `run` stops in preflight and tells you to run `db migrate`.
- Each query is retried twice (after 500 ms and 2 s), since every write is an upsert and a dropped pooled connection shouldn't fail an execution after the agents have run.
- A second schema, `<schema>_viewer`, holds read-only views for a browser page to read straight from Supabase (`view --supabase`). Nothing can read it until someone grants access by hand.

**Records:** each record is stored as a JSON document, keyed by execution ID, or by execution, permutation and iteration. An execution moves from `running` to `complete` or `failed`. A container run is written once after commit and again after measuring, replacing the first. Remeasuring keeps the earlier results in `earlierResults`.

**Other places data is written:**
- Docker images, in the daemon or the image store (the postrun image is the record of what the agent left).
- The diagnostic log, `.thunderjar/logs/<timestamp>-<command>.log` (gitignored), or `--log-file`. `--log-level` takes `silent`, `fatal`, `error`, `warn`, `info` (default), `debug` or `trace`, and `-v` means `debug`.
- Optional Honeycomb trace spans, if a key is set.

### Environment variables

Thunderjar copies `Bun.env` at startup into its `Env` service, and some code reads `Bun.env` directly. Bun also loads a `.env` file from the working directory, so any variable below can live there. Empty counts as unset for the secret and required-variable checks.

**Read by Thunderjar itself**

| Variable | Effect | Default |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | Containers running at once. `--concurrency` wins over it, and it wins over `runtime.concurrency`. A whole number of at least 1. | `runtime.concurrency`, or 1 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. At least 1. | 2 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more than this many committed images are waiting to upload. At least 0. | 4 |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run goes alone, to write the prompt cache, before its other iterations start. At least 0. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long to wait for a container to print its start marker before giving up on it (`notStarted`). It isn't counted in the agent's timeout. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | How long the postrun secret search may take. | 120 |
| `THUNDERJAR_DOCKER` | The Docker binary, for the host's Docker and for the runtime's when the config gives no `runtime`. A `runtime.command` replaces it for container work. | `docker` |
| `THUNDERJAR_LOG_FILE` | Same as `--log-file`. Empty means no file. | `.thunderjar/logs/…` |
| `THUNDERJAR_LOG_LEVEL` | Same as `--log-level`. | `info` |
| `HONEYCOMB_API_KEY` | Turns tracing on: spans go to the Honeycomb dataset `thunderjar`. Without it tracing is off. | off |
| `HONEYCOMB_API_ENDPOINT` | Overrides where spans are sent. | Honeycomb's |
| `TMPDIR` | Where build contexts and `docker cp` scratch folders are made. | `/tmp` |
| `HOME`, `DOCKER_CONFIG` | Where Docker's login credentials are looked up, for the registry checks. | `~/.docker` |
| `NO_COLOR`, `FORCE_COLOR` | Turn colour off or on. | auto: on in a terminal |

Docker itself also reads its own variables, such as `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_DEFAULT_PLATFORM`. Thunderjar passes its whole environment to every `docker` process. Builds also get `DOCKER_BUILDKIT=1`.

**Named by your config or parameters** (Thunderjar reads the name, you choose it)

| Variable | Named by | Effect |
| --- | --- | --- |
| The `urlEnv` variable, such as `THUNDERJAR_DB_URL` | `postgresStore({ urlEnv })` | Postgres URL for the run data store. Required for a Postgres store. |
| The `adminUrlEnv` variable | `postgresStore({ adminUrlEnv })` | URL with schema-changing rights, for `db migrate` only. Default name `THUNDERJAR_DB_URL_ADMIN`. |
| Each `build.secrets[].env` | `build` in the config | Must be set, or `run` stops in preflight. Mounted in builds as a Docker secret. |
| Each harness `requiredEnv` entry | The harness | Must be set (for `{ oneOf }`, at least one) or `run` stops before building. Passed into the container by name. For `oneOf`, only the first one that is set is passed. |
| Each test case `secretEnv` entry | The test case | Must be set. Passed into the container by name. |

What the built-in harnesses need by default (each can be overridden with `requiredEnv` or `provider`): Claude Code needs one of `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, Copilot needs `COPILOT_GITHUB_TOKEN`, and OpenCode needs `OPENCODE_API_KEY`. With a `provider`, the harness needs that provider's `apiKeyEnv` instead.

**Set by Thunderjar, for the things it runs**

| Variable | Where | Value |
| --- | --- | --- |
| `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` | Runtime hooks' environment | The execution's ID, its resolved concurrency, and the number of runs |
| The test case's `env` | The agent container, and the postrun image | The values given |
| `THUNDERJAR_SUBJECT` | `bunTestFile` measurement tests | The absolute path of the file under test |

**Only for specific commands or this repository**

| Variable | Used by | Effect |
| --- | --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | `view --supabase` | The Supabase project the page reads. Not used by `run`. |
| `THUNDERJAR_POSTGRES_URL` | `src/cli/commands/run/runTestSupport.ts` | Test support only: Postgres integration tests. |
| `THUNDERJAR_REMOTE`, `THUNDERJAR_RUN_DATA`, `THUNDERJAR_IMAGE_REPOSITORY`, `FLYIO_INSTANCE_SIZE`, `CONCURRENCY_RATIO` | This repo's `thunderjar.config.ts` | Remote or local mode, run data in SQLite rather than Postgres, the image repository, and how concurrency is sized on the Fly machine. |
| `FLYIO_TOKEN` (or `FLY_API_TOKEN`), `FLY_APP`, `FLY_ORG`, `FLY_REGION`, `FLY_SLEEP_MINUTES`, `FLY_DESTROY_MINUTES`, `FLY_TIMER_FILE`, `FLY_CLIENT_DIR`, `FLY_CLIENT_POLL_MS`, `FLY_CLIENT_LOG_FILE`, `FLY_CLIENT_PROGRESS` | `.thunderjar/fly-client/` | This repo's Fly.io runtime client, which its remote `runtime.command` points to. Not part of Thunderjar. |

**Precedence where a setting has several sources**
- Concurrency: `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then `runtime.concurrency`, then 1.
- Run data location: `--data-dir`, then the config's `runDataStore`.
- Log file: `--log-file`, then `THUNDERJAR_LOG_FILE`, then the default folder. Log level: `-v`, then `--log-level`, then `THUNDERJAR_LOG_LEVEL`, then `info`.
- Test case fields: a command-line override (`--iterations`, and one flag per overridable field) replaces the test case's own value. The overrides are recorded on the execution.
- A malformed `THUNDERJAR_CONCURRENCY` and the other numeric settings are ignored silently and fall back to the default.

## Remote runtimes

A remote runtime is a Docker daemon that isn't on your machine. You point at it with `runtime.command` in `thunderjar.config.ts`, and Thunderjar keeps working as before. It still runs on your machine and decides everything. Only the Docker work moves. The pipeline (plan, build, run, commit, measure, record) is the same code. Two things change: which daemon each Docker command goes to, and how images reach that daemon.

### Two Docker clients

`src/cli/index.ts` builds two `DockerService` objects:

| Service | Runs Docker via | Used for |
| --- | --- | --- |
| `hostDocker` | `$THUNDERJAR_DOCKER` or `docker`: your machine's own daemon and credentials | Registry login check (`preflight`, `doctor`), and asking the registry whether an image exists (`docker manifest inspect`) |
| `runtimeDocker` | `runtime.command`, for example `["docker", "--context", "cloud"]`, with `pull: "missing"` | Everything else: `imagesIn`, `build`, `pull`, `push`, `run`, `commit`, `kill`, `rm`, `cp`, shell sessions, `system df` |

With no `runtime`, `runtimeDocker` is the same object as `hostDocker` and the local daemon never pulls, since its images are built there. The runtime's command is read from the config before anything else runs (`dockerRuntimeCommand`). A config that fails to load just gives no runtime at that point. The command that needs the config loads it again and reports what's wrong.

### What stays on your machine

- The Thunderjar process: loading and validating the test case, `resolve` functions (they run on the host, in the git repository root), hashing, planning, scheduling, the state display, and writing to the run data store.
- Instrument logic. Only the commands an instrument asks for run on the runtime.
- The build context. It is assembled in a temp folder on your machine and sent to the remote daemon by `docker build`. Build secrets (`build.secrets`) and the SSH agent (`build.ssh`) are the client's: the remote daemon is sent them, so they come from your environment and agent.
- Secrets for containers. `docker run -e NAME` has the `docker` client copy the value from your environment, so it never appears on a command line. The values are never written to a config or log.
- `beforeExecution` and `afterExecution` hooks. They are local processes, for example to start and stop the machine.

### Images: the image store is required

The remote daemon can't see images built on your machine, so a `runtime` **must be paired with an `imageStore`**. The config loader rejects a runtime without one, saying "the runtime pulls the images it runs from it". The registry is the transport for every image, in both directions.

**Prerun images** (`ensureImages`, `runNext/ensureImages/ensureImages.ts`). For each distinct image hash:

1. Ask the runtime what it already has: one `image ls` in the prerun repository and one in the image store's repository.
2. If the runtime already holds the stored reference, do nothing.
3. Otherwise, the **host** asks the registry (`manifest inspect`) whether it has the reference.
   - It does: the **runtime pulls it**. The image was built by an earlier execution, perhaps on another machine.
   - It doesn't, or the registry can't be reached (treated as "not there"): the **runtime builds it** from the context you send, then **pushes it** to the store. The push tags the image as the stored reference on the runtime.
4. Up to `build.concurrency` images are handled at once. Once one fails, no more start.

The runtime's containers always start from the **stored** reference (`runsFrom` in `plan.ts`), not the local name.

**Postrun images.** The run commits on the runtime, so the image exists there under its local name `thunderjar-postrun:<exec>-<perm>-<iter>`. The upload queue pushes it from the runtime's daemon straight to the registry as `<repo>:postrun-e<exec>-h<hash>-i<nn>`, and the run's slot is free as soon as the commit ends. The record stores the **stored reference**, because the local name may only exist on a runtime that has gone.

Measurement and secret-search containers start from the local postrun name, on the same daemon, so nothing needs to be pulled for them.

Later commands may be on a different machine than the run. `remeasure` and `checkout` use a runtime of "this machine's daemon, pulling a postrun image it doesn't have", so they can fetch the recorded reference from the registry. They can't reopen a run whose postrun image was purged.

### Containers

- **Concurrency.** `runtime.concurrency` sets how many containers run at once on the daemon (override with `THUNDERJAR_CONCURRENCY` or `--concurrency`). It also sets the manifest's concurrency, which the `beforeExecution` hook receives, so a hook can size a machine for the execution.
- **Start timeout.** The agent's timeout starts when the start marker line arrives, not when `docker run` is spawned. So a slow remote start, such as pulling an image or waking a machine, isn't charged to the agent. `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600) caps the wait. If the marker never arrives, the run is recorded as `crashed` with `failedToStart`, and a container created too late is swept up when the execution ends.
- **Cleanup.** On Ctrl+C, `removeContainersNamed("<prefix>-run-<execution id>-")` removes the execution's containers on the runtime. Then `afterExecution` runs.
- **Disk.** Before and after, `docker system df` on a remote runtime is written to the log, because nobody else watches its disk. The local daemon isn't checked.

### Measuring over a distance

A `docker exec` on a far-away runtime costs several round trips, about 1.8 s each on Fly from Europe or the US, according to a comment in `src/docker/shellSession.ts`. Measurement contexts avoid this by opening **one shell session per measurement container**: a single `docker run --interactive` whose shell reads framed commands from stdin and writes framed output to stdout (`SESSION_SCRIPT`). Each `exec`, `readFile`, `writeFile` or `glob` is one message down that connection, using only POSIX `sh`, `dd`, `wc` and `cat`. This is also why the container-using measurements of a run share one container: starting one costs far more than the commands inside it.

### Checking the setup: `thunderjar doctor`

`doctor` checks, in order: the config loads; a Postgres run data store is reachable and migrated; Docker has a login for the image store's registry; and, with a runtime, that it can pull from the image store. For that last check it builds a tiny probe image (`FROM scratch` plus one file) locally, pushes it as `<repo>:thunderjar-doctor`, and has the runtime pull it. It stops at the first failure and exits 1 with a reason. A pull failure suggests checking that the runtime can reach the registry and is logged in to it. This matters because the runtime pulls with its **own** credentials, not yours.

### Failure modes worth knowing

| Symptom | Cause |
| --- | --- |
| Config error: "needs an imageStore" | `runtime` given without `imageStore` |
| `ImageStoreLoginError` in preflight | Your `docker login` for the store's registry is missing. This is checked on the host. |
| Pull error while ensuring images | The runtime can't reach the registry or has no login. Your own login doesn't help. Run `doctor`. |
| An image is rebuilt although it was pushed before | The registry couldn't be asked (`inRegistry` returns false when unsure), so it is built and pushed again |
| Run `crashed` with "didn't start" | The container never printed its marker, e.g. the runtime was unreachable, or took over the start timeout |
| `remeasure` or `checkout` can't find a run's image | The postrun image was purged, or never pushed (an upload failed; the execution is then `failed`) |

### Example: this repository's Fly.io runtime

The Thunderjar core knows nothing about Fly. `.thunderjar/thunderjar.config.ts` (when `THUNDERJAR_REMOTE=1`) sets `runtime.command` to `["bun", "./.thunderjar/fly-client/index.ts", "docker"]`, so every Docker command goes through that script. It is a client for one Fly machine:

- **`docker <args…>`**: starts the machine (creating it from a recipe if missing), opens a shared SSH connection to the machine's Docker daemon, forwards the command with stdin, output and exit code passed through, and resets an idle timer when it exits. The connection uses a certificate from `fly ssh issue` and is kept open in the background with OpenSSH's ControlMaster, so each command takes under a second instead of about ten.
- **Idle management.** A detached `watch` process stops the machine after `FLY_SLEEP_MINUTES` and destroys it and its volume after `FLY_DESTROY_MINUTES`, but only when idle: no running containers and no `docker` command in flight. A watchdog on the machine itself stops it as a backstop if the client has gone, for example a closed laptop.
- **Sizing.** `FLYIO_INSTANCE_SIZE` sets the CPUs, and the config sets `concurrency` to that times `CONCURRENCY_RATIO`.
- It needs `fly` and `ssh` installed, `FLYIO_TOKEN`, and a `docker login ghcr.io` that can push, since images go through ghcr.

Anything that speaks Docker's CLI works the same way: a plain `docker --context <name>` to an SSH or TCP host needs no client script. The Fly client exists to create and stop its machine on demand.

## Pressing Ctrl+C mid-run

Only `run` handles Ctrl+C. Every level of `runNext` watches one shared abort signal and reacts for itself. There is no graceful wind-down: the first Ctrl+C is a **force quit**.

### The mechanism

- `src/services/Interrupts/Interrupts.ts` wraps the process's `SIGINT` and `SIGTERM` into one `AbortSignal`, `forceQuit`. Its `reason` is the first signal that arrived. A second signal does nothing, because aborting a signal that is already aborted is a no-op.
- It is **off by default.** A `SIGINT` listener replaces Node/Bun's default "exit on Ctrl+C", so only a command that cleans up as it quits may listen. `runCommand` calls `interrupts.listen()` when it starts and the returned stop function in its `finally`. Every other command (`show`, `remeasure`, `purge`, ...) keeps the default and dies at once.
- Exit codes: **130** for Ctrl+C, **143** for SIGTERM. `run.ts` calls `process.exit(code)` for any code of 128 or more, so whatever is still waiting is left behind rather than awaited.
- The terminal sends Ctrl+C to the whole process group, so the `docker` child processes (a build, a pull, a push, a `docker run` client) get `SIGINT` too, in addition to what Thunderjar does below.

### What happens, in order

1. **Level 1 (`runCommand`).** Its listener fires first, because it registered first.
   - It sets the state to `stopping` with the error `Interrupted (SIGINT)`. The display adds a yellow "Force quitting." line.
   - If there's no manifest yet (still loading or in preflight), or it's a `--dry-run`, it resolves with the exit code at once. Nothing has been started that needs undoing.
   - Otherwise it prints `Interrupted (SIGINT): stopping execution <id>'s containers.` to stderr and runs `removeContainersNamed("<prefix>-run-<execution id>-")` on the runtime. That removes every container of the execution, running or stopped, including measurement and secret-search containers (their names start with the same prefix). It then runs the runtime's `afterExecution` hook, once (a per-manifest guard stops level 2's `finally` from running it again). A failure in that hook is printed to stderr. Finally it resolves with the exit code.
   - `runCommand` is waiting on `Promise.race([the execution, the interrupt])`. The interrupt wins, so **it returns without waiting for the execution to unwind**. Its `finally` still stops the displayer (the last frame, or the JSON with `--json`) and flushes traces.
2. **Everything else reacts to the same signal at the same time**, per the table.

| Where the run is | What happens |
| --- | --- |
| Preparing images | A build, pull or push that hasn't started is `skipped`. One already in progress is stopped by the terminal's `SIGINT` to its `docker` process. |
| Queued, waiting for a worker or for upload backlog | The scheduler's waits wake up and no run starts. Each such run is recorded as `abandoned` with `abandoned: "beforeStart"`, no container, no image. |
| Agent running | `runPermutation` removes its container, which ends `docker run`. The run is recorded as `abandoned` with `abandoned: "running"`: no commit, no postrun image, no measures, exit code `null`. |
| Agent just finished, not yet committed | If the signal has arrived by the time the agent returns, the run is `abandoned` as above. If it arrives after that check, the run carries on to collect and commit. But level 1 is removing every container of the execution at the same moment, so the collect or commit will probably fail and the run is recorded as `crashed` with the Docker error. |
| Committed, measuring | The measurement containers (`<container>-measure-*`) are removed. The measures are not saved. The run stays `completed` with the error "Measuring it was cancelled: Thunderjar was force quit", and its record has the earlier empty `result`. |
| Committed, waiting in the upload queue | Nothing waiting starts a push. Each is a failure with the reason "cancelled: Thunderjar was force quit". |
| Committed, being pushed | The push client is killed with the signal. The daemon cancels a push whose client goes. The image is a failure with the same reason. |

3. **Level 3 (`runManifest`)**, if it gets to run its `finally`, removes any container that started too late, logs disk use, and records the execution as `failed` (the status is `complete` only if `forceQuit` never aborted), then saves the summary.

### What's left behind

- **Images.** Prerun images already built stay in the daemon and are reused by the next run. Postrun images already committed stay too, under their local names. Nothing is deleted. A build killed mid-way leaves nothing tagged. `thunderjar purge` is how you remove them.
- **Containers.** Removed on the runtime, by name prefix, so that includes any the runtime created late.
- **The run data store.** Abandoned runs are recorded, and show in `show` as "abandoned before it started" or "abandoned". They have no postrun image, so `remeasure` and `checkout` skip them (`never started` or `abandoned: no postrun image`).
- **A committed run whose push was cancelled** is a trap. Its record, written at commit time, names the **stored registry reference**, which now doesn't exist in the registry. The image exists only on the runtime, under its local name. `remeasure` and `checkout` on another machine can't pull it. On the same daemon they would need the local name, which the record doesn't hold.
- **Runtime hooks.** `afterExecution` runs, so a remote machine started by `beforeExecution` is released.

### Things the code doesn't guarantee

These come from reading the code. I haven't tested them against a real run.

- **Whether the unwinding is recorded.** Level 1 returns without waiting, and `run.ts` then calls `process.exit`. Level 2 and 3 keep unwinding in the background: they write the `abandoned` records, the `failed` execution status, and the final summary. Whether those writes finish before the process exits depends on timing. The test suite checks what level 1 does (exit code, containers removed, state), and has cases for runs abandoned while waiting and while the agent runs. It doesn't check that the store always ends up consistent after a real exit. Plan on an execution possibly being left as `running`, or with some runs unrecorded, after a Ctrl+C.
- **Ctrl+C during setup.** If it arrives while the config is loading or preflight is running, level 1 resolves the exit code at once, but setup itself isn't interrupted. When setup finishes, the execution starts to run, and the already-resolved interrupt wins the race. It is possible for `beforeExecution` to start in that moment and for `afterExecution` not to run before the process exits. This is a narrow window, and I haven't reproduced it.
- **A second Ctrl+C.** While the handler is active, it is swallowed, and while containers are being removed nothing speeds that up. After `runCommand`'s `finally` runs `unlisten`, the default behaviour returns, so a Ctrl+C during the last flush (the trace upload) kills the process immediately.

## Roadmap

This summarises `project-md/roadmap.md`, limited to the `run` command, the CLI and measurements. It's a loose, undated notes file, not a committed plan, and the code is already ahead of it in places. The "In the code today" column is what I found by searching `src/`. It is a quick check, not a review.

The file marks items with emoji (‼️, 🍳, 😴, 👐, 🪖) but defines no legend anywhere in the repo, so I haven't tried to interpret them. Where an item carries one, I've kept it next to the item.

### The `run` command

| Roadmap item | Marks | In the code today |
| --- | --- | --- |
| `--max-cost`: stop starting new iterations once a spend limit is reached | 😴 🍳 | Not found. The scheduler stops starting runs only for Ctrl+C and upload backlog. |
| Spend cap: stop an execution past a token cost limit (under "general") | 😴 🪖 | Not found. Token costs are collected per run but nothing acts on them. |
| Rerun only the failed iterations of an execution | 😴 🍳 | Not found. `run` always plans a new execution with a new ID. |
| Show image build status in the table (issue #157) | ‼️ 🍳 | Partly there: the run state tracks each prerun image's status (`checking`, `building`, `pulling`, `pushing`, `ready`, `failed`, `skipped`), and the renderer reads it. I didn't check how it looks in the table. |
| Arbitrary test case runs, such as `thunderjar run the-test-case --harness-model="claude-code/haiku,opencode/haiku"` | none | Partly there: the override flags replace a test case's own values, such as `--iterations`, with one flag per overridable field. I didn't check whether `--harness-model` is among them. |
| Graceful run abort: after Ctrl+C, still save whatever images it already had | none | Not as described. See "Pressing Ctrl+C mid-run": a force quit abandons uncommitted runs, and committed but not yet uploaded images aren't pushed. |
| Network policy for run containers | 👐 🪖 | Not found. The only `--network none` is the secret-search container. |

### The CLI

| Roadmap item | Marks | In the code today |
| --- | --- | --- |
| `checkout`: take a run's saved postrun image and open it, for investigation | none | Built (`src/cli/commands/checkout/`). It puts a run's end state in a local branch. |
| `remeasure`: apply current measurements to past postrun images | 👐 🍳, "planned, not built" | Built (`src/cli/commands/remeasure/`), so that roadmap note is out of date. |
| `restore`: a run's end state as a local branch, with a note that `restore` is a poor name | 👐 🍳, "planned, not built" | This looks like what `checkout` became. |
| Purging: prerun and postrun images from the local and container store; capture refs from local and remote | none | A `purge` command exists, with a capture variant. I didn't check that it covers every case listed. |
| Remove `--local`, and use an environment variable with multiple configurations instead | none | There is no `--local` flag in `src/`. The repo's own config switches on `THUNDERJAR_REMOTE`, which is the approach described. |

Adjacent items under "Remote runs" and "Tooling" that touch `run`:
- Remote speed: pushing is often the bottleneck. The proposed fix is to turn the permutation list into a manifest that decides when things run, so that not every postrun image pushes at once. The code has since gained a manifest (`plan`), and the upload queue with its concurrency and backlog cap staggers pushes, so part of this has landed.
- Use subscriptions to do runs.
- Batch runs: schedule several test cases in one batch.
- Real agent tests for Codex, Copilot and OpenCode (👐 🍳).

### Measurements

The roadmap lists four instrument ideas under "Measurement instruments":

| Idea | In the code today |
| --- | --- |
| Skill invoked: detect whether a skill was invoked, with per-harness configuration | Built. The `skillInvoked` instrument calls each harness's `collectSkillsInvoked`, which is the per-harness part. |
| Tool call: same | Built. The `toolCalled` instrument uses each harness's `collectToolCalls`. |
| Conversation contains: search the agent's session logs for certain text | Not found as an instrument. `replyMatches` only searches the agent's final reply. |
| Commits: list every commit and allow easy assessment of each, for example checking a red-green TDD run, where commit 1 should touch only the test and commit 2 only the code | Built. The `commits` instrument exists, and a `filesChanged` instrument is there too. The TDD tasks in `.thunderjar` use `commitMarkers` and `commitTests` measurements. |

Related items:
- **Documentation for writing measurements** (‼️ 🍳, under Documentation): a guide covering "instrument → metrics → stat". The measurements section above describes that chain from the code.
- **Helper functions:** ship `codex`, `copilot` and `opencode` helpers like `claudeCode`, because their reply and token-cost parsing "currently lives in project files" (‼️ 🍳). The repo already has `src/helpers/harness/{claudeCode,copilot,opencode}`, so this may be done. I didn't compare them for parity.
- **Parameter helpers:** `codeStateAtTagOrBranch`, `codeStateAtCommit`, `promptSetAtTagOrBranch` and `promptSetAtCommit`. `codeStateGitCheckout` covers the code-state ones, taking a commit, branch or tag. I found no prompt-set equivalent.
- **Task `dependsOn` code states:** reject test cases that pair a task with any other code state (😴 🍳). Not found.
- **MCP calls:** a fake MCP server that records what was called and with what (😴 🪖). Not found.

### Elsewhere on the roadmap

Not asked for, but listed so you know what else is in the file: documentation (a README, getting started, installing the `tj` skills, a security disclosure, guides on tweaking skill descriptions and comparing models), new skills (`tj-interpret-results`, `tj-iterate`, `tj-remote-setup`), reworking quick-capture to use the capture mechanism of `tj-oneshot`, and browser-view additions (agent transcript, code diff, final output). The README item says there is none, so the npm and GitHub pages are blank.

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
