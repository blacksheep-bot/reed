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

- **Images are content-addressed.** The image hash is a SHA-256 of the rendered Dockerfile plus the `files/` contents of the folder parameters. Iterations of a permutation share one prerun image, and so do permutations whose Dockerfiles come out identical. Renaming a parameter doesn't change its hash. See section 2.
- **The Dockerfile is assembled in a fixed order** (`joinFragments` in `src/execution/prerunDockerfile.ts`): base image, `WORKDIR /workspace`, code state, prompt set, a tag of the starting commit (`refs/thunderjar/start`), harness, initial prompt. A fragment may only reference its own `files/` folder.
- **Two Docker services.** `hostDocker` is the local daemon and checks the registry. `runtimeDocker` is where builds and containers run: the same as the host unless the project config sets a remote runtime. These are different objects when a runtime is configured.
- **Some code predates `runNext`.** `src/execution/containerRun.ts` still has `runInContainer`, an older equivalent of the agent steps above. `runNext` imports only `parseExecution` from it. `src/store/runDataStore.ts` and `src/services/RunDataStore/` also overlap. Read `runNext` as the source of truth for `run`.
- **Settings live outside the test case.** Concurrency, upload backlog, upload concurrency and cache warm-up come from `THUNDERJAR_*` env vars (`src/cli/index.ts`). The test case itself pins its parameters.

## 2. From test case to permutations and prerun images

This is step 2 of the overview, in detail. The code is `src/config/testCase.ts`, `src/config/permutations.ts`, `src/execution/hashPermutations.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/planExecution.ts` and `src/execution/prerunBuilds.ts`.

### The matrix

A test case (`.thunderjar/test-cases/<name>.ts`) names one `task` and five arrays, the **axes**: `baseImage`, `codeState`, `promptSet`, `harnessModel` and `initialPrompt`. A harness/model entry is a `"<harness>/<model id>"` pair, such as `claude-code-2.1.311/claude-haiku-5-5`.

- `expandPermutations` takes the cross product of the five arrays, with the last axis varying fastest. A permutation is five names. Its number counts from 1 in that order.
- The matrix size is the product of the axis lengths. Total runs are that times `iterations`.
- CLI overrides are applied to the test case first (`loadTestCase(root, name, overrides)`), so they narrow or change the matrix before it's expanded.
- `loadTestCase` checks the declarations on disk, not generated files. It only loads the ones this test case names, so a broken parameter only stops the test cases that use it.

### Building each permutation: load, resolve, render, hash

`hashPermutations` does this in four passes. It takes the declarations from `loadTestCase` and returns one `HashedPermutation` per permutation.

```mermaid
flowchart LR
  L["Load each named declaration, once"] --> R["Resolve: run each parameter's resolve(), once"]
  R --> F["Render each parameter's applyParameter() to a Dockerfile fragment"]
  F --> H["Hash fragments, files/, and extras"]
  H --> D["Join fragments into the Dockerfile, hash it with files for the image hash"]
```

1. **Load.** Each parameter is loaded from its `index.ts`: `parameters/baseImages/<n>`, `codeStates/<n>`, `promptSets/<n>`, `harnessModels/<harness>` and `tasks/<task>/initial-prompts/<n>`. Each is loaded once however many permutations name it. Problems from all of them are collected and thrown together.
2. **Resolve.** If a parameter declares `resolve(config, ctx)`, it runs once per execution, before anything is rendered. This is how something floating, such as a branch's latest commit (`git ls-remote` through `ctx.exec` on the host), becomes a fixed value. The result must be JSON-able. It's handed to `applyParameter` as `ctx.resolved`, and recorded with each run. If any `resolve` throws or returns the wrong shape, nothing is rendered.
3. **Render.** `applyParameter(config, ctx)` returns a Dockerfile fragment string. A fragment gets the folder where its parameter's `files/` land in the build context (`ctx.dir`). The harness fragment also gets `version`, `modelId` and the model's settings.
   - Rendering is checked. The base image fragment must start with `FROM`. A fragment may not name another parameter's folder in the build context. The finished Dockerfile must write `/thunderjar/thunderjar-run.sh`, normally through `writeRunScript`.
   - The Dockerfile order is fixed: base image, `WORKDIR /workspace`, code state, prompt set, the start-commit tag, harness, initial prompt.
4. **Hash.** See the next two subsections.

### What gets hashed

Hashes are of **what a parameter outputs, not its source**. Editing a comment in a declaration changes nothing. Renaming a parameter changes nothing. A `resolve` result affects a hash only through the fragment text it ends up in.

| Hash | Inputs (SHA-256 of JSON) | Not included |
| --- | --- | --- |
| **Parameter hash**: base image, code state, prompt set | rendered fragment; its `files/` folder as sorted `[path, sha256 of content]` pairs; for the base image, also its `runOptions` | the parameter's name and source |
| **Parameter hash**: harness | fragment rendered with a **sample** model ID, `<modelId>`, and sample settings; `requiredEnv`; its `files/` | the real model |
| **Parameter hash**: initial prompt | fragment; `timeoutSeconds` | |
| **Permutation hash** | all five parameter hashes; the real model ID; the model's settings, only if it has some | the iteration |
| **Image hash** | the finished Dockerfile, rendered with the pair's real model; the four folder parameters' `files/` listings | `runOptions`, `requiredEnv`, `timeoutSeconds`, and `resolve` results except through the text |

Details:

- A `files/` folder is walked with symlinks followed, so editing a file a link points to changes the hash. A dangling link hashes as `null`, and a link back to a folder being walked is skipped.
- The harness is hashed once with the sample model, so its **parameter hash is the same across models**. The model reaches the permutation hash through the model ID, and reaches the image hash through the Dockerfile. A model's settings are added to the permutation hash only when it has some, so older permutations keep their old hashes.
- Some things change the permutation but not the image. `runOptions`, `requiredEnv` and `timeoutSeconds` are applied at `docker run` time, not baked into the image. They sit in parameter hashes, so a change to them gives a new permutation hash with the same image hash.
- Some things change the image but not a parameter hash. Only the harness fragment sees the real model ID, so a different model usually gives a different image (`writeModel` writes the model ID into `/thunderjar/model.txt`). Each iteration shares its permutation's image.

### What the hashes are used for

| Hash | Used for | Where |
| --- | --- | --- |
| **Image hash** | Names the prerun image, `<prefix>-prerun:<first 8 hex>`, or `<store>:prerun-h<8 hex>` in the image store. `ensureImages` dedupes on the full hash: permutations with the same image hash share one build, and a hash already in the runtime or store is pulled or reused, never rebuilt. This is why changing nothing means no rebuild, and why a moved branch gives a fresh image: the `resolve` result changes the Dockerfile. | `execution/images.ts`, `runNext/plan`, `runNext/ensureImages` |
| **Permutation hash** | Identifies a permutation's runs across executions. Run IDs are `<executionId>-<8 hex>-i<n>`. It's the key the scheduler uses to group a permutation's iterations for cache warm-up. It's stored in each container run record, and it names the stored post-run image, `postrun-e<execution>-h<8 hex>-i<NN>`. `checkout` run IDs look like `h<8 hex>-i00`. | `runNext/plan`, `runNext/scheduler`, `execution/checkout.ts` |
| **Parameter hashes** | Recorded in each container run, per axis, next to the parameter's name and its `resolve` result. A run records what each parameter was, not just what it was called, so the same name at two different times can be told apart. `show` prints them. | `runPermutation` `containerRunRecord`, `cli/commands/show` |

Local post-run images and containers are named by execution ID, permutation number and iteration, not by hash. Only the stored post-run image tag carries the permutation hash.

Tags carry only the first 8 hex characters of a hash (`abbreviateHash`). Comparisons in the code use the full hash.

A separate hash, the measurement's `contentHash`, is not part of a permutation. It's a SHA-256 of the instrument, its version, its config and its files (`src/config/measurements.ts`). A saved measure whose `contentHash` no longer matches is reported as **stale** by the summary (`src/execution/aggregate.ts`).

### From hashed permutation to image

`planExecution` adds what the Dockerfile doesn't carry to each hashed permutation:

- the env var names the harness needs
- the test case's `env` and `secretEnv`
- the base image's `runOptions`
- the initial prompt's `timeoutSeconds`

`resolveTestCase` runs this once, with a placeholder execution ID, since the ID only names post-run images and `plan` makes those itself.

At build time, `buildPrerunImage` makes a temporary folder and copies each folder parameter's `files/` into it, with `cp -RL`. They go at fixed role paths (`parameters/baseImage`, `parameters/codeState`, `parameters/promptSet`, `parameters/harness`), so the Dockerfile depends on contents and never on a parameter's name. It writes the permutation's Dockerfile there, builds it on the runtime's Docker daemon with the project's build secrets and SSH agent, and removes the folder.

## 3. A single container run

