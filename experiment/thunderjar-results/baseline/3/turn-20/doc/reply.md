# How a Thunderjar run works

Written from the code in `src/`, as of `main` at `daf9c8a`. Paths are relative to the repo root.

## 1. Overview: `thunderjar run <test case>` to recorded results

**Source files**

- CLI wiring: `src/cli/index.ts`, `src/cli/commands/run/run.ts`
- The levels: `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`
- Planning, images, hooks: `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/hooks/hooks.ts`
- Scheduling and uploads: `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`
- Container and measuring: `src/execution/runScript.ts`, `src/execution/measure.ts`
- Store and display: `src/services/RunDataStore/RunDataStore.ts`, `src/services/Displayer/renderRun/renderRun.ts`
- Notes: `src/runNext/AGENTS.md`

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

**Source files**

- Test case and matrix: `src/config/testCase.ts`, `src/config/permutations.ts`, `src/config/overrides.ts`
- Loading, rendering, hashing: `src/execution/hashPermutations.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/planExecution.ts`
- Building and naming images: `src/execution/prerunBuilds.ts`, `src/execution/images.ts`
- Where it's used: `src/runNext/runCommand/runCommand.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`
- Declarations: `src/api/declarations.ts`, `src/api/codeStateGitCheckout.ts`

This is step 2 of the overview, in detail.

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

**Source files**

- Orchestration: `src/runNext/runPermutation/runPermutation.ts`
- Docker: `src/docker/docker.ts`, `src/services/Docker/Docker.ts`
- What the container runs and what's read back: `src/execution/runScript.ts`, `src/execution/containerRun.ts`, `src/api/files.ts`
- Reply, token costs, stderr: `src/execution/reply.ts`, `src/execution/tokenCosts.ts`, `src/execution/agentOutput.ts`, `src/helpers/harness/claudeCode/claudeCode.ts`
- Secret search: `src/execution/secretSearch.ts`

This expands the "inside one container run" part of section 1.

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

**Source files**

- Declaring and loading: `src/config/measurements.ts`, `src/api/declarations.ts`
- Instruments: `src/instruments/instrument.ts`, `src/instruments/instruments.ts`, `src/instruments/`
- Taking measures: `src/execution/measure.ts`, `src/execution/measurementContext.ts`, `src/runNext/runPermutation/runPermutation.ts`
- Turning measures into numbers: `src/execution/aggregate.ts`, `src/execution/scoreOf.ts`, `src/execution/executionSummary.ts`, `src/execution/saveSummary.ts`
- Reading and retaking: `src/cli/commands/show/show.ts`, `src/cli/commands/view/view.ts`, `src/cli/commands/remeasure/remeasure.ts`, `src/execution/remeasure.ts`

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

**Source files**

- Project config: `src/config/projectConfig.ts`, `src/api/declarations.ts`, `.thunderjar/thunderjar.config.ts`, `src/cli/commands/init/scaffold.ts`
- Run data store: `src/cli/dataDir.ts`, `src/services/RunDataStore/RunDataStore.ts`, `src/services/RunDataStore/migrations.ts`, `src/cli/commands/db/db.ts`
- Settings, logging, tracing: `src/cli/index.ts`, `src/cli/program.ts`
- Test case and harness variables, hooks: `src/config/overrides.ts`, `src/cli/overrides.ts`, `src/config/requiredEnv.ts`, `src/config/testCaseEnv.ts`, `src/execution/runtimeHooks.ts`

Two layers configure a run, and they answer different questions.

- **`thunderjar.config.ts`** is project-wide and says where things live: images, run data, the Docker runtime, and build credentials. It's about the environment a run happens in.
- **The test case** says what to run. Its parameters, `iterations`, `env` and `secretEnv` are covered in section 2. CLI flags such as `--iterations` and `--image-prefix` override or add to those for one execution.

### What goes in `thunderjar.config.ts`

The file is `.thunderjar/thunderjar.config.ts`. It's TypeScript with a default export of `declareConfig({...})`, so it can read environment variables or branch on them. This repo's own config does exactly that (see below). `loadProjectConfig` validates every field and reports all the problems together.

