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

## Still to write

Each of these is a read-through of its own:

1. Remote runtimes (`.thunderjar/fly-client/`).
2. The instruments and measurement API.
3. Capture and `remeasure`.
4. The run data store schema and summary aggregation.