This expands the "inside one container run" part of section 1. The code is `src/runNext/runPermutation/runPermutation.ts` (the orchestration), `src/docker/docker.ts` (`runContainer`, `readContainerFile`, `commitContainer`), `src/execution/runScript.ts` and `src/execution/secretSearch.ts`.

```mermaid
sequenceDiagram
  participant T as Thunderjar
  participant D as Docker (runtime)
  participant C as Agent container
  T->>D: docker run --entrypoint sh prerun-image -c timedRun()
  D->>C: start
  C-->>T: stdout line "thunderjar: run script started"
  Note over T: timeout clock starts here
  C->>C: sh /thunderjar/thunderjar-run.sh (the agent)
  C->>C: write /thunderjar/run.json with the exit code
  C-->>D: stops
  T->>D: docker cp run.json, result.json, stderr.log
  T->>D: docker commit with scrubbed env, into postrun image
  T->>D: docker run search container from postrun image
  T->>D: docker rm agent container
```

### What the container executes

The container starts from the permutation's prerun image. If an image store is configured it's the stored reference, otherwise the local tag. It already holds everything: the workspace from the code state, the instructions from the prompt set, the agent CLI, `/thunderjar/model.txt`, `/thunderjar/prompt.txt` and `/thunderjar/thunderjar-run.sh`. Those three files were written by Dockerfile fragments (`writeModel`, `writePrompt`, `writeRunScript` in `src/api/files.ts`).

Thunderjar runs `docker run --name <container> --pull <never|missing> … --entrypoint sh <image> -c <script>`. The `--pull` value is `never` for the local daemon and `missing` for a remote runtime, which pulls from the image store. `<script>` is `timedRun()`, a small wrapper:

1. `now_ms` is a shell helper that uses `date +%s%3N` and falls back to whole seconds. The wrapper takes the start time and writes `{"startedAt": …}` to `/thunderjar/run.json`.
2. It deletes any old `/thunderjar/result.json`.
3. It prints the **start marker** line, `thunderjar: run script started`, to stdout.
4. It runs `sh /thunderjar/thunderjar-run.sh 2> /thunderjar/stderr.log`.
5. It captures the exit code, then rewrites `run.json` with `startedAt`, `finishedAt` and `exitCode`.

The wrapper itself always exits 0, because its last command is the `echo` that writes `run.json`. **The agent's exit code is therefore read from `run.json`, not from `docker run`.** A non-zero `docker run` means Docker failed.

The run script is whatever the harness's fragment wrote. For Claude Code (`src/helpers/harness/claudeCode/claudeCode.ts`) it is:

```sh
claude -p "$(cat /thunderjar/prompt.txt)" --model "$(cat /thunderjar/model.txt)" [--effort …] \
  --output-format json --dangerously-skip-permissions > /thunderjar/result.json
```

- The harness fragment ends with `USER node`, so the agent runs as that user. It runs in the image's last `WORKDIR`, `/workspace` unless the initial prompt or code state changes it.
- A custom provider adds environment assignments in front, for the base URL and key.
- The result file holds the harness's own output. Which file the agent writes it to, and in what format, is up to the harness. `RESULT_PATH` is the contract.

**Environment and options.** These go on the command line in this order (`runContainer`):

- `-e NAME` for each variable in the harness's `requiredEnv`. Docker copies the value from Thunderjar's own environment, so values never appear in a command line or a log.
- The base image's `runOptions`.
- `-e NAME=value` for the test case's `env`. These aren't secret.
- `-e NAME` for the test case's `secretEnv`.

**Timeout and start-up.** `runContainer` watches the container's stdout only to find the start marker, and discards the rest.

- The **timeout** (`timeoutSeconds`, from the initial prompt) runs from when the marker arrives, not from `docker run`. A slow remote start-up isn't charged to the agent.
- If it's exceeded, `docker kill` is tried 3 times, 2 s apart. If that never works, the local `docker run` process is killed instead. The container is left stopped, like one that finished.
- If the marker never comes within `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600), or `docker run` fails before it, the container is removed and the outcome is `notStarted`. That run is recorded as `crashed` with the reason, and nothing is committed.

### What gets collected

Once the container has stopped, three files are read with `docker cp <container>:<path>`. A missing file reads as `undefined`/`null`, not an error. This happens in the `collect` timing phase, and always before the commit.

| File | Becomes | Notes |
| --- | --- | --- |
| `/thunderjar/run.json` | `execution`: `startedAt`, `finishedAt`, `exitCode`, `timedOut`, `timeoutSeconds` | Validated by `parseExecution`. Times must be epoch milliseconds. A malformed or missing file is a `DockerContainerError`, which makes the run `crashed`. If the run was killed at its timeout, `run.json` only has `startedAt`: `timedOut` is set, `exitCode` is `null`, and `finishedAt` is the kill time. A finish time before the start (clock stepped back) is clamped to the start. |
| `/thunderjar/result.json` | `harnessResult` (stored in full) | Also parsed by the harness's own functions: `collectReply` gives `reply`, and `collectTokenCosts` gives `tokenCosts`. A collector that throws, or returns the wrong shape, gives `unavailable` with a reason (`unparseable`, `notReported`, or `absent` if there's no file). |
| `/thunderjar/stderr.log` | `harnessStderr` | Only the last 16 KiB is kept, cut at a character boundary. When an agent doesn't end cleanly, the tail of this and the result file go to the log. |

The outcome follows from `execution`: `timedOut` gives `timedOut`, a non-zero exit gives `crashed`, and otherwise `completed`.

Not everything is collected now. Skill invocations and tool calls aren't read here. The harness's `collectSkillsInvoked` and `collectToolCalls` run later, as part of measuring, against the postrun image. For Claude Code they read the session transcripts under `~/.claude/projects`.

### How the postrun image is made

The container's filesystem, after the agent has run, is committed with `docker commit` into `<prefix>-postrun:<executionId>-<permutation>-<iteration>`. This is done for every run that started, including crashed and timed-out ones. `commitContainer` doesn't just call `docker commit`, for two reasons.

1. **Entrypoint and command.** The container was started with `--entrypoint sh … -c <script>`, and `docker commit` would save that. It reads the prerun image's `Entrypoint` and `Cmd` with `docker image inspect` and passes them back as `--change ENTRYPOINT …` and `--change CMD …`. So starting the postrun image doesn't run the agent again. A null entrypoint becomes `[""]`, and a null command becomes `["sh"]`.
2. **Environment scrubbing.** `docker commit` would write every variable the container was given, such as an API key, into the image config, and that config is pushed with the image. The `ENV` changes are built by rule (`scrubbedEnvChanges`), from variable names only:
   - Every variable the container has that the prerun image doesn't is blanked with `ENV NAME=`. Docker can't remove a variable from a commit, only set it, so it stays set to the empty string.
   - Every variable the prerun image has gets the image's value back, even if the container was run with another.
   - The test case's `env` is then set to its real value, so the image keeps it.
   - A value with a newline can't be written in an `ENV`, so that case throws, naming the variable but never the value.

The files in the image aren't scrubbed, since the agent could have written a key into a log, a `.env`, a shell history or a session file. So right after the commit, before anything is pushed, a **secret search** runs.

- It starts a short-lived container from the postrun image, as root, with `--network none`.
- That container gets each secret variable by name. Only variables that are set, are at least 12 characters, and have no newline are searched.
- Its shell finds every regular file from `/`, skipping `/proc`, `/sys`, `/dev` and other mounts, and greps for each value with `grep -F`.
- It writes only `NAME<tab>path` lines to `/thunderjar/secret-search.tsv`, ending in `complete`. Values never leave Docker.
- The result is stored on the run as `secretsFound`: for each name, the file count and up to 20 paths. If the search fails or takes longer than `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` (default 120), it's `secretSearchFailed` with a reason. It never fails the run.

The agent container is then removed, in a `finally`, however the run ended. With an image store, the postrun image is also queued for upload under its stored name, `<store>:postrun-e<execution>-h<8 hex>-i<NN>`, and that name is what the record keeps as `postrunImage`. Without a store the record has the local tag, which only exists on the machine that ran it.

### Failure and Ctrl+C

| What happens | Outcome | Committed? | Measured? |
| --- | --- | --- | --- |
| Container never starts | `crashed`, recorded with `failedToStart` | no | no |
| Agent exits non-zero | `crashed` | yes | no |
| Agent hits its timeout | `timedOut` | yes | no |
| Docker or the run data store fails mid-run | `crashed`, with the error | depends where | no |
| Agent finishes cleanly | `completed` | yes | yes |
| Ctrl+C before commit | `abandoned`, container removed | no | no |

The record is written to the store right after the commit, before measuring starts, and again with the measures. So a run that's killed mid-measurement still has its execution data recorded.

## 4. Measurements

The code is `src/config/measurements.ts` (declaring and loading), `src/instruments/` (the instruments), `src/execution/measure.ts` and `src/execution/measurementContext.ts` (taking measures), `src/execution/aggregate.ts`, `scoreOf.ts` and `executionSummary.ts` (turning measures into numbers).

The key design choice is that a run **stores raw measured data, not scores**. Scores and statistics are applied when results are read. That separates three things:

- **taking** a measure: expensive, in a container, once per run
- **scoring** it: cheap, on the host, at read time
- **combining** scores across iterations: also at read time

### How a measurement is declared

A task owns its measurements, one file each: `.thunderjar/parameters/tasks/<task>/measurements/<name>.ts`. The file name is the measurement's name.

```ts
export default declareMeasurement({
  instrument: "shell",
  config: { command: "bun test" },
  metrics: { passes: { stat: "rate" } },
});
```

- `instrument` names one of 11 built-ins: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`. They're registered in `src/instruments/instruments.ts`. `shell` is the escape hatch for anything else.
- `config` is the instrument's own config. Some instruments bring a file with them, such as `bunTestFile`'s `test`. That path is relative to the measurement file, usually under `measurements/tests/`.
- `metrics` is an object of named metrics, at least one. Each has a `stat`, an optional `score` function and an optional `better` (`"higher"` or `"lower"`). A measurement is how to look at a run. A metric is how to turn that look into a number.
- A file in `measurements/` whose name has another dot, such as `foo.test.ts` or `start.helpers.ts`, isn't a measurement. It's a companion file, and the loader skips it.