| Field | Required | What it is | Default and checks |
| --- | --- | --- | --- |
| `imageStore` | yes | `null` to keep images in the local Docker daemon, or `{ repository, deleteCommand? }` to push images to a registry. | The repository must be a valid Docker name without a tag, such as `ghcr.io/acme/thunderjar-images`. `deleteCommand` is a command `purge image` runs, with the image reference as its last argument, for registries that refuse the standard delete. With a store, `run` checks `docker login` for its registry before building. |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See the next subsection. | `schema` defaults to `thunderjar`, `adminUrlEnv` to `THUNDERJAR_DB_URL_ADMIN`. |
| `runtime` | no | `{ command, concurrency?, beforeExecution?, afterExecution? }`: where builds and containers run, if not the local daemon. | `command` is any `docker`-compatible CLI prefix, such as `["docker", "--context", "cloud"]`. `concurrency` defaults to 1. **It requires `imageStore` to be set**, because the runtime pulls the images it runs from the store. `beforeRun`/`afterRun` still work but warn that they're renamed `beforeExecution`/`afterExecution`. |
| `build` | no | `{ secrets?, ssh?, concurrency? }`: what prerun builds are given beside their build context. | `secrets` is a list of `{ id, env }`, each passed as `docker build --secret id=…,env=…`. `ssh: true` passes the host's SSH agent. `concurrency` is how many prerun images build at once, default 1. No secrets, no SSH and concurrency 1 if left out. |

Notes on how these take effect:

- **Hooks.** `beforeExecution` and `afterExecution` are commands (an array, not a shell string). Each runs once per execution, around everything except a dry run. Thunderjar sets `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` for them. A failing `beforeExecution` stops the execution. `afterExecution` runs however the execution ends, including Ctrl+C, and a failure there is recorded as the execution's error.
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

Run settings that come from environment variables, such as concurrency and the upload limits, are read once in `src/cli/index.ts`. Variables that a harness, test case or config names, such as API keys and the Postgres URL, are read where they are used.

## 6. Remote runtimes

**Source files**

- Runtime wiring: `src/cli/index.ts`, `src/services/Docker/Docker.ts`, `src/docker/docker.ts`, `src/docker/shellSession.ts`, `src/config/projectConfig.ts`
- Images and uploads: `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/plan/plan.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`
- Hooks and checks: `src/runNext/hooks/hooks.ts`, `src/execution/runtimeHooks.ts`, `src/cli/commands/doctor/doctor.ts`, `src/execution/runtimeProbe.ts`
- This repo's Fly runtime: `.thunderjar/thunderjar.config.ts`, `.thunderjar/AGENTS.md`, `.thunderjar/fly-client/index.ts`, `.thunderjar/fly-client/docker.ts`, `.thunderjar/fly-client/up.ts`, `.thunderjar/fly-client/connection.ts`, `.thunderjar/fly-client/idle.ts`, `.thunderjar/fly-client/watch.ts`, `.thunderjar/fly-client/timer.ts`, `.thunderjar/fly-client/settings.ts`, `.thunderjar/fly-client/progress.ts`, `.thunderjar/fly-client/machine/recipe.json`, `.thunderjar/fly-client/machine/Dockerfile`, `.thunderjar/fly-client/machine/entrypoint.sh`, `.thunderjar/fly-client/machine/daemon.json`

A **runtime** is where Docker builds images and runs containers when that isn't your machine's own daemon. You set one with `runtime: { command: [...] }` in `thunderjar.config.ts` (section 5). Everything in this section is in the code today. The same `run` code serves local and remote runs. What changes is which Docker daemon each command is sent to, and how images travel.

### Orchestration stays local

Thunderjar always runs on your machine, and it only ever **shells out to a Docker CLI**. A runtime is that command with a prefix: Thunderjar spawns `[...runtime.command, ...dockerArgs]` as a local process. `command: ["docker", "--context", "cloud"]` turns `docker run …` into `docker --context cloud run …`.

Everything else stays on your machine:

- the CLI process, the scheduler and the displayer
- parameter loading, hashing and planning
- the instruments' `evaluate()` and score code
- writing the run data store
- the runtime hooks

The remote daemon only builds, stores, runs and commits images and containers.

Two Docker services are built in `src/cli/index.ts`:

| Service | Built from | Used for |
| --- | --- | --- |
| `hostDocker` | `THUNDERJAR_DOCKER`, or `docker` | `checkLogin` and `inRegistry`: the registry questions asked from your machine |
| `runtimeDocker` | `runtime.command`, created with `remote: true` | everything else: image listing, build, push, pull, run, commit, `cp`, remove, disk usage, measurement sessions |

With no `runtime` configured, `runtimeDocker` *is* `hostDocker`. With one, `remote: true` also passes `--pull missing` to `docker run`, so the runtime fetches an image from the image store if it doesn't have it. A local daemon is run with `--pull never`.

### An image store is required

`loadProjectConfig` rejects a `runtime` unless `imageStore` is set ("the runtime pulls the images it runs from it"). Images move through the registry, not from your local daemon.

- **Preflight.** `run` checks `docker login <registry host>` with `hostDocker`, as it does for any image store, before building anything.
- **Prerun images** (`ensureImages`). Once per distinct image hash:
  - The runtime is asked what it already has (`docker image ls`, for the prerun repository and for the store).
  - If it already has the stored reference, nothing more happens.
  - Otherwise `hostDocker` asks the registry (`docker manifest inspect`). If the image is there, the runtime pulls it.
  - If it isn't there, the runtime builds it and pushes it. Your machine sends the build context, and build secrets are read from your environment. Pushing tags the image with the stored reference on the runtime, and containers start from that tag.
  - Builds, pulls and pushes run up to `build.concurrency` at once. Once one fails, no more start.
  - **Every image is ready before any run starts.** `runTestCase` awaits `ensureImages` in full, then calls `runManifest`.
- **Containers** start from the stored reference (`runsFrom` in `plan`).
- **Postrun images** are committed on the runtime and pushed from the runtime to the store by the upload queue (section 3). They never exist on your machine. A run's record names the *stored* image.
- **`thunderjar doctor`** checks a runtime by building a tiny probe image locally, pushing it to the image store, and pulling it through the runtime. A failure to pull is reported as "make sure the runtime can reach the registry and is logged in to it."

What this repo's own setup needs for a remote run, from `.thunderjar/AGENTS.md`: `FLYIO_TOKEN`, `THUNDERJAR_DB_URL`, a `docker login ghcr.io` that can push, and the `fly` CLI. The Fly client contains no registry login step of its own.

### What changes while a container run executes

The steps in section 3 are the same. What differs is the cost and the failure mode of each Docker command.

- **Environment values.** `docker run -e NAME` leaves it to the Docker CLI to copy the value from the environment it's spawned in, which is Thunderjar's own. With the Fly client the CLI is the local `docker`, so API keys go from your machine to the runtime's daemon. They're not on any command line, and the same commit-time scrub and secret search apply.
- **Start-up time isn't the agent's.** The agent timeout starts at the start marker, not at `docker run`. A container that doesn't print it within `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600), or whose `docker run` fails first, is `notStarted`.
- **Killing.** On a timeout, `docker kill` goes through the runtime and is tried 3 times, 2 s apart. If it never works, the local `docker run` process is killed instead, so the run doesn't hang on an unreachable runtime. After the process exits, its stderr is read for at most 5 more seconds, because a helper process such as `ssh` may hold the pipe open.
- **Collecting files.** `docker cp` runs through the runtime and copies the three small files into a temporary folder on your machine, under `TMPDIR`.
- **Measuring.** The measurement container is one `docker run --interactive` shell, and each command is a framed message over that one connection (`src/docker/shellSession.ts`). The comment there says a `docker exec` on Fly from Europe or the US took about 1.8 s, and a command in a session costs one round trip. Secret search runs on the runtime too, as a fresh container from the postrun image.

### Concurrency, uploads and disk

- `runtime.concurrency` is how many containers run at once. It's overridden by `--concurrency` or `THUNDERJAR_CONCURRENCY`. `build.concurrency` is separate and governs image builds.
- Postrun uploads happen from the runtime, in the background, up to `THUNDERJAR_UPLOAD_CONCURRENCY` at once. New runs wait while the upload backlog is over `THUNDERJAR_UPLOAD_BACKLOG_CAP`. A run's slot is freed at commit time.
- Before and after the execution, the runtime's disk use (`docker system df`) is logged, **only when the runtime is a different object from the host's Docker**.

### Hooks and Ctrl+C

- **`beforeExecution` and `afterExecution`** are commands run on your machine, once each per execution. They're given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`, so a hook can size or start a runtime for the execution, and stop it afterwards. A failing `beforeExecution` stops the execution. `afterExecution` runs however the execution ends, including Ctrl+C.
- **Ctrl+C** (section 7). The execution's containers on the runtime are found by name prefix (`docker ps --all --filter name=…`) and removed with `docker rm --force`. A container the runtime created *after* Thunderjar gave up on it, because it started too slowly, is removed when the execution ends.

### The Fly implementation in this repo

Thunderjar knows nothing about Fly. `.thunderjar/fly-client/` is a program that *is* the runtime command: `bun ./.thunderjar/fly-client/index.ts docker`, which `thunderjar.config.ts` uses when `THUNDERJAR_REMOTE=1`.

**What it does for each `docker …` command**

1. Finds the Fly machine. If it's missing or stopped, `up` creates or starts it and waits for its Docker daemon to answer twice in a row.
2. Makes sure one shared SSH connection is open. It uses a certificate from `fly ssh issue`, OpenSSH `ControlMaster`, and a `ProxyCommand` that runs `nc` on the machine through `fly ssh console`. The comment in `connection.ts` says opening a fresh `fly ssh console` per session took about 10 s.
3. Marks this command as in flight, so a long `docker build` doesn't look idle.
4. Runs the **local** `docker -H ssh://<host> <args>`, with stdin, output and exit code passed through. For `build` it adds `--network host`, because build steps can't resolve names on the machine's bridge network: its only DNS server is IPv6.
5. When it exits, however it exits, resets the idle timer. Signals are passed on to the Docker command, and an interrupted command exits with 128 plus the signal.