`loadMeasurements` checks all of this when the test case is resolved, so mistakes fail before anything is built. Every problem is reported together. It checks:

- The instrument is known.
- The instrument's `checkConfig` accepts the config.
- Bundled files exist.
- Metric names are identifiers.
- `stat` is a real statistic and `better` is valid.
- Each metric has a score, which must come from the metric's own `score` or the instrument's **default score**.
- The `stat` matches the kind of score. A default score of kind boolean needs `rate` or `count`, and one of kind number needs `mean`, `median`, `min`, `max` or `sum`.

Each loaded measurement also gets a **content hash**. It's a SHA-256 of the instrument name, the instrument's `version` (the version of the shape of its value), its config, and the hash of each bundled file. It deliberately leaves out the measurement's name and its metrics, so you can change how a measure is scored without invalidating stored data.

### Where measurements actually execute

Execution is split between the host and a container.

| Part | Runs on | Notes |
| --- | --- | --- |
| Instrument's `evaluate()` | **Thunderjar, on the host** | It's ordinary TypeScript, unit-testable against a fake context. |
| `score` functions and statistics | Host | At read time, never in a container. |
| `ctx.exec`, `ctx.readFile`, `ctx.writeFile`, `ctx.glob` | **Measurement container** | The only way an instrument reaches the agent's files. |
| `replyMatches`, which sets `usesContainer: false` | Host only | It reads only the recorded reply. Calling `exec` or `readFile` on its context throws. |

The **measurement container** is a fresh container started from the run's postrun image, so it sees exactly what the agent left. It's named `<agent container>-measure-<n>` and is driven through one shell session. Each `exec` is one command in that session, which saves round trips on a remote runtime. `ctx.workdir` is the image's `WORKDIR`, where the agent worked. The container is never committed, so it's safe to give it the run's secrets, passed by name, and they can't reach an image.

`measureContainerRun` takes a run's measurements like this:

- It splits them into those that need a container and those that don't.
- All container-using measurements share **one** measurement container and run **one after another**, so an instrument that writes files, such as `bunTestFile` writing `.thunderjar-measure/`, can see or disturb what ran before it. It is expected to clean up. The container is removed at the end.
- Record-only measurements run alongside, each against a context over the stored data.
- An instrument that throws gets an `erroredWhileMeasuring` outcome for that measurement alone. If the container itself can't start, the whole measuring step fails. The run stays `completed`, with the reason in its `error`, and no measures are saved.

`ctx` also exposes things recorded about the run, which instruments can read without a container: `harnessResult`, `reply` and `replies`. `skillsInvoked()` and `toolCalls()` are different. They run the harness's `collectSkillsInvoked` and `collectToolCalls` **inside** the measurement container, for example by reading Claude Code's transcripts under `~/.claude/projects`.

Measuring only happens for a run that **completed** (the agent exited 0) and only if the task has measurements. A run that crashed or timed out is committed and recorded, but gets no measures.

Each instrument's `evaluate` returns one of three outcomes, and the measurement is stored as:

```ts
result[name] = { instrument, contentHash, measuredAt, outcome }
// outcome: { outcome: "measured", data } | { outcome: "skipped", reason? } | { outcome: "erroredWhileMeasuring", error: { message } }
```

`skipped` means there was nothing to measure, for example no file matched, or the workspace has no `refs/thunderjar/start` for `commits`. The `data` is the instrument's own value. For `shell` it's `{ exitCode, stdout (capped at 64 KiB), stdoutTruncated }`. For `bunTestFile` it's `{ passed, total }`. For `commits`, it's the list of commits since the start tag.

The record is written to the store with these results as soon as measuring ends.

### From stored measures to the numbers you see

Numbers are computed when you look. `show`, `view` and `show --json` call `summariseExecution` (`src/execution/executionSummary.ts`) over the stored container runs, with the task's measurements **loaded from disk now**. For each permutation, `aggregatePermutation` combines its iterations in three steps.

1. **Decide whether each run has a value for each measurement.** A run is left out of *every* metric of a measurement, and counted with the reason, if:
   - it has no stored measure for it (`notMeasured`, which includes every run that crashed or timed out),
   - the outcome was `skipped`,
   - the outcome was `erroredWhileMeasuring`, or
   - the stored `contentHash` doesn't match the measurement's hash today (`stale`: measured before the measurement or its instrument changed).

2. **Score each remaining value with each metric.** `scoreOf` uses the metric's own `score(value)`, or else the instrument's default. The default for `shell` is whether it exited 0. For `bunTestFile` it's passed divided by total. For `commits` it's the number of commits.
   - `undefined` means *not applicable*. For example `bunTestFile` with no tests scores `undefined`. The run is left out of that metric only.
   - A throw, a non-finite number, or a value of the wrong kind for the `stat` is a *failed* score. It's left out and recorded with the reason.
   - Otherwise it's a boolean or a number.

3. **Combine the scores with the metric's `stat`.** Booleans count as 1 and 0.

   | `stat` | Takes | Result |
   | --- | --- | --- |
   | `rate` | booleans | mean, so the fraction that were true |
   | `count` | booleans | sum, so how many were true |
   | `mean`, `median`, `min`, `max`, `sum` | numbers | as named |

   With no applicable scores the value is `undefined`. Nothing is zero-filled.

Each metric comes out as `{ kind, stat, better?, value, applicable, notApplicable, failed[] }`, and each measurement as `{ measured, metrics }`. A `leftOut` list says which run was dropped, from which measurement or metric, and why.

Things that follow from this:

- **Denominators are measured runs, not iterations.** A `rate` of 1.0 with `applicable: 3` out of 5 iterations means 3 were scored and all passed. The other two (crashed, skipped, stale, and so on) are in `leftOut`, not counted as failures. Check `applicable` and the left-out list before comparing permutations.
- **Changing a metric needs no rerun.** Editing a `score`, `stat` or `better` changes the numbers the next time you run `show` or `view`. A change to the instrument, its config, or a bundled test makes old measures stale until you run `thunderjar remeasure`.
- **Renaming or deleting a measurement** makes its recorded measures ignored, since the task no longer declares them. They aren't deleted.
- **Remeasuring** (`src/execution/remeasure.ts`) starts a new measurement container from the run's postrun image, pulling it if it's only in the image store. It uses the stored `harnessResult` and `reply`, and the harness's collectors as they're on disk now. The new measures become the run's `result`, and the old ones go into `earlierResults`. A run can't be remeasured if it never started, was abandoned, or has a purged postrun image.

### What else is in the table

`show` prints one row per permutation and one column per metric, headed `<measurement>.<metric>` with `↑` or `↓` from `better`. Runs whose agent exited non-zero, timed out or left no result file are listed below it, and so is every left-out run with its reason. The row also has figures that don't come from measurements. Duration, tokens and cost are each a mean, min, max and count (`of`) over the runs that have them, and they come from the run record (`execution` and `tokenCosts`). A run with no collected token costs is left out, never counted as zero.

`runManifest` also saves a copy of the summary (and totals) to the store after each container run is recorded and when the execution ends. It's for pages that read the store directly, such as a Supabase view. That copy was computed with the measurements as declared at the time. `show` and `view` recompute from the raw runs.

## 5. Configuration

Two layers configure a run, and they answer different questions.

- **`thunderjar.config.ts`** is project-wide and says where things live: images, run data, the Docker runtime, and build credentials. It's about the environment a run happens in.
- **The test case** says what to run. Its parameters, `iterations`, `env` and `secretEnv` are covered in section 2. CLI flags such as `--iterations` and `--image-prefix` override or add to those for one execution.

The code is `src/config/projectConfig.ts` (loading and validating), `src/api/declarations.ts` (the types) and `src/cli/dataDir.ts` (opening the store).

### What goes in `thunderjar.config.ts`

The file is `.thunderjar/thunderjar.config.ts`. It's TypeScript with a default export of `declareConfig({...})`, so it can read environment variables or branch on them. This repo's own config does exactly that (see below). `loadProjectConfig` validates every field and reports all the problems together.

| Field | Required | What it is | Default and checks |
| --- | --- | --- | --- |
| `imageStore` | yes | `null` to keep images in the local Docker daemon, or `{ repository, deleteCommand? }` to push images to a registry. | The repository must be a valid Docker name without a tag, such as `ghcr.io/acme/thunderjar-images`. `deleteCommand` is a command `purge image` runs, with the image reference as its last argument, for registries that refuse the standard delete. With a store, `run` checks `docker login` for its registry before building. |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See the next subsection. | `schema` defaults to `thunderjar`, `adminUrlEnv` to `THUNDERJAR_DB_URL_ADMIN`. |
| `runtime` | no | `{ command, concurrency?, beforeExecution?, afterExecution? }`: where builds and containers run, if not the local daemon. | `command` is any `docker`-compatible CLI prefix, such as `["docker", "--context", "cloud"]`. `concurrency` defaults to 1. **It requires `imageStore` to be set**, because the runtime pulls the images it runs from the store. The old `runner` field is rejected, and `beforeRun`/`afterRun` still work but warn that they're renamed `beforeExecution`/`afterExecution`. |
| `build` | no | `{ secrets?, ssh?, concurrency? }`: what prerun builds are given beside their build context. | `secrets` is a list of `{ id, env }`, each passed as `docker build --secret id=…,env=…`. `ssh: true` passes the host's SSH agent. `concurrency` is how many prerun images build at once, default 1. No secrets, no SSH and concurrency 1 if left out. |

Notes on how these take effect:

- **Hooks.** `beforeExecution` and `afterExecution` are commands (an array, not a shell string). Each runs once per execution, around everything except a dry run. Thunderjar sets three variables for them (see the table below). A failing `beforeExecution` stops the execution. `afterExecution` runs however the execution ends, including Ctrl+C, and a failure there is recorded as the execution's error.
- **Build secrets** are read from Thunderjar's environment as Docker builds, and never reach a layer, the run data or a hash. If a variable is unset or empty, `run` stops in preflight, before anything is built.
- **Two Docker services.** The host's own Docker (or `THUNDERJAR_DOCKER`) always handles registry checks. With a `runtime`, everything else goes through `runtime.command`. Without one the two are the same.
- **Concurrency** is chosen in this order: `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then `runtime.concurrency`, then 1. `build.concurrency` is separate and only governs image builds.

**This repo's own config** (`.thunderjar/thunderjar.config.ts`) shows the shape. Without `THUNDERJAR_REMOTE=1`, images stay local, run data goes in a SQLite file and builds run 3 at a time. With it, images go to a `ghcr.io` repository, run data goes to Postgres through `THUNDERJAR_DB_URL`, and the runtime is `bun ./.thunderjar/fly-client/index.ts docker`, a client that starts a Fly.io machine on demand. Concurrency there is `FLYIO_INSTANCE_SIZE × CONCURRENCY_RATIO`, computed in the config file itself.

### Where run data is stored

Run data means the executions, container runs and saved summaries described in sections 1 and 3. It doesn't include the postrun images themselves, which live in Docker or in the image store.

Which store is used is decided in this order (`openStore` in `src/cli/dataDir.ts`):

1. **`--data-dir <dir>`**: a SQLite file named `runs.sqlite` in that folder, ignoring the config.
2. **The config's `runDataStore`**:
   - **SQLite**: `path` is resolved against the project folder (the folder that holds `.thunderjar/`), unless it's absolute. `thunderjar init` scaffolds `./.thunderjar/.data/runs.sqlite`, and `.thunderjar/.gitignore` already ignores `.data/` and `logs/`.
   - **Postgres**: the connection URL is read from the environment variable named by `urlEnv`. The config never contains a credential. If the variable is unset, `run` stops with a message that suggests `--data-dir`.

Details:

- **SQLite** has three tables: `executions`, `container_runs` (keyed by execution, permutation and iteration) and `execution_summaries`. Each row is a JSON record. Reading a missing file gives an empty store and doesn't create it. The first write creates the file and its folder.
- **Postgres** is meant to be shared by many machines. Its tables (`thunderjar_executions`, `thunderjar_container_runs`, `thunderjar_execution_summaries`) sit in `schema` and are created and updated by `thunderjar db migrate`, which uses the URL in `adminUrlEnv`. The URL in `urlEnv` only needs to select, insert and update. The store has a retry setting of 500 ms then 2 s (`retryDelaysMs`). I didn't trace which operations use it.
- `run` calls the store's `check()` in preflight, so an unusable store fails in seconds. The chosen location is shown in the run output.
- The diagnostic log is separate. Each command writes one to `.thunderjar/logs/<timestamp>-<command>.log` unless `--log-file` says otherwise.

### Environment variables that affect a run

Thunderjar reads variables from its own process environment. Bun also loads a `.env` file from the current directory, so values can live there (`.env.template` shows examples). **Names** of secrets are passed into containers with `docker run -e NAME`, so Docker copies the value from this environment and it never appears on a command line.

**Settings Thunderjar reads**

| Variable | Effect | Default |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | Containers running at once. `--concurrency` beats it, and it beats `runtime.concurrency`. Whole number, 1 or more. | the runtime's, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more postrun images than this are waiting to upload. Whole number, 0 or more. | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. Whole number, 1 or more. | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run goes alone, so it can write the prompt cache, before its other iterations start. 0 turns it off. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print its start marker before it's given up on as `notStarted`. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | How long the post-commit secret search may take before it's recorded as failed. | 120 |
| `THUNDERJAR_DOCKER` | The Docker binary used by the host and by the local runtime. | `docker` |
| `THUNDERJAR_LOG_FILE` | Same as `--log-file`: where the diagnostic log goes. An empty value means the default. | `.thunderjar/logs/<time>-run.log` |
| `THUNDERJAR_LOG_LEVEL` | Same as `--log-level`: `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace`. | `info` |
| `HONEYCOMB_API_KEY` | Turns tracing on: spans go to Honeycomb's `thunderjar` dataset. Without it, tracing is a no-op. | off |
| `HONEYCOMB_API_ENDPOINT` | Overrides where spans are sent. | Honeycomb's default |
| `TMPDIR` | Where build contexts and `docker cp` copies are made. | `/tmp` |

The four numeric settings (`THUNDERJAR_CONCURRENCY`, `THUNDERJAR_UPLOAD_*`, `THUNDERJAR_CACHE_WARMUP_MS`) fall back to their defaults **silently** if the value isn't a whole number in range. The two timeout variables accept any positive number and fall back the same way.

**Variables named by config, which Thunderjar reads for you**

| Variable | Named by | Effect |
| --- | --- | --- |
| the harness's `requiredEnv` | the harness declaration | Checked before the run, and passed into each agent container by name. For each `{ oneOf: […] }` the first that's set is passed. Claude Code's default is `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. Copilot's is `COPILOT_GITHUB_TOKEN`, and a harness given a provider uses that provider's key variable, such as `OPENROUTER_API_KEY`. This repo's OpenCode harness needs `OPENROUTER_API_KEY`. |
| the test case's `secretEnv` | the test case | Names passed into each agent container, as above. |
| the test case's `env` | the test case | Not read from the environment: the values are written in the test case and set in each container. The postrun image keeps them. |
| `build.secrets[].env` | `thunderjar.config.ts` | Must be set, or `run` stops in preflight. Read by Docker at build time only. |
| `runDataStore.urlEnv` | `thunderjar.config.ts` | The Postgres URL. Required when the store is Postgres. This repo uses `THUNDERJAR_DB_URL`. |
| `runDataStore.adminUrlEnv` | `thunderjar.config.ts` | Used only by `thunderjar db migrate`. Default `THUNDERJAR_DB_URL_ADMIN`. |

Any variable passed into an agent container by name is blanked in the postrun image, and searched for in its files (section 3).

**Variables Thunderjar sets**

| Variable | Where | Value |
| --- | --- | --- |
| `THUNDERJAR_EXECUTION_ID` | environment of the runtime hooks | the execution's ID |
| `THUNDERJAR_CONCURRENCY` | environment of the runtime hooks | the resolved concurrency (the same name as the setting above, but set rather than read) |
| `THUNDERJAR_CONTAINERS` | environment of the runtime hooks | the number of runs: every iteration of every permutation |
| `THUNDERJAR_SUBJECT` | `bunTestFile`'s command in the measurement container | the absolute path of the subject file under test |