Many commands start at once at the beginning of a run, so `up` and the connection setup use file locks, and one command does the work while the rest wait. If Fly's API turns a machine lookup away but the connection is already open, the command carries on.

**The machine**

- `machine/recipe.json`: a `performance` machine with 16 CPUs and 32 GB in region `syd`, with an 80 GB volume mounted at `/var/lib/docker`.
- `FLYIO_INSTANCE_SIZE`, if set, sets the CPU count (2 GB per CPU). `up` compares the machine's size, image and watchdog setting with what they should be, and changes them **only when the machine is idle**, since an update restarts it.
- The image is `docker:29-dind` plus a watchdog entrypoint. There's no SSH server of its own: Fly's `hallpass` accepts the certificates and runs `docker system dial-stdio`.
- `up` builds and pushes the machine's image when a file in `machine/` changes. `machine/daemon.json` gives containers public DNS servers.

**Cost control: three layers**

| Layer | Acts when | Does |
| --- | --- | --- |
| Client `watch` (detached, in its own session so Ctrl+C on the command that started it doesn't reach it) | `FLY_SLEEP_MINUTES` (default 30) after the last docker command | stops the machine, only if idle |
| Client `watch` | `FLY_DESTROY_MINUTES` (default 7 days) after the last command | destroys the machine and its volumes, only if idle |
| Watchdog on the machine (`entrypoint.sh`) | `FLY_SLEEP_MINUTES` with no running containers and no SSH sessions | stops the Docker daemon and exits, so Fly stops the machine. It never destroys it. |

For the client, "idle" means no running containers (`docker ps --quiet`) and no other client process with a docker command in flight. The timer is in `.thunderjar/.fly`, which is git-ignored. The comments in `entrypoint.sh` call the watchdog the backstop for when the client has gone, such as a closed laptop or a finished CI job.

**Other commands**: `up`, `stop [--force]`, `destroy [--force]`, `status [--json]` and `prune` (removes stopped containers and unused images). Progress is shown on `/dev/tty`, because Thunderjar captures the runtime command's output, and `FLY_CLIENT_PROGRESS=0` turns it off. Each step and how long it took go to `.thunderjar/logs/fly-client.log` (`FLY_CLIENT_LOG_FILE`).

### What a runtime must satisfy

What the code enforces or checks:

- `command` is a non-empty list of non-empty strings.
- `imageStore` is set.
- `concurrency`, if given, is a whole number of 1 or more.
- Hooks, if given, are non-empty commands.
- It accepts the Docker CLI's subcommands that Thunderjar runs: `image ls`, `build`, `tag`, `push`, `pull`, `run`, `kill`, `cp`, `commit`, `image inspect`, `container inspect`, `ps`, `rm` and `system df`.
- It can pull from and push to the image store, which `thunderjar doctor` probes.

## 7. Pressing Ctrl+C mid-run

**Source files**

- The signal: `src/services/Interrupts/Interrupts.ts`, `src/services/Io/Io.ts`
- Top-level reaction and exit: `src/runNext/runCommand/runCommand.ts`, `src/cli/commands/run/run.ts`
- Each level's reaction: `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/hooks/hooks.ts`, `src/docker/docker.ts`
- Afterwards: `src/execution/remeasure.ts`, `src/services/Displayer/renderRun/renderRun.ts`, `src/runNext/AGENTS.md`

Short version: Ctrl+C **stops everything at once**. There's no graceful wind-down and no "finish the current runs" mode. Containers are removed, runs that hadn't finished are recorded as abandoned, and the CLI exits 130.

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

## 8. Run design

**Source files**

- The levels and their types: `src/runNext/types.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/plan/plan.ts`, `src/runNext/timed/timed.ts`
- Scheduler and upload queue: `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`
- Building the services: `src/cli/index.ts`, `src/cli/services.ts`, `src/cli/commands/run/run.ts`, `src/services/HUMANS.md`
- State and display: `src/services/ApplicationState/ApplicationState.ts`, `src/services/Displayer/Displayer.ts`, `src/services/Displayer/renderRun/renderRun.ts`
- The services: `src/services/Clock/Clock.ts`, `src/services/Random/Random.ts`, `src/services/Env/Env.ts`, `src/services/Fs/Fs.ts`, `src/services/Io/Io.ts`, `src/services/Docker/Docker.ts`, `src/services/RunDataStore/RunDataStore.ts`, `src/services/Tracer/Tracer.ts`, `src/services/Interrupts/Interrupts.ts`

How `thunderjar run` is put together, from the code in `src/`. Sections 1 to 7 follow one run through time. This section describes the structure that run executes in.

### Three levels and a per-run function

Each level has one job and calls only the one below. Lower levels never print or exit. They write to a run state, and a displayer draws it.

```mermaid
flowchart TD
  idx["cli/index.ts: builds every service once"] --> prog["createProgram(services), createRunCommand"]
  prog -->|"dependencies(services)"| L1
  L1["Level 1 runCommand"] --> L2["Level 2 runTestCase"]
  L2 --> L3["Level 3 runManifest"]
  L3 --> RP["runPermutation, one per planned run"]
```

| Level | Function | What it does | Returns |
| --- | --- | --- | --- |
| 1 | `runCommand(name, options, deps)` | Splits the options. Resolves the test case. Runs preflight. Drives the displayer. Listens for Ctrl+C. Opens the root trace span. | `{ exitCode, records?, error? }` |
| 2 | `runTestCase(config, deps, mode)` | Plans, writes the manifest to the state, runs the runtime's `beforeExecution`, ensures images, then runs the manifest. It stops early for `--dry-run` and `--build-only`. `afterExecution` runs in a `finally`. | the run records, or `undefined` for an early stop |
| 3 | `runManifest(manifest, config, deps)` | Records the execution as `running`. Creates the upload queue and scheduler, runs every planned run, drains the uploads, and records `complete` or `failed`. | one `RunRecord` per planned run |
| per run | `runPermutation(run, context, deps, uploads)` | One container run, as in section 3. | a `RunRecord`. **It never throws.** A failure is an outcome. |

The small modules between them each have one job:

- `plan`: pure.
- `ensureImages`: images.
- `createScheduler`, `createUploadQueue`: concurrency.
- `runHook`: the runtime's hooks.
- `timed`: phase timings.

**What level 1 does with the options.** `splitOptions` sorts a `RunOptions` into three kinds, and each goes only as far as it needs to:

- **Overrides** (the axis lists and `--iterations`) go into the test case when it's resolved.
- **Mode** (`--dry-run`, `--build-only`, or `full`) goes to level 2, and never into the config. Giving both is a `ConfigError`.
- **Output** (`--json`) only sets the displayer's mode.

`--concurrency`, `--image-prefix` and `--timings` are taken out separately. The first two are used while resolving the test case. `--timings` only flips a flag in the state.

**Exit code.** `runCommand` returns 1 if the execution's status is `failed` or the state holds an error, and otherwise 0. `130`/`143` are for an interrupt (section 7). `run.ts` prints an error from the result, or one it describes after a throw.

### The three shapes data takes

| Shape | Made by | Holds | Why separate |
| --- | --- | --- | --- |
| `TestCaseConfig` | `resolveTestCase` (level 1) | The test case with overrides applied, plus **everything read from the project**: each permutation hashed (with its harness's functions), the task's measurements, the project config's image store, build options and hooks, and the resolved concurrency | Nothing below level 1 reads the project's files, except to build an image |
| `Manifest` | `plan` (level 2), **pure** | Execution ID, test case, task, concurrency, build concurrency, image prefix, image store, overrides, planned permutations and runs, with all image and container names fixed | Plain data only, so `--dry-run --json` can print it. Dockerfiles and functions stay in the config |
| `RunRecord` | `runPermutation` | `runId`, outcome (`completed`, `crashed`, `timedOut` or `abandoned`), times, the postrun image name, the stored `ContainerRunRecord`, and an `error` if one needed saying | The scheduler and `runManifest` work from outcomes, never from exceptions |

Because the manifest is data only, `ensureImages` and `runManifest` also take the config. `runPermutation` takes a `RunContext`, which is both: `{ manifest, config }`. `plan` doesn't make the execution ID itself. Level 2 passes in `random.ulid()`, which keeps `plan` a pure function of the config and two values.

### The services

Everything a run touches in the outside world comes in through a service, and each has a fake for tests. `src/cli/index.ts` builds a `Services` object once, and `createProgram` passes it to every command. For `run`, `dependencies(services)` in `src/cli/commands/run/run.ts` maps it to the narrower `Dependencies` shape. It only renames or picks: `runSettings` becomes `settings`, `runDataStore` becomes `runStore`, `runDataStoreLocation` becomes `runStoreLocation`, and `io.stdout` and `io.stderr` become `stdout` and `stderr`. It builds nothing, and the code comment says a new service goes into `Services` and `src/cli/index.ts`, never the command.

| Service | Interface | Used for in a run |
| --- | --- | --- |
| `clock` | `now`, `setTimeout`, `clearTimeout`, `sleep` | Timestamps, the scheduler's warm-up and backpressure waits, timeouts |
| `random` | `bytes`, `uuid`, `ulid` | The execution ID |
| `env` | `cwd`, `variables` | Where to find the project, the variables a run needs |
| `fs` | `exists`, `isDirectory`, `readText`, `readBytes`, `write`, `mkdir`, `remove`, `glob` | Part of `Dependencies`, not called by the run path itself |
| `io` (as `stdout`, `stderr`) | `write`, `isTTY`, plus `onStop` | Warnings, interrupt messages, JSON mode |
| `hostDocker` | `DockerService` | `checkLogin`, `inRegistry` |
| `runtimeDocker` | `DockerService` | `imagesIn`, `build`, `push`, `pull`, `run`, `commit`, `readFile`, `removeContainer(s)`, `openShellSession`, `diskUsage` |
| `runDataStore` (as `runStore`) | `recordExecution`, `recordContainerRun`, `recordSummary`, `listExecutions`, `containerRunsOf`, `markPostrunsPurged`, `check` | Recording the execution, each container run, and the summary |
| `state` | `get`, `update` | The run state that lower levels write |
| `displayer` | `setMode`, `start`, `stop` | Drawing the state |
| `tracer` | `span`, `annotate`, `flush`, `root` | Spans for each phase, off unless `HONEYCOMB_API_KEY` is set |
| `interrupts` | `forceQuit` (an `AbortSignal`), `listen` | Ctrl+C and SIGTERM (section 7) |
| `runSettings` (as `settings`) | `concurrency?`, `uploadBacklogCap`, `uploadConcurrency`, `cacheWarmupMs` | The environment-driven settings in section 5 |

How they're used:

- **Narrow by type.** Each function takes only the services it uses, as a `Pick<Dependencies, …>`. For example `ensureImages` takes `hostDocker`, `runtimeDocker`, `state`, `clock`, `tracer` and `interrupts`. `runPermutation` takes `runtimeDocker`, `runStore`, `env`, `clock`, `state`, `tracer` and `interrupts`. The upload queue takes `state`, `clock`, `tracer`, and only `push` from Docker.
- **Two Docker services of one interface.** Which operation goes to which is in the table above, and section 6 covers how they differ. With no runtime, `runtimeDocker` is `hostDocker`.
- **Lazy where it matters.** `lazyRunDataStore` opens the store on first use, so a command that never uses it never fails on it. The `--data-dir` flag is read from `process.argv` before the option parser runs, so the store can be built first.
- **Conventions** (`src/services/HUMANS.md`):
  - One folder per service, named in PascalCase: `<Name>/<Name>.ts` and `Fake<Name>.ts`.
  - A `.humans.test.ts` file shows how to use the fake.
  - A service file doesn't instantiate services, and services are only built at an entry point, which includes tests.
- **Fakes** exist for `Clock`, `Random`, `Env`, `Fs`, `Io`, `Docker` (`FakeDockerService`), `RunDataStore`, `ApplicationState`, `Displayer`, `Tracer` and `Interrupts`. The tests for `runManifest`, `runPermutation` and `runCommand` use them. The Ctrl+C tests drive `FakeInterrupts.press()` and `terminate()` from inside a fake agent run.

### Run state and displayer

The run state is one in-memory `RunState`, changed only through `state.update(fn)` with pure helpers (`updateRun`, `patchRun`, `setImageStatus`, `setUploadBacklog`, `addTiming`, `addNote`). It holds:

- the manifest
- each run's status (`queued`, `running`, `committing`, `committed`, `uploading`, `uploaded`, `crashed`, `timedOut`, `abandoned`), its measuring status, and its record or error
- each image's status (`checking`, `pulling`, `building`, `pushing`, `ready`, `failed`, `skipped`)
- the upload backlog
- the execution record, where the store is, and the timings
- `stopping`, `notes` and `error`

Level 1 owns the displayer: `setMode`, then `start`, and `stop` in a `finally`.

- **Interactive.** If stdout is a terminal, it redraws a frame every second. A frame redrawn in place is cut to the terminal's width, and the last one is whole. `stop` draws the final frame. The frame is drawn by `renderRun`, which `cli/index.ts` passes in.
- **JSON.** `start` writes the logs location to stderr, and `stop` writes the whole final `RunState` to stdout.
- **Dry run.** It goes through the same displayer. The manifest is in the state, so `--dry-run --json` prints it.

### The scheduler

`createScheduler({ clock, isBackedUp, settings, stop })` in `src/runNext/scheduler/scheduler.ts` takes a manifest, a task function and an optional abandon function, and returns one `RunRecord` per run, **in the manifest's order**. It's the thing that runs the work: it knows a slot is free because it's the one awaiting each task. It holds no Docker or state.

- **Workers.** It starts `max(1, min(manifest.concurrency, number of runs))` workers. Each loops: claim the next run in the manifest's order, wait as needed, run it, then claim another. A permutation's iterations are adjacent in the manifest, so they run close together.
- **Warm-up.** The first run of each permutation, the *lead*, gets `cacheWarmupMs` on its own, or until it finishes if that's sooner. Other runs of that permutation wait for the lead to start, and then for its warm-up, before they begin. A worker whose claimed run is waiting on a warm-up waits too: it doesn't skip ahead to a different permutation. `cacheWarmupMs <= 0` skips this. The lead's purpose is the model's prompt cache.
- **Backpressure.** Before starting a run, a worker waits while `isBackedUp()` is true, checking every `backpressurePollMs`. `runManifest` sets `isBackedUp` to `uploads.backlog() > uploadBacklogCap` (strictly greater), and the poll to 1000 ms.
- **Stopping.** `stop` is the `forceQuit` signal. Once it aborts, workers claim nothing more. Any worker in a wait is woken, by an abort listener on the sleep. When all workers have finished, each run that never started is passed to `abandon`, which in `runManifest` is `abandonRun(…, "beforeStart")`.
- **A throw can't kill a worker.** If a task function throws, the scheduler records that run as `crashed` with the message, and the rest still run. `runPermutation` isn't supposed to throw. This is the guard.
- **Time comes from `Clock`**, so the scheduler's tests use a `FakeClock`.

**The upload queue** is its partner (`createUploadQueue`): a separate queue, so a run's slot frees at commit time rather than when its image is pushed.

- `enqueue` adds an image, and `pump` starts pushes in the order enqueued, up to `uploadConcurrency` at once.
- `backlog()` is the number waiting plus the number being pushed. It's mirrored into the state.
- `drain()` resolves when the backlog is empty, or at once if `forceQuit` has aborted. It never rejects.
- A run's status goes to `uploading`, then `uploaded`, only if it was `committed`. A crashed or timed-out run keeps its status.
- A push that fails is recorded in `failures()` and on the run's `error`, and the execution then ends `failed`.

**How `runManifest` wires them together:**

1. It creates the queue and the scheduler.
2. It wraps the store so that every `recordContainerRun` is followed by saving the execution summary. Those saves are chained so that one slow save can't overwrite a later one.
3. It marks every run `queued` and records the execution as `running`.
4. It hands the scheduler the manifest, a task that calls `runPermutation`, and an abandon function.
5. It awaits `uploads.drain()`.
6. In a `finally`, it removes any containers that started too late, logs the runtime's disk use, and records the final status.

## Still to write

Each of these is a read-through of its own:

1. Capture and `remeasure` as commands, and the run data store schema.

## Glossary

Terms as this guide uses them. The last column is the section that explains each.

| Term | Meaning | § |
| --- | --- | --- |
| **abandoned** | A run outcome: Ctrl+C came before the run started, or before its agent finished and was committed. No postrun image. | 7 |
| **agent** | The coding tool a run executes, such as Claude Code, started by the harness's run script. | 3 |
| **axis** | One of the five parameter lists of a test case: `baseImage`, `codeState`, `promptSet`, `harnessModel`, `initialPrompt`. | 2 |
| **base image** | A parameter: the `FROM` line and system tools every image starts with. It can also carry extra `docker run` options (`runOptions`). | 2 |
| **build context** | The temporary folder a prerun image is built from: the Dockerfile plus each folder parameter's `files/`. | 2 |
| **code state** | A parameter: the workspace the agent starts in. | 2 |
| **container run** | One agent execution in one container: an iteration of a permutation. Also called a *run*. | 1, 3 |
| **content hash** | A measurement's hash of its instrument, the instrument's version, its config and its bundled files. A mismatch makes stored measures stale. | 4 |
| **Dependencies** | The services the `run` code takes, mapped from `Services` by `dependencies()` in `run.ts`. | 8 |
| **displayer** | The service that draws the run state, interactively or as final JSON. | 8 |
| **execution** | One `thunderjar run`: every iteration of every permutation of a test case, with a new ULID. Its status is `running`, then `complete` or `failed`. | 1 |
| **fake** | A test stand-in for a service, such as `FakeClock` or `FakeDockerService`. | 8 |
| **force quit** | The one abort signal, from Ctrl+C or SIGTERM, that stops everything at once. | 7 |
| **harness** | A parameter: a coding agent at a pinned version, with its models, the script that runs it and the readers for its output. | 2, 3 |
| **harness/model pair** | A value of the `harnessModel` axis, written `<harness>/<model id>`, such as `claude-code-2.1.311/claude-haiku-5-5`. | 2 |
| **hook** | A command in the runtime config, `beforeExecution` or `afterExecution`, run once per execution on your machine. | 5, 6 |
| **host** | The machine where you type `thunderjar run`. `hostDocker` is its Docker. | 6, 8 |
| **image hash** | The hash of a prerun image's Dockerfile and `files/`. Equal hashes mean one shared image. | 2 |
| **image store** | The registry that holds prerun and postrun images, set by `imageStore` in the config. `null` keeps images local. | 5, 6 |
| **initial prompt** | A parameter, from the task: the prompt written to `/thunderjar/prompt.txt`, and the agent's `timeoutSeconds`. | 2 |
| **instrument** | Code that takes one kind of measure, such as `shell` or `commits`. Its logic runs on the host. | 4 |
| **iteration** | One of a permutation's repeated runs, counted from 1. | 1 |
| **left out** | Dropped from a metric, and counted with a reason: not measured, skipped, errored, stale, not applicable or score failed. | 4 |
| **manifest** | The plain-data plan of an execution: permutations, runs, image and container names, concurrency. Made by `plan`. | 8 |
| **measure** | The stored result of one measurement for one run: the instrument's raw data, or why there isn't any. | 4 |
| **measurement** | A named check in a task, one file with an instrument, its config and metrics. | 4 |
| **measurement container** | A throwaway container from a postrun image, in which an instrument's commands run. | 4 |
| **metric** | A named number made from a measure: a score, combined across iterations by a stat. | 4 |
| **mode** | How far a run goes: `full`, `dry-run` or `build-only`. | 8 |
| **outcome** | How a container run ended: `completed`, `crashed`, `timedOut` or `abandoned`. | 3 |
| **override** | A command-line list, such as `--harness-model` or `--iterations`, that replaces the test case's own for one execution. | 2 |
| **parameter** | One choice on an axis. Folder parameters have `files/` copied into the build context. | 2 |
| **parameter hash** | A hash of what one parameter outputs: its Dockerfile fragment and files, plus a few extras. Recorded with each run. | 2 |
| **permutation** | One combination of the five axes. Its number counts from 1. | 2 |
| **permutation hash** | A hash of every parameter hash and the model, identifying a permutation's runs across executions. | 2 |
| **plan** | The pure function that turns a resolved test case and an execution ID into a manifest. | 8 |
| **postrun image** | The image committed from a run's container: what the agent left behind. Measuring starts from it. | 3 |
| **preflight** | Checks before anything is built: build secrets set, registry login, run data store usable. | 1 |
| **prerun image** | The image a container starts from, built from a permutation's Dockerfile. | 2 |
| **promptset** | A parameter: the instructions (`AGENTS.md`, skills) put over the code state. | 2 |
| **reply** | The agent's final answer, read from its result file by the harness's `collectReply`. | 3 |
| **result file** | `/thunderjar/result.json`, the harness's output, left by the run script. | 3 |
| **resolve** | A parameter's optional function that turns something floating, such as a branch, into a fixed value before rendering. | 2 |
| **run data store** | Where executions, container runs and summaries are recorded: SQLite or Postgres. | 5 |
| **run script** | `/thunderjar/thunderjar-run.sh`, written by the harness's fragment, which starts the agent. | 3 |
| **run state** | The in-memory record of what an execution is doing, which the displayer reads. | 8 |
| **runtime** | Where Docker builds and runs containers, when not your own daemon: `runtime.command` prefixes every Docker command. `runtimeDocker` is its Docker. | 6 |
| **scheduler** | The component that runs planned runs with one worker per concurrency slot, warm-up and backpressure. | 8 |
| **score** | The boolean or number a metric makes from one measure. | 4 |
| **secret search** | After the commit, a check of the postrun image's files for the values of the secrets the agent was given. | 3 |
| **service** | An injected dependency, such as the clock or Docker, built once at the entry point, each with a fake. | 8 |
| **stale** | A measure whose content hash no longer matches its measurement today. | 4 |
| **start marker** | The line the run wrapper prints once it starts, from which the agent's timeout runs. | 3 |
| **stat** | How a metric combines scores across iterations: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`. | 4 |
| **task** | The single thing a test case asks of the agent: its initial prompts and measurements live under it. | 2, 4 |
| **test case** | A file in `.thunderjar/test-cases/` that combines a task with the five axes and `iterations`. | 2 |
| **upload queue** | The queue that pushes postrun images, with its own concurrency, so a run's slot frees at commit. | 8 |
| **warm-up** | The head start a permutation's first iteration gets so it can write the prompt cache. | 8 |

## Not supported

- **Codex as a built-in harness.** Dropped in 0.6.0, with no `codex()` helper in `src/`. You can declare your own harness with `declareHarness`.
- **A spending limit.** There's no cost flag or setting. Cost is recorded after each run, never checked, and only the per-run `timeoutSeconds` limits an agent.
- **Multi-turn tasks.** A follow-up prompt in the same session was added and then removed. An initial prompt is one prompt, and the run script runs once.