**Read by this repo's own config and Fly client, not by Thunderjar itself.** These only matter if your `thunderjar.config.ts` reads them. They're here because they change how this repo's runs happen.

| Variable | Used by | Effect |
| --- | --- | --- |
| `THUNDERJAR_REMOTE` | `thunderjar.config.ts` | `1` switches to the Fly runtime, the `ghcr.io` image store and Postgres. |
| `THUNDERJAR_RUN_DATA` | `thunderjar.config.ts` | `sqlite`, with remote on, records run data in the local SQLite file instead of Postgres. |
| `THUNDERJAR_IMAGE_REPOSITORY` | `thunderjar.config.ts` | Overrides the image store repository. |
| `FLYIO_INSTANCE_SIZE` | config and Fly client | CPUs of the Fly machine (a whole number). Default 16 in the config. |
| `CONCURRENCY_RATIO` | `thunderjar.config.ts` | Containers per CPU. Concurrency is the CPU count times this. Default 2. |
| `FLYIO_TOKEN`, `FLY_API_TOKEN` | Fly client | The Fly token. `FLY_API_TOKEN` wins if both are set. |
| `FLY_APP`, `FLY_ORG`, `FLY_REGION` | Fly client | The app, org (default `personal`) and region of the machine. |
| `FLY_SLEEP_MINUTES`, `FLY_DESTROY_MINUTES` | Fly client | Idle time before the machine is stopped (default 30) and before it and its volume are destroyed (default 7 days). |
| `FLY_TIMER_FILE`, `FLY_CLIENT_DIR`, `FLY_CLIENT_POLL_MS` | Fly client | Where its idle timer and working files live, and how often it polls (default 3000 ms). |

Docker's own variables, such as `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_DEFAULT_PLATFORM`, apply too, because every Docker command inherits Thunderjar's environment. The repo's `.env.template` sets `DOCKER_DEFAULT_PLATFORM=linux/amd64`.

**Not part of a run.** `THUNDERJAR_CAPTURE`, `THUNDERJAR_CAPTURE_STORE` and `THUNDERJAR_CAPTURE_LOG_LEVEL` configure the `capture` commands. `THUNDERJAR_DOCKER_TESTS`, `THUNDERJAR_AGENT_TESTS`, `THUNDERJAR_FLY_TESTS` and `THUNDERJAR_POSTGRES_URL` only gate or feed the test suite.

## 6. Remote runtimes

A **runtime** is where Docker builds images and runs containers when that isn't your machine's own daemon. You set one with `runtime: { command: [...] }` in `thunderjar.config.ts` (section 5). The code is mostly the same code as for a local run. What changes is which Docker daemon each command is sent to, and where images travel.

### The core idea: orchestration stays local

Thunderjar always runs on your machine, and it only ever **shells out to a Docker CLI**. A runtime is that CLI with a prefix. `command: ["docker", "--context", "cloud"]` means every `docker run …` becomes `docker --context cloud run …`.

Everything else stays on your machine:

- the CLI process, the scheduler and the displayer
- parameter loading, hashing and planning
- the instruments' `evaluate()` and score code
- writing the run data store

The remote daemon only builds, stores, runs and commits images and containers.

Two Docker services are built in `src/cli/index.ts`, and the split is the whole story:

| Service | Built from | Used for |
| --- | --- | --- |
| `hostDocker` | `THUNDERJAR_DOCKER`, or `docker` | `checkLogin` and `inRegistry` only: the registry questions asked from your machine |
| `runtimeDocker` | `runtime.command`, created with `remote: true` | everything else: build, push, pull, run, commit, `cp`, remove, disk usage, measurement sessions |

With no `runtime` configured, `runtimeDocker` *is* `hostDocker`. With one, `remote: true` also sets `--pull missing` on `docker run`, so the runtime fetches an image from the image store if it doesn't have it. A local daemon never pulls, because it built what it runs.

### Why an image store is mandatory

The runtime can't see your local daemon's images, so images have to move through a registry. `loadProjectConfig` therefore **rejects a `runtime` without an `imageStore`**. This is the single biggest difference from a local run.

```mermaid
flowchart LR
  Me["Your machine: Thunderjar and a Docker CLI"] -- "docker commands" --> RT["Runtime daemon"]
  RT -- "push, pull" --> Reg[("Image store (registry)")]
  Me -- "manifest inspect" --> Reg
  Me -- "run data" --> DB[("Run data store")]
```

- **Prerun images** (`ensureImages`). For each image hash:
  - The runtime is asked what it already has (`image ls`).
  - If it has the stored reference, nothing happens.
  - Otherwise your machine asks the registry (`docker manifest inspect`, which is why *your* machine needs a login too). If the image is there, the runtime pulls it.
  - If it isn't there, the runtime builds it (your machine sends the build context, and build secrets are read from your environment) and pushes it. Pushing tags it with the stored reference in the runtime, and containers start from that tag.
  - This is why a second execution, or another machine using the same image store, skips the build entirely: the image hash (section 2) is the tag.
- **Containers** start from the stored reference, not the local tag.
- **Postrun images** are committed on the runtime and pushed from the runtime to the store, in the upload queue (section 3). **They never exist on your machine.** The run record keeps the *stored* name, since the local name might exist only on a runtime that's gone.
- **Registry logins.** The runtime pushes and pulls with *its own* login, set up on the runtime, not by Thunderjar. Your machine's login is only used for `manifest inspect`. `thunderjar doctor` checks the runtime.

### What changes while a container run executes

The steps in section 3 are the same. What differs is the cost and failure mode of each Docker command.

- **Environment values.** `docker run -e NAME` is resolved by the Docker CLI on *your* machine, which reads the value from your environment and sends it to the daemon with the create request. API keys therefore leave your machine for the runtime's daemon. They're still not on any command line, and the same commit-time scrub and secret search apply.
- **Start-up time isn't the agent's.** A slow runtime may take a while to pull an image and start a container. The agent timeout starts at the start marker, not at `docker run`, and a container that never prints it within `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600) is `notStarted`. Local runs have the same logic, but remote start-up is what it's mainly for.
- **Killing.** On a timeout, `docker kill` goes over the same link and is tried 3 times. If it never works, the local `docker` process is killed instead, so the run doesn't hang on an unreachable runtime. After the process exits, its stderr is read for at most 5 more seconds, because a helper process such as `ssh` may hold the pipe open.
- **Collecting files.** `docker cp` runs through the runtime and copies the three small files into a temporary folder on your machine, under `TMPDIR`.
- **Measuring.** Each `docker exec` on a distant runtime costs several round trips (about 1.8 s per command on Fly, according to the comment in `src/docker/shellSession.ts`). So the measurement container runs one long `docker run --interactive` shell, and each command is a framed message over that one connection. This is the "measurement session" from section 4.
- **Secret search and measuring** run on the runtime too, as fresh containers from the postrun image.

### Concurrency and backpressure

- `runtime.concurrency` is how many containers run at once, set to what the runtime's CPU and memory can take. It's overridden by `--concurrency` or `THUNDERJAR_CONCURRENCY`. `build.concurrency` is separate.
- Postrun uploads happen from the runtime, in the background, up to `THUNDERJAR_UPLOAD_CONCURRENCY` at once. New runs wait while the upload backlog is over `THUNDERJAR_UPLOAD_BACKLOG_CAP`. A run's slot is freed at commit time, so a slow registry doesn't hold agents back until the backlog fills.
- Before and after the execution, the runtime's disk use (`docker system df`) is logged, but **only for a remote runtime**, since nobody watches that disk.
- **A discrepancy in the docs.** The description of `build.concurrency` in `src/api/declarations.ts` says `run` starts each iteration as soon as its own prerun image is ready. The code in `runTestCase` awaits `ensureImages` for *all* images before `runManifest` starts any run, so I'd treat that comment as out of date.

### Hooks and Ctrl+C

- **`beforeExecution` / `afterExecution`** are for lifecycle, such as starting and sizing a machine, or stopping it. They get `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`, so a hook can size a runtime to the execution. They run once each, on the local machine.
- **Ctrl+C.** The agent containers on the runtime are found by the execution's container-name prefix (`docker ps --all --filter name=…`) and removed with `docker rm --force`, and `afterExecution` runs. A container the runtime created *after* Thunderjar gave up on it (a slow start) is cleaned up when the execution ends.
- **If your machine disappears** (laptop closed, CI job ended), Thunderjar can't clean up. Containers on the runtime keep running until they finish. Stopping the runtime is then up to the runtime itself, which is what the Fly watchdog below is for.

### The Fly implementation in this repo

Thunderjar knows nothing about Fly. `.thunderjar/fly-client/` is a program that *is* the runtime command: `bun ./.thunderjar/fly-client/index.ts docker` (set in `thunderjar.config.ts` when `THUNDERJAR_REMOTE=1`).

**What it does for each `docker …` command**

1. Finds the Fly machine. If it's missing or stopped, `up` creates or starts it and waits for its Docker daemon.
2. Makes sure one shared SSH connection is open. It uses a certificate from `fly ssh issue`, OpenSSH `ControlMaster`, and a `ProxyCommand` that runs `nc` on the machine through `fly ssh console`. Opening a fresh `fly ssh console` per session took about 10 s, so the connection is shared.
3. Marks this command as in flight, so a long `docker build` doesn't look idle.
4. Runs the **local** `docker -H ssh://<host> <args>`, with stdin, output and exit code passed through. For `build` it adds `--network host`, because build steps can't resolve names on the machine's bridge network: its only DNS server is IPv6.
5. When it exits, however it exits, resets the idle timer. Signals are passed on, and exit codes are reported as 128 plus the signal.

**The machine**

- The recipe (`machine/recipe.json`) is a `performance` machine with 16 CPUs and 32 GB, in region `syd`, with an 80 GB volume mounted at `/var/lib/docker`. That volume keeps images across stops.
- The size follows `FLYIO_INSTANCE_SIZE` (2 GB per CPU), and it's resized only when idle.
- The image is `docker:29-dind` plus a watchdog entrypoint. There's no SSH server of its own: Fly's `hallpass` accepts the certificates and runs `docker system dial-stdio`.
- `up` builds and pushes the machine's image when a file in `machine/` changes, and moves the machine to it once it's idle. Containers get public DNS servers from `daemon.json`.
- Many commands start at once at the beginning of a run, so `up` and the connection setup use file locks. If Fly's API turns a lookup away but the connection is already open, the command carries on.

**Cost control: three layers**

| Layer | Acts when | Does |
| --- | --- | --- |
| Client `watch` (detached, started by `docker`) | `FLY_SLEEP_MINUTES` (30) after the last docker command | stops the machine, only if idle |
| Client `watch` | `FLY_DESTROY_MINUTES` (7 days) after the last command | destroys the machine and its volume, only if idle |
| Watchdog on the machine (`entrypoint.sh`) | `FLY_SLEEP_MINUTES` with no running containers and no SSH sessions | exits, so Fly stops the machine. It never destroys it. |

"Idle" means no running containers *and* no other client process with a docker command in flight. The timer lives in `.thunderjar/.fly` (git-ignored). The watchdog is the backstop for when the client is gone, such as a closed laptop or a finished CI job.

Other commands: `up`, `stop [--force]`, `destroy [--force]`, `status [--json]` and `prune` (removes stopped containers and unused images). Progress shows on `/dev/tty`, because Thunderjar captures stdout, and `FLY_CLIENT_PROGRESS=0` turns it off. Steps and lock waits are logged to `.thunderjar/logs/fly-client.log`.

### Using another runtime

Any command that takes `docker`'s arguments works: `["docker", "--context", "cloud"]`, `["docker", "-H", "ssh://me@build-host"]` or `["podman", "--remote"]`. You need:

- an `imageStore`, and a registry login on the runtime that can push and pull
- a registry login on your own machine that can read manifests
- enough CPU, memory and disk for `concurrency` containers
- optionally, hooks if it needs starting, sizing or stopping

`docs/remote-runtimes/index.md` is currently a `TODO`, so this section and the comments in `declarations.ts` are the only documentation.

## 7. Pressing Ctrl+C mid-run

Short version: Ctrl+C **stops everything at once**. There's no graceful wind-down and no "finish the current runs" mode. Containers are removed, runs that hadn't finished are recorded as abandoned, and the CLI exits 130. The code is `src/services/Interrupts/Interrupts.ts`, `src/runNext/runCommand/runCommand.ts` (the top-level reaction), and the lower levels' own reactions in `runPermutation`, `scheduler`, `uploadQueue`, `ensureImages` and `runManifest`. `src/runNext/AGENTS.md` has a table of the same behaviour.

### How the signal travels

1. **One signal.** `Interrupts` exposes a single `AbortSignal`, `forceQuit`. Its `reason` is `"SIGINT"` or `"SIGTERM"`, and the first signal's reason is kept. SIGTERM is treated exactly like Ctrl+C. There's no second tier, so pressing Ctrl+C again does nothing more (aborting an aborted signal is a no-op).
2. **Listening is scoped.** Installing a SIGINT handler replaces Node's default "exit on Ctrl+C", so only `runCommand` listens, and only while it runs. It calls `interrupts.listen()` at the start and the stop function in `finally`. Other commands keep the default behaviour.
3. **Every level reacts to the signal itself.** Nobody propagates it down by calling functions. Each piece holds the `forceQuit` signal and adds its own abort listener. That keeps the lower levels free of printing and of exit logic.
4. **State, not printing.** The top level sets `stopping: true` and `error: "Interrupted (SIGINT)"` in the run state. The displayer then shows a yellow "Force quitting." line, or the same fields appear in `--json`. It also writes `Interrupted (SIGINT): stopping execution <id>'s containers.` to stderr.

### What happens, by where the run was

| Where it was | What happens | How it's recorded |
| --- | --- | --- |
| Loading the test case, or preflight | Nothing has been planned, so there's nothing to clean up. `runCommand` returns at once. | no execution record |
| `--dry-run` | Returns at once. | none |
| Image build/pull/push not started yet | It doesn't start. | image status `skipped` |
| An image build or push in progress | Not cancelled by Thunderjar. The terminal also sends the signal to the `docker` children, because they share the process group, so they stop anyway (`AGENTS.md`). The Fly client forwards the signal to its Docker command and still resets its idle timer. | the image fails |
| Run waiting for a slot, for the cache warm-up, or for the upload backlog | Workers stop taking runs, and any wait is woken by the abort. | **abandoned**, `abandoned: "beforeStart"`, no container |
| Agent running | Its container is removed (`docker rm --force`), which ends the pending `docker run`. | **abandoned**, `abandoned: "running"`, `exitCode: null`. **No commit, no postrun image, no collected files** |
| Committed, measuring | Its measurement containers are removed (`<container>-measure-*`). Any result already computed is discarded. | stays `completed`, with `error: "Measuring it was cancelled: Thunderjar was force quit"`. No measures are saved. |
| Committed, in the upload queue | Waiting images fail at once, and pushes in progress are cancelled by killing the push client. The daemon cancels a push whose client goes. | the run keeps its outcome. Its `error` says the image wasn't pushed because it was cancelled |

Between those, `runCommand` also does three things itself, in this order:

1. **Removes the execution's containers** by name prefix on the runtime (`removeContainersNamed("<prefix>-run-<executionId>-")`), and logs what it removed. This covers containers a run hasn't got round to removing itself, and the Fly/remote case where the container is on another machine.
2. **Runs the runtime's `afterExecution` hook**, so something like "stop the machine" still happens. Hooks run once per execution, tracked in a `WeakMap` keyed by manifest, so the normal end-of-execution path and this one can't both run it.
3. **Resolves with the exit code** and returns **without waiting** for the execution to finish unwinding.

Then `run.ts` calls `process.exit(130)`, or `143` for SIGTERM, directly. For any other non-zero code it only sets `process.exitCode`.

### What the recorded data looks like afterwards

- **The execution** is `failed`. `runManifest` marks it `complete` only if the run wasn't force quit, every run completed with no error, and every upload succeeded.
- **Abandoned runs** are written as container-run records with `execution.abandoned` set to `"beforeStart"` or `"running"`, `exitCode: null`, no `harnessResult` and no reply. Every `abandoned` run counts in the `abandoned` total in the summary.
- **`show` and `view`** render them as "abandoned" (yellow), or "abandoned before it started".
- **They can't be remeasured.** `skipReason` says "never started" or "abandoned: no postrun image".
- **Runs that finished before Ctrl+C are kept** in full: committed, measured and recorded. Pressing Ctrl+C doesn't undo them.
- **A run whose push was cancelled** has a record naming its *stored* postrun image (the record is written at commit time, before the push). That image was never pushed, so the name dangles. It's still on the runtime, if the runtime is still there, but `remeasure` and `checkout` pull from the store, so they can't reach it. This follows from the code order. I haven't tested it.

### A caveat: the exit path is a race

`runManifest`'s tests (`runManifest.test.ts`, "Ctrl+C") await it to completion, and show it recording abandoned runs and a final `failed` execution. In the real CLI, though, `runCommand` doesn't wait for `runManifest`, and `run.ts` then calls `process.exit`. The unwinding (abandon records, the final execution record, the saved summary) races with removing containers, running the hook and exiting.

I haven't measured how that race goes, and there's no test on that path through the real `process.exit`. If you see an execution stuck as `running` in the store after a Ctrl+C, that's the first thing to suspect.

Two related points:

- If removing containers or the hook hangs, for example on an unreachable remote, a second Ctrl+C won't help, because the second signal is ignored. You'd need to kill the process.
- If your machine goes away entirely instead (laptop closed, CI job cancelled), none of this runs. See section 6.

## 8. Roadmap

This summarises `project-md/roadmap.md`, a 151-line working list, plus the public `docs/roadmap.md`. Read it as the author's backlog, not a commitment. It has no dates, and its emoji markers (‼️ 🍳 😴 👐 🪖) aren't defined anywhere in the file, so I don't interpret them. Where an item is clearly about something I described in sections 1 to 7, I checked it against the code and say what I found. I only checked by searching `src/` and reading the entry points, so "not found" means I didn't find it, not that I proved it's absent.

### The stated position (`docs/roadmap.md`)

Thunderjar is in **active alpha**. The author uses it for experiments and says the conceptual model is mostly settled. Breaking changes are still expected, in two forms: the artifacts (Docker images and stored metadata) may change, and configuration files may take a different format. Its own list of what doesn't work well:

- Graceful failure on remotes, especially at high concurrency.
- Resource efficiency of remote runs.
- A sparse browser UI.
- Documentation that is mostly stubs.

### The `run` command and remote runs

| Item | What the roadmap says | What I found in the code |
| --- | --- | --- |
| `--max-cost` | Stop starting iterations once a cost is spent. Related: a "spend cap" that stops an execution past a token-cost limit. | I found no `max-cost` or spend-cap code. Open. |
| Rerun failed iterations | Rerun only the failed iterations of an execution. | I didn't find a flag for it. Open. |
| Image build status in the table | Show it, linked to issue #157. | Built: `renderRun` draws an "Images" block with each image's status (checking, building, pulling, pushing, ready, failed, skipped). It looks done. |
| Remove `--local` | Replace it with an env var that selects among multiple configs. | No `--local` flag exists. That's consistent with this repo's config, which switches on `THUNDERJAR_REMOTE` (section 5). |
| Arbitrary test case runs | For example `run the-test-case --harness-model="claude-code/haiku,opencode/haiku"`. | Partly there: `--harness-model` and the other axis flags, and `--iterations`, override a test case's lists (`src/config/overrides.ts`). Names come from the declared folders. I didn't check whether a pair that isn't declared is accepted. |
| Graceful abort | A Ctrl+C'd run should still save whatever images it already had. | Not the current behaviour. Section 7: running agents are removed without a commit, and in-flight pushes are cancelled. Open. |
| Network policy for run containers | Listed, with no detail. | Not looked for beyond `runOptions` in base images, which can pass any `docker run` option. |
| MCP calls | A fake MCP server that records what was called, and with what. | No sign of one. |
| Remote efficiency | Pushing often becomes the bottleneck. Wanted: a manifest of when things run, so that not every postrun image pushes at once. | Partly there. Sections 1 and 6: `plan` makes a manifest, and the scheduler and upload queue have their own concurrency and a backlog cap. The roadmap's "act on a manifest" idea is the shape already used. How well it works at scale is the open question the public roadmap raises. |
| Subscriptions | Be able to use subscriptions to do runs. | Nothing specific. Claude Code's `requiredEnv` already accepts `CLAUDE_CODE_OAUTH_TOKEN` as an alternative to an API key. |
| Batch runs | Schedule multiple test cases in one big batch. | `run` takes one test case, and one execution has one ID. Open. |
| Issue #112 | A bare link, no description. | Not summarised. |

### The CLI

| Item | What the roadmap says | What I found in the code |
| --- | --- | --- |
| `checkout` | Take a run's saved postrun image and run it, so you can SSH inside it. | Exists (`src/cli/commands/checkout`): a run's end state as a local branch, or a shell in its image (section 4, `execution/checkout.ts`). |
| `restore` | A run's end state as a local branch. Marked "planned, not built", and the author wants a better name. | That function is part of `checkout`, so this looks folded in. |
| `remeasure` | Apply current measurements to past postrun images. Marked "planned, not built". | **Built.** `src/cli/commands/remeasure`, covered in section 4. That roadmap line is out of date. |
| Purging | Prerun and postrun images from the local daemon and the container store. Capture refs, local and remote. | Exists: `purge` with `image` and `capture` parts (`src/cli/commands/purge`). |
| Skills | Rework quick-capture to use the same mechanism as `tj-oneshot`. New skills: `tj-interpret-results` (reads `show --json`, says which permutation won and what to try next), `tj-iterate` (tweak a prompt set, run, compare, repeat) and `tj-remote-setup` (walks through image store, run data store and runtime). | These are agent skills, not CLI code. I didn't check which exist. |
| Browser view | Show the agent's transcript, its code diff and its final output. | Not checked in the `view` app. The public roadmap calls the UI sparse. |

### Measurements

| Item | What the roadmap says | What I found in the code |
| --- | --- | --- |
| Skill invoked | Detect whether a skill was invoked. Needs per-harness configuration. | Built: `skillInvoked`, with a `collectSkillsInvoked` per harness (Claude Code, Copilot, OpenCode). |
| Tool call | As above. | Built: `toolCalled`, with `collectToolCalls`. |
| Commits | Helper that lists all the commits for easy assessment. Example: check a red-green TDD run had a 🔴 first commit that only touched the test, then a 🟢 one that only touched the code. | Built: `commits` returns the commits since `refs/thunderjar/start`, with the files each added, modified and deleted. A `filesChanged` instrument also exists. |
| Conversation contains | Search the agent's session logs for given text. | Not among the 11 instruments. `replyMatches` only reads the final reply. Open. |
| Guide: writing measurements | Instrument, then metrics, then stat. | Section 4 is my version of that. |

### Parameters, helpers and tooling

- **Harness helpers.** Ship `codex`, `copilot` and `opencode` helpers like `claudeCode`, because reply and token-cost parsing currently lives in project files. `src/api/index.ts` exports `claudeCode`, `copilot` and `opencode`, so most of this looks done. There's no `codex` helper that I found.
- **Code state and prompt set helpers.** `codeStateAtTagOrBranch`, `codeStateAtCommit`, `promptSetAtTagOrBranch`, `promptSetAtCommit`. I found no helpers by those names. `codeStateGitCheckout` covers code states at a commit, branch or tag (section 2). I found no prompt set equivalent.
- **Task `dependsOn`.** A task would depend on code states, and a test case pairing it with any other would be rejected. I found no `dependsOn`.
- **Prompt set application.** A note about the compose-md approach, saying the author doesn't want to maintain it. No action implied.
- **Tooling.** Real agent tests for Codex, Copilot and OpenCode.

### Documentation

The roadmap's first section is a to-do list for docs:

- a root README (there's none, so the npm and GitHub pages are blank)
- Getting started past `init` (prerequisites: Docker, Bun, an API key; a first run and reading the results)
- installing the `tj` skills
- guides, with "writing measurements" as the one that matters, plus tweaking skill descriptions and comparing models
- pages on helper functions, "how ready is this", remote runs and capture
- a security disclosure

`docs/remote-runtimes/index.md` is still a `TODO` (section 6).

### Reading the roadmap against this guide

Several of its CLI and measurement items (`remeasure`, `checkout`, `purge`, the skill, tool-call and commits instruments) are already built, so the file lags the code. The items that look genuinely open and touch what this guide describes are `--max-cost`, rerunning failed iterations, graceful abort, batch runs, `dependsOn`, and the "conversation contains" instrument.

## 9. Run design

This summarises `project-md/human-safe-space/refactor-work/architecture-plan.md`, the session notes that planned the `run` rewrite now living in `src/runNext/`. I only read it, and didn't edit it. It's in a folder reserved for human edits.

The plan marks each point **Decided**, **Suggested** (not yet agreed) or **Open**, and I keep those labels. Sections 1 to 7 describe what the code does. This section describes what was *intended*, and the last subsection lists where the two differ.

### The shape: three levels, plus a per-run function

Each level has one job and calls only the one below. Lower levels never print: they write to a run state, and an injected displayer draws it.

```mermaid
flowchart TD
  main["main: composition root, builds every service once"] --> L1
  L1["Level 1 runCommand: look up test case, split options, drive the displayer"] --> L2
  L2["Level 2 runTestCase: plan, ensureImages, then runManifest"] --> L3
  L3["Level 3 runManifest: scheduler, upload queue, drain"] --> RP["runPermutation: one run"]
```

| Level | Signature | Responsibility | Status |
| --- | --- | --- | --- |
| 1 `runCommand` | `(testCaseName, options, deps)` | Looks the test case up on the filesystem. **Splits the options into three kinds.** Overrides (`--iterations`, `--harness-model`) are merged into the config. Mode (`--dry-run`, `--build-only`) goes to level 2 and never enters the config. Output (`--json`) sets the displayer's mode and goes no further. It **owns the displayer**: `setMode`, `start`, and `stop` in a `finally`. | Decided |
| 2 `runTestCase` | `(config, deps, mode)` | Calls `plan`, writes the manifest to the state, and stops for `dry-run`. Then `ensureImages`, which stops for `build-only`. Then `runManifest`. | Decided |
| 3 `runManifest` | `(manifest, deps)` | Creates the upload queue and the scheduler, runs every planned run through the scheduler, then waits for uploads to drain. | Decided |
| `runPermutation` | `(run, deps, uploads) → RunRecord` | One run: start the container, inject secrets, run the agent, wait, commit. Then measure and upload in parallel. | Decided |

Design points the plan makes along the way:

- **Mode and output stay out of the config.** `--dry-run` goes through the displayer like a normal run, so there's no separate `printManifest`, and `--dry-run --json` prints the manifest as JSON.
- **`plan` is pure.** It takes the resolved config and a concurrency number, and returns a `Manifest`. It reads nothing from the project and does no I/O. Decided.
- **The manifest lists images needed, not images to build.** Whether an image is missing is worked out later by `ensureImages`, which keeps `plan` pure. The accepted trade-off is that `--dry-run` shows which images are needed, not which would actually be built.
- **The manifest's contents** (Suggested): execution ID (a ULID), test case name, concurrency, and per permutation its hash, each parameter's value, apply-function string and hash in layer order, and its prerun image. Per run: a run ID of `<execution id>-<permutation hash>-i<n>`, plus its permutation hash and iteration.
- **Concurrency** is part of the manifest. Its value still comes from an environment variable through `Env`. Level 2 passes it into `plan`, and everything below reads `manifest.concurrency`. Suggested.
- **`ensureImages`**: the host asks which images already exist on the remote, and the runtime pulls or builds the rest. Decided.
- **Per-run flow.** Once the container is committed, the measurements and the upload start together. Measuring happens in a throwaway container from the postrun image, so the uploaded image is exactly what the agent left. The upload goes through the queue, so the run slot frees at once. Runs that crash or time out aren't measured, but are still recorded, with cost, tokens and wall-clock time on every run. All Decided.

**Open in the plan:** whether a failed measurement is a run status or just a missing metric.

### The scheduler

Decided: the scheduler **runs the work itself**. It has one worker per concurrency slot, and a worker starts its next run only when its current one finishes. It knows a slot is free because it's the one awaiting each task. It takes a `clock`, a stop signal, an `isBackedUp` check and two settings (`cacheWarmupMs: 5_000`, `backpressurePollMs: 1_000`).

Suggested behaviours:

- **Prompt-cache grouping.** Iterations of one permutation run close together, and the first gets a few seconds to write the prompt cache before the rest start. The plan's reasoning is Anthropic's 5-minute default cache lifetime, refreshed on each hit.
- **Backpressure.** Committed images waiting to push take up disk, so workers wait to start a new run while `uploads.backlog()` is over `uploadBacklogCap`.

Two stated caveats:

- **`runPermutation` must never throw.** It returns a `RunRecord` with a crashed status. If it threw, that worker would die and `Promise.all` would reject early while other workers kept running containers nobody was waiting on.
- **Workers can sit idle during warm-up.** If the next run belongs to a permutation that's still warming up, the worker waits instead of skipping ahead. That's simpler but wastes slots. **Open:** whether to pick the next ready run instead.

The **upload queue** is the scheduler's partner: a separate queue with its own concurrency limit and an interface of `enqueue`, `backlog`, `drain`. Suggested.

### The services

Decided: **pure dependency injection, no framework.** `main` is the only place that reads `process.env` or builds real adapters. It builds every service up front (constructing a Docker service doesn't connect, so dry runs pay nothing) and passes them as one `Dependencies` object. Everything else follows the "no ambient non-determinism" rule from the repo's core-philosophy skill: time, randomness, files, the environment and signals all come in through services, so each has a fake for tests.

| Service | What it is |
| --- | --- |
| `env` | Settings read from `process.env`: concurrency, upload backlog cap, log path, secrets. |
| `clock` | Time and timers. |
| `random` | Randomness, such as the execution's ULID. |
| `fs` | The filesystem. |
| `hostDocker` | Docker on the machine where you type `thunderjar run`. |
| `runtimeDocker` | Docker where containers run, as the Thunderjar config says. |
| `logger` | Writes logs to `env.logPath`. |
| `state` | The run state store: lower levels `update` it, the displayer reads it. |
| `displayer` | Shows the state, interactive or JSON. |
| `stdout`, `stderr` | Output streams. |
| `interrupts` | The abort signals for Ctrl+C. |
| `runStore` | The run data store, a Postgres database holding run records and measurements. |

Key service decisions:

- **Two Docker services, one interface.** `hostDocker` and `runtimeDocker` are two instances of the same `DockerService`. The split exists because some operations should only run locally, such as inspecting which images the remote has. For a fully local run both can be the same daemon. In tests both are a `FakeDockerService`, and a test can assert which one each operation went to. Decided.
- **Suggested split of operations (to confirm):**

  | Operation | Host | Runtime |
  | --- | --- | --- |
  | Inspect which images exist | ✓ | |
  | Build missing prerun images | | ✓ |
  | Pull prerun images | | ✓ |
  | Start the container, inject secrets, run the agent | | ✓ |
  | Commit, and push the committed image | | ✓ |

- **No separate registry service** (Suggested). Registry operations are `DockerService` methods. That changes only if uploads go somewhere that isn't a Docker registry.
- **State plus displayer.** Lower levels call `state.update(...)`, never print. The displayer polls the state each second in interactive mode, or prints final JSON on exit. Tests assert on the state, and render it separately.
- **Interrupts is a general service, not specific to `run`.** The plan's design is two signals: `windDown` (finish what's started, start nothing new) and `forceQuit` (stop everything). Each listener reacts in its own way. `FakeInterrupts` has `press()` for tests. The real one registers its SIGINT handler only while a command runs, and `runCommand` removes it in `finally`.
- **Settings.** Runtime and machine settings, including secrets and the concurrency limit, live in `Env`. `main` reads the Thunderjar config to decide where `runtimeDocker` points. Decided.

**Open in the plan:**

- What the `--json` output contains: the final state, the run records, or a dedicated result shape.
- Where the logs live, and whether that path belongs in `Env` or in the config.

### The planned two-step Ctrl+C

Suggested in the plan, and not what was built:

| Where the run is | 1st Ctrl+C (`windDown`) | 2nd Ctrl+C (`forceQuit`) |
| --- | --- | --- |
| Waiting for a slot | Never starts | |
| Agent running | Container removed, run abandoned | |
| Committed, measuring | **Finishes, result saved** | Killed, result lost |
| Committed, in the upload queue | **Uploaded** | Push cancelled |

Abandoned runs, including those that never started, are recorded in the run data store with the one status `abandoned`. Decided.

### Where the code differs from the plan

Some of these are recorded in `src/runNext/AGENTS.md`, and the rest I found by reading the code for sections 1 to 7.

| Plan | Code |
| --- | --- |
| Two signals: the 1st Ctrl+C winds down, the 2nd force quits. Committed runs finish measuring and uploading. | **One** signal, `forceQuit`, with no wind-down (section 7). Measuring is cancelled and pushes are cancelled. |
| A permutation hash "maps one-to-one to a pre-run image". | The image has its own hash, separate from the permutation hash. Permutations can share an image, and some change a permutation without changing the image (section 2). |
| `plan` takes the resolved config. | `TestCaseConfig` carries more than that: each permutation hashed with its harness's functions, and the task's measurements, so `plan` is pure and nothing below level 1 reads the project. `ensureImages` and `runManifest` take the config as well as the manifest, since the manifest is data only so `--dry-run --json` can print it. `PlannedParameter` has no apply-function string. |
| Measurement functions are "copied into" a container from the postrun image and run there. | An instrument's logic runs on the **host**. Only its `exec`, `readFile`, `writeFile` and `glob` calls reach the measurement container (section 4). |
| The runtime machine connects to Postgres. | The run data store is written by the Thunderjar process on your machine. The runtime only runs Docker (section 6). |
| `Dependencies` includes a `logger`. | No `logger` there. Modules get one with `moduleLogger`, as the rest of `src/` does. |
| `Env` holds concurrency and the other settings. | Settings are a separate `RunSettings` object, built in `src/cli/index.ts` (section 5). Concurrency resolves in the order flag, env var, runtime config, then 1. |
| `RunOptions` is `iterations`, `harnessModel`, `dryRun`, `buildOnly`, `json`. | More: every axis override, `concurrency`, `imagePrefix` and `timings`. |

`Dependencies` is built by a thin `dependencies(services)` function in `src/cli/commands/run/run.ts`. It renames a few fields and adds no new services: `runSettings` becomes `settings`, `runDataStore` becomes `runStore`, and `io.stdout` and `io.stderr` become `stdout` and `stderr`. The rule is that new services are added to `Services` and built in `src/cli/index.ts`, never in the command.

## Still to write

Each of these is a read-through of its own:

1. Capture and `remeasure` as commands, and the run data store schema.
