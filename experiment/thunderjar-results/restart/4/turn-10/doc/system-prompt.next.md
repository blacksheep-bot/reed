You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "exp" at /tmp/claude-0/s/794509531196/scratchpad/tj/runs/27de5a40/sessions/exp.

- The user's answer lives as fragment files in /tmp/claude-0/s/794509531196/scratchpad/tj/runs/27de5a40/sessions/exp/fragments/reply/, one
  `##` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- /tmp/claude-0/s/794509531196/scratchpad/tj/runs/27de5a40/sessions/exp/fragments/notes/ works the same way and is for you. Keep sources,
  assumptions and anything the next session needs, one topic per fragment.
  Your context is cleared after every reply; anything not in a fragment is
  lost.
- Your chat reply is one line saying what changed. Never put the answer in
  chat.

Every fragment follows, as of the start of this turn. They are NOT in
document order (long-unchanged fragments come first); the document order is
listed at the end.

--- fragments/reply/01-overview.md ---
# How a Thunderjar run works

## Overview: from `thunderjar run <test case>` to recorded results

`thunderjar run` lives in `src/cli/commands/run/run.ts`, and the work is in `src/runNext/`. The code is split into three levels, and each level calls the next.

```mermaid
flowchart TD
  A["cli/index.ts builds Services once"] --> B["run.ts: parse flags, call runCommand"]
  B --> L1["L1 runCommand: resolve test case, preflight"]
  L1 --> L2["L2 runTestCase: plan, ensureImages"]
  L2 --> L3["L3 runManifest: record execution, schedule runs"]
  L3 --> P["runPermutation x N: agent, commit, record, measure, upload"]
```

### Steps

1. **Command.** `run.ts` turns the flags into `RunOptions`. The flags are `--dry-run`, `--build-only`, `--concurrency`, `--json`, `--timings`, `--iterations` and others. `dependencies()` renames the services it was given into `Dependencies`. It builds no new services.
2. **Level 1: `runCommand`** (`runCommand/runCommand.ts`).
   - It starts the displayer and the tracer's root span.
   - It listens for Ctrl+C.
   - `resolveTestCase` finds the `.thunderjar/` root and loads the project config and the test case, applying overrides. It checks that the required env vars are set and hashes each permutation. It also loads the task's measurements. The result is one `TestCaseConfig`.
   - `preflight` runs unless the run is a dry run. It checks that build secrets are set, that `docker login` works for the image store's registry, and that the run data store is usable. This makes a bad setup fail in seconds, before any agent runs.
3. **Level 2: `runTestCase`.**
   - `plan()` is pure. It lays the config out as a `Manifest`: permutations, runs, image names and container names. The execution ID is a ULID passed in.
   - `--dry-run` stops here and the displayer shows the manifest.
   - Otherwise the runtime's `beforeExecution` hook runs, then `ensureImages`, then `runManifest`. `--build-only` stops after `ensureImages`.
   - `afterExecution` runs in a `finally`, however the execution ended.
4. **`ensureImages`.** It handles one prerun image per distinct image hash, up to `buildConcurrency` at a time.
   - If the runtime already has the image, it does nothing.
   - If the image store has it, it pulls it.
   - Otherwise it builds it from the permutation's Dockerfile fragments and pushes it when an image store is configured.
5. **Level 3: `runManifest`.**
   - It records the execution as `running`.
   - It creates an upload queue and a scheduler.
   - The scheduler runs one worker per concurrency slot. Runs start in manifest order. The first run of each permutation gets a prompt-cache warm-up before its other runs start. No new run starts while too many post-run images are waiting to upload.
   - After the runs, it drains the uploads. It then records the execution as `complete`, or as `failed` if any run did not complete, any upload failed, or the run was force quit.
6. **`runPermutation`: one run, one iteration.**
   - **Agent.** It starts a container from the prerun image. The container runs `/thunderjar/thunderjar-run.sh`, which the harness's Dockerfile fragment wrote. Thunderjar wraps it in `timedRun()` to record start, end and exit code in `/thunderjar/run.json`. A timeout kills it.
   - **Collect.** It reads the run record, the harness result file and stderr out of the container.
   - **Commit.** It commits the container as the postrun image.
   - **Secrets.** It searches the postrun image's files for the values of the env vars the agent was given.
   - **Record.** It writes a container run record to the run data store. The record has the execution info, parameters, reply, token costs and secrets found. `result` is still empty at this point.
   - **Upload and measure.** These two start together, because both only read the postrun image.
     - The upload is enqueued if there is an image store.
     - Measuring happens only if the agent completed and the task has measurements. Each measurement runs in a throwaway container from the postrun image.
   - **Re-record.** The record is written again with `result` filled in. `saveSummary` also updates the execution summary after each recorded run.
   - **Cleanup.** The run's container is removed in `finally`.

### Results

Results go into the run data store: SQLite, or Postgres if configured. Each execution has one `ExecutionRecord` and each run has one `ContainerRunRecord`. The record is written once after the commit and again after measuring.

Only `runCommand` and the displayer print. The lower levels write progress into the `ApplicationState`, and `renderRun` draws it, or `--json` prints it. Exit codes: `0` if everything completed, `1` if any run failed, `130` for Ctrl+C and `143` for SIGTERM.

### Not checked

I read the code but did not run it. Later sections should cover the parts I only skimmed or skipped: `hashPermutations` and the image Dockerfile layering (see the `tj-general` skill), the measurement instruments, `uploadQueue` and the scheduler internals.

--- fragments/reply/02-permutations-and-images.md ---
## From test case to permutations and prerun images

`resolveTestCase` does this once per execution. It calls `expandPermutations` (`src/config/permutations.ts`) and then `hashPermutations` (`src/execution/hashPermutations.ts`). `plan()` later copies the results into the `Manifest`.

```mermaid
flowchart TD
  T["Test case: 5 arrays"] --> X["expandPermutations: cross product"]
  X --> LD["Load each parameter once"]
  LD --> RS["resolve() for every parameter"]
  RS --> RF["Render each fragment, hash each parameter"]
  RF --> DF["joinFragments: prerun Dockerfile"]
  RF --> PH["permutationHash"]
  DF --> IH["imageHash"]
```

### Permutations

- A test case has five arrays: `baseImage`, `codeState`, `promptSet`, `harnessModel` and `initialPrompt`. The task is a single value, not an axis.
- The permutations are the cross product of the five arrays. The last axis varies fastest. A test case with array sizes `[1, 1, 2, 2, 2]` has 8 permutations.
- A `harnessModel` entry is a `<harness>/<model ID>` pair. It is split at the first `/`, because a model ID may contain `/`.
- `--iterations` does not add permutations. `plan()` repeats each permutation to make its runs.

### Steps in `hashPermutations`

1. **Load.** Each parameter's `index.ts` declaration is loaded once, however many permutations name it. Initial prompts are loaded from the task's `initial-prompts/` folder.
2. **Resolve.** Every parameter's `resolve` runs first, once, with `ctx.exec` running on the host in the repository root. The result must be JSON-like. If any `resolve` throws or returns something else, a `ConfigError` lists them all and nothing is rendered. For example, a code state can resolve a branch name to a commit.
3. **Render and hash.** Each parameter's Dockerfile fragment is rendered with what it resolved to. Each parameter then gets a hash. Parameters are rendered once and shared between permutations.
4. **Join.** `joinFragments` builds the prerun Dockerfile in this order: base image, `WORKDIR /workspace`, code state, prompt set, a start tag, harness, initial prompt. The harness fragment must write `/thunderjar/thunderjar-run.sh`, or `hashPermutations` reports a problem.
5. **Hash the permutation and the image.** These are the two hashes described below.

### What is hashed

The hashes cover what a parameter outputs, not its source. Editing a comment in a declaration changes nothing. A parameter's hash changes only when what it builds or runs changes. All hashes are SHA-256 hex.

| Hash | Input | What it identifies |
| --- | --- | --- |
| Base image, code state, prompt set | Rendered fragment, the `files/` folder, plus the base image's `runOptions` | The parameter |
| Harness | Fragment rendered with the version and a sample model ID, `requiredEnv`, and `files/` | The parameter. It does not include the model. |
| Initial prompt | Fragment and `timeoutSeconds` | The parameter |
| `permutationHash` | All five parameter hashes, the model ID, and the model settings when there are any | A permutation, and so its runs |
| `imageHash` | The joined Dockerfile, and the `files/` of the four folder parameters | A prerun image |

- A `files/` folder is hashed as sorted paths plus a hash of each file's content. A symlink counts as its target's content, and the folder's own name is left out.
- The harness is hashed with the sample model ID `<modelId>`. It is hashed by what it does with a model, and the model goes into the permutation hash separately. The `imageHash` uses the Dockerfile rendered with the real model.
- Model settings are added to the permutation hash only when a model has some. A model without settings keeps the hash it had before settings existed.

### What the hashes are used for

- **`imageHash`:**
  - Permutations with the same Dockerfile and files share one prerun image. `ensureImages` builds one image per distinct `imageHash`.
  - The `imageHash` also names the image: `<prefix>-prerun:<8 hex>` locally, or `<repository>:prerun-h<8 hex>` in the image store. This is how `ensureImages` finds an existing or stored image to reuse.
  - `purge` uses it to find the images to remove.
  - The harness writes the model ID into the image and the initial prompt writes the prompt. Because of that, permutations that differ in either usually have different images.
- **`permutationHash`:**
  - It is in the run ID `<execution id>-<8 hex>-i<n>`, in the stored postrun image tag, and on the run record.
- **Parameter hashes:**
  - They are shown in the manifest, and each one is written to the run record with its parameter name. This lets runs of the same parameter be compared even when the file has been edited since.

### Not checked

I read the code but did not run it. I did not check the `purge` and `view` code beyond finding where `imageHash` is used, and I did not read the code that writes the run record.

--- fragments/reply/03-container-run.md ---
## One container run: execute, collect, commit

`runPermutation` (`src/runNext/runPermutation/runPermutation.ts`) does the work in `runContainer`. The Docker calls are in `src/docker/docker.ts`. The script the container runs is built in `src/execution/runScript.ts`.

```mermaid
flowchart TD
  P["Prerun image"] --> R["docker run: timedRun script"]
  R --> S{"How did it stop?"}
  S -->|never started| N["Record failedToStart, no commit"]
  S -->|exited or killed at timeout| C["Collect: run.json, result.json, stderr.log"]
  C --> M["docker commit into postrun image"]
  M --> Q["Secret search, then record"]
```

### What the container executes

- The container is started from the prerun image with `docker run --name <container> --entrypoint sh <image> -c <script>`. The image's own entrypoint is replaced.
- The script is `timedRun()`. It is a small wrapper around `sh /thunderjar/thunderjar-run.sh`, the file the harness's Dockerfile fragment wrote. In order, the wrapper:
  1. Writes `{"startedAt": ...}` to `/thunderjar/run.json`.
  2. Deletes `/thunderjar/result.json`, so any result is from this run.
  3. Prints the line `thunderjar: run script started`.
  4. Runs the harness script with its stderr sent to `/thunderjar/stderr.log`.
  5. Rewrites `run.json` with `startedAt`, `finishedAt` and `exitCode`.
- The wrapper's own exit code is always 0, even when the agent fails. The agent's exit code is only in `run.json`.
- Environment variables are passed in several ways:
  - Names in `env` and `secretEnv` are passed as `-e NAME`. Docker copies the value from Thunderjar's environment, so a secret is never on a command line.
  - The test case's `env` is passed as `-e NAME=value`. These values are not secret.
  - The permutation's `runOptions` go before the image.
- **Timeout.**
  - The timeout does not start at `docker run`. It starts when the start-marker line arrives on the container's output, so slow image start-up does not count.
  - If the marker takes too long, the run is given up as `notStarted`. The limit is 600 s unless `THUNDERJAR_START_TIMEOUT_SECONDS` is set.
  - At the timeout, `docker kill` stops the container, with up to 3 attempts. The container is kept stopped for the collect step.
- `docker run` ends in one of three ways:
  - `exited`.
  - `timedOut`.
  - `notStarted`.
- If `docker run` itself fails, it throws and the run is `crashed`.
- A force quit removes the container, and the run is `abandoned`.

### What is collected

- A `notStarted` run is recorded with `failedToStart` and the reason. It is `crashed`, and nothing is committed.
- Otherwise three files are read out of the stopped container:
  - `/thunderjar/run.json` becomes the `execution`: start and end times, exit code, `timedOut`, `timeoutSeconds`. For a killed run, the end is the kill time and the exit code is `null`. If `run.json` has no valid start, or no valid finish for a run that was not killed, the run is `crashed`.
  - `/thunderjar/result.json` is the harness's result file. It is `null` if the agent wrote none. Later it supplies the reply and the token costs.
  - `/thunderjar/stderr.log` is kept, shortened, as `harnessStderr`.
- The outcome follows from `run.json`:
  - `timedOut` if it was killed.
  - `crashed` if the exit code is non-zero.
  - `completed` otherwise.

### How the postrun image is made

1. **Commit.** `commitContainer` runs `docker commit` on the stopped container, giving the postrun image `run.postrunImage`.
   - This happens for `completed`, `crashed` and `timedOut` runs. The agent's files are kept even when the run failed.
   - The `/thunderjar/` files are committed too, since they are in the container's filesystem.
2. **Entrypoint and command.** The commit uses `--change` to set the entrypoint and command back to the prerun image's. Starting the postrun image therefore does not run the agent again. Measurement containers rely on this.
3. **Environment.** The commit keeps only the prerun image's own variables.
   - Plain `docker commit` would save every variable the container was given, including API keys, into the image config. That config is pushed with the image.
   - Only the variable names are read from the container. Their values never leave Docker.
   - The test case's non-secret `env` is set again afterwards, so the image keeps it.
4. **Secret search.** Next, if the agent was given any variables by name, `searchForSecrets` looks through the postrun image's files for their values. Names and paths found go on the record as `secretsFound`. If the search itself fails, `secretSearchFailed` is set. This happens before any push.
5. **Record and use.** Then the container run record is written.
   - Its `postrunImage` is the stored reference if an image store is configured, and the local name otherwise.
   - The upload is enqueued if an image store is configured.
   - Measurements start from the same image, each in a throwaway container named `<container>-measure-<n>`.
6. **Cleanup.** The run's own container is removed in `finally`.

### Not checked

I read the code but did not run it. I did not read `parseExecution`'s `turns` handling beyond its validation, how `collectReply` and `collectTokenCosts` read the result file, `scrubbedEnvChanges` or `searchForSecrets`. `src/execution/containerRun.ts` has an older version of the same run, collect and commit steps. I did not check whether `runPermutation` still uses it.

--- fragments/reply/04-measurements.md ---
## Measurements: declared, executed, turned into numbers

A measurement scores one container run. It is declared on the task, runs against the postrun image, and is stored on the run record. The numbers you see are computed later, from the stored values.

```mermaid
flowchart TD
  D["tasks/&lt;task&gt;/measurements/*.ts"] --> L["checkMeasurements: validate, contentHash"]
  L --> M["measureContainerRun after the commit"]
  M --> C["Instrument logic on the host"]
  C --> K["Commands in a throwaway container"]
  M --> S["Stored per run: RecordedMeasure"]
  S --> A["aggregatePermutation: metric scores combined by stat"]
  A --> V["show and view summary"]
```

### How they are declared

- Each file in `tasks/<task>/measurements/` is one measurement, named by its file name. A file name with another dot, such as `isPrime.test.ts`, is a file that comes with a measurement, not a measurement.
- A file calls `declareMeasurement({ instrument, config, metrics })`.
  - `instrument` is one of the built-ins: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`.
  - `config` is checked by the instrument's `checkConfig`. A config field the instrument lists as a bundled file, such as a `bunTestFile` test, must exist next to the measurement.
  - `metrics` is an object by metric name. Each metric has a `stat` (`rate`, `count`, `mean`, `median`, `min`, `max` or `sum`), an optional `better` (`higher` or `lower`), and an optional `score` function.
- `score` turns the instrument's value into a boolean or a number. If it is left out, the instrument's default score is used. `shell` scores whether the exit code is 0. An instrument with no default score needs a `score`. `rate` and `count` combine booleans. The other stats combine numbers. Both the types and the loader check this.
- `resolveTestCase` loads them with `loadMeasurements`. Every problem is collected and thrown together as one `ConfigError`.
- Each measurement gets a `contentHash`. It covers the instrument, the instrument's value version, the config, and the hash of each bundled file. It does not cover the name or the metrics.

### Where they run

- Measuring happens in `runPermutation`, after the commit, and only if the agent run `completed` and the task has measurements. It runs at the same time as the upload.
- The instrument's logic runs on the host, in the Thunderjar process. What it asks of its `MeasurementContext` is what runs in a container. The calls are `exec`, `readFile`, `writeFile` and `glob`. `skillsInvoked` and `toolCalls` also run in the container, using the harness's collectors.
- The container is a new one started from the postrun image, named `<container>-measure-<n>`.
  - It runs through `openShellSession`, which is one `docker run --interactive` with a shell inside. Each context call is one command in that shell, not a new `docker exec`. This matters on a remote runtime.
  - Its working directory is the one the agent worked in.
  - The run's variables are passed in by name, since the postrun image has them blank. Secrets are safe here, because the container is removed afterwards and never committed.
  - Nothing it writes reaches the postrun image.
- The measurements of one run share one container.
  - They run one after another in declared order, so what one writes, the next sees.
  - Instruments with `usesContainer: false` read only the recorded reply and result file. They get a context with no container, and asking it for files throws.
  - These run at the same time as the container ones.
- If an instrument throws, its measure is `erroredWhileMeasuring`, and the others are still taken. If a container can't be opened or closed, measuring the run fails and no measures are saved.
- A force quit removes the measurement containers, and the run's measures are not saved.

### What is stored

The result is `result: Record<name, RecordedMeasure>` on the container run record. Each measure has the instrument, the `contentHash`, `measuredAt`, and an `outcome`:

| Outcome | Meaning |
| --- | --- |
| `measured` | `data` holds the instrument's value, such as `{ exitCode, stdout, stdoutTruncated }` for `shell` (stdout is cut at 64 KiB). |
| `skipped` | There was nothing to measure, with an optional reason. |
| `erroredWhileMeasuring` | The instrument failed. Its error message is stored. |

The record is written again with `result` filled in. `run` prints each measure under its run as `name: value`. This is the raw value, not a score.

### How the stored values become numbers

`summariseExecution` calls `aggregatePermutation` for each permutation. It runs when `show` or `view` read the results, and `saveSummary` also stores a copy after each recorded run.

1. **Pick the values.** For each measurement the task declares today, each iteration's stored measure is checked. It is left out, with a reason, if it was never measured, `skipped`, `erroredWhileMeasuring`, or `stale`. A measure is stale when its `contentHash` differs from the one computed now. Measures the task no longer declares are ignored.
2. **Score.** `scoreOf` applies each metric's `score` or the default to the stored value.
   - `undefined` means not applicable, and that iteration is left out of that metric.
   - A throw, or a result that is not a finite number or not the kind its `stat` combines, is a failed score. It is left out and counted with its reason.
3. **Combine.** The remaining scores are combined by the metric's `stat`. Booleans count as 1 and 0, so `rate` is the mean and `count` is the sum. The value is `undefined` if no scores remain.
4. **Report.** Each metric has its `value`, how many iterations were applicable, not applicable and failed, and the `better` direction. Each measurement has how many iterations were measured. Every left-out iteration is listed with why, by run name.

Nothing is filled in with zero. A run that couldn't be measured is left out of the rate and not counted as a failure. The counts show how many iterations each number is based on.

Because scoring happens on read, you can change a `score` or a `stat` and see new numbers without re-running. Changing the instrument, its config or a bundled file changes `contentHash` and makes older measures stale. `remeasure` can take them again from the postrun image, if it hasn't been purged.

### Not checked

I read the code but did not run it. I read `shell` closely and skipped the other instruments' `evaluate` logic. I did not read `remeasure`, how `show` and `view` lay out the summary, or `shellSession`'s script beyond how it starts the container.

--- fragments/reply/05-configuration.md ---
## Configuration: `thunderjar.config.ts`, run data, environment variables

`.thunderjar/thunderjar.config.ts` is loaded by `loadProjectConfig` (`src/config/projectConfig.ts`). Its default export is `declareConfig({...})`. Every problem is collected and thrown together as one `ConfigError`.

### What goes in the config

| Field | Required | What it does | Default |
| --- | --- | --- | --- |
| `imageStore` | yes | `{ repository, deleteCommand? }` or `null`. Prerun and postrun images are pushed to the repository, using your `docker login`. `null` keeps images in the local daemon and needs no login. `deleteCommand` is run by `purge image` with the image reference as its last argument, for registries that refuse the standard delete. | none, you must give it |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | none, you must give it |
| `build` | no | `secrets: [{ id, env }]` passed as `docker build --secret`. `ssh: true` passes your SSH agent. `concurrency` is how many prerun images build at once. | no secrets, no SSH, 1 |
| `runtime` | no | `command` is put in front of every `docker` subcommand, e.g. `["docker", "--context", "cloud"]`. `concurrency` is how many containers run at once. `beforeExecution` and `afterExecution` are commands run once per execution. | the local Docker daemon, 1 |

- A `runtime` needs an `imageStore`, because the runtime pulls the images it runs from the store. Without one the config is rejected.
- `runtime.runner` was removed and is rejected. `beforeRun` and `afterRun` are the old names of the two hooks. They still work and give a deprecation warning. Giving both names for one hook is an error.
- `preflight` checks that every `build.secrets` variable is set, so a missing one fails before anything is built.
- Hooks are given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`. `beforeExecution` failing stops the run. `afterExecution` runs however the execution ended, except when `beforeExecution` failed. `--dry-run` runs neither.
- Concurrency is taken from `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then `runtime.concurrency`, then 1.

### Where run data is stored

`openStore` (`src/cli/dataDir.ts`) picks the store, in this order:

1. **`--data-dir <dir>`.** A SQLite file `runs.sqlite` in that folder, resolved against the current directory. The config's `runDataStore` is not read.
2. **`sqliteStore({ path })`.** A SQLite file. A relative path is resolved against the project folder, the one that holds `.thunderjar/`, not against `.thunderjar/` and not against the current directory.
3. **`postgresStore({ urlEnv })`.**
   - The connection URL is read from the variable `urlEnv` names, so no credential is in the config. If it is unset, the command fails and suggests `--data-dir`.
   - Tables are in `schema`, default `thunderjar`.
   - `thunderjar db migrate` creates and updates the tables, using the URL in `adminUrlEnv`, default `THUNDERJAR_DB_URL_ADMIN`. The `urlEnv` URL needs only select, insert and update.

Each execution has one `ExecutionRecord` and each run has one `ContainerRunRecord`, as described in the overview. Besides the store, `run` writes a diagnostic log to `.thunderjar/logs/<time>-<command>.log`. Outside a project there is no log unless `--log-file` is given.

### Environment variables that affect a run

Values are read from the shell that runs Thunderjar. Variables that Thunderjar passes into containers by name are copied by Docker, so a secret is never on a command line.

| Variable | Set by | Effect | Default |
| --- | --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | you | Containers run at once. `--concurrency` wins over it, and it wins over `runtime.concurrency`. Ignored if it is not a whole number of 1 or more. Hooks are also given it, set to the concurrency in use. | the runtime's, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | you | New runs wait while more postrun images than this are waiting to upload. 0 or more. | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | you | Postrun images pushed at once. | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | you | How long a permutation's first run has before its other runs start, for the prompt cache. 0 or more. The test harness sets 0. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | you | How long a container may take to print its start marker before the run is `notStarted`. The agent's own timeout starts after the marker. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | you | How long the search of the postrun image for secret values may take before it is given up. The record then has `secretSearchFailed`. | 120 |
| `THUNDERJAR_DOCKER` | you | The program used as `docker` on the host. Not used for the `runtime.command`. | `docker` |
| `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONTAINERS` | Thunderjar | Given to the `beforeExecution` and `afterExecution` hooks only. | n/a |
| The variable named by `postgresStore`'s `urlEnv` | you | The Postgres URL for the run data store. `THUNDERJAR_DB_URL` in the examples. | none |
| `THUNDERJAR_DB_URL_ADMIN`, or the name in `adminUrlEnv` | you | The URL `db migrate` uses. Not used by `run`. | `THUNDERJAR_DB_URL_ADMIN` |
| Each `build.secrets[].env` | you | The build secret's value. `run` stops if it is unset or empty. | none |
| Each harness's `requiredEnv` | you | Names the harness needs, such as an API key. An entry can be `{ oneOf: [...] }`, where the first one set is passed. `run` stops if none is set. An empty value counts as unset. | none |
| Each test case's `secretEnv` | you | More names passed to the agent's container. `run` stops if one is unset. Their values are searched for in the postrun image. | none |
| The test case's `env` | the config file | Names and values passed to the container. Not secret and not hashed. They stay in the postrun image. | none |
| `THUNDERJAR_LOG_FILE` | you | Same as `--log-file`. An empty value means no file. | `.thunderjar/logs/` |
| `THUNDERJAR_LOG_LEVEL` | you | Same as `--log-level`: `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace`. `--verbose` means `debug`. | `info` |
| `HONEYCOMB_API_KEY` | you | Turns tracing on. Spans go to the Honeycomb dataset `thunderjar`. | tracing off |
| `HONEYCOMB_API_ENDPOINT` | you | Where spans are sent, passed to the Honeycomb sender. | the sender's default |
| `DOCKER_CONFIG`, `HOME` | your system | The folder of Docker's `config.json`, used to check for registry credentials. | `~/.docker` |
| `TMPDIR` | your system | Where build contexts and copied files are put on the host. | `/tmp` |
| `NO_COLOR`, `FORCE_COLOR`, `TERM` | your system | Colour of the displayer's output. `NO_COLOR` wins, then `FORCE_COLOR`, then whether stdout is a terminal that is not `TERM=dumb`. | by terminal |
| `PATH`, and anything else | your system | Passed on to the programs Thunderjar starts: `docker`, the runtime and its hooks. | n/a |

- The test case's `env` and the harness's variables are in the container, not Thunderjar's own settings, so they are listed only for completeness.
- The variables `run` itself does not use are left out: `THUNDERJAR_CAPTURE`, `THUNDERJAR_CAPTURE_STORE` and `THUNDERJAR_CAPTURE_LOG_LEVEL` for `capture`, `SUPABASE_URL` and `SUPABASE_ANON_KEY` for `view`, and `THUNDERJAR_SUBJECT`, which the `bunTestFile` instrument sets inside the measurement container.

### Not checked

I read the code but did not run it. I did not check the `HONEYCOMB_API_ENDPOINT` default inside `honeycombSender`, what `thunderjar doctor` checks, or how `view` and `db` use their variables beyond finding where they are read. A harness may read more variables inside its own container. Those are not Thunderjar settings and are not listed.

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

--- fragments/reply/06-remote-runtimes.md ---
## Remote runtimes: containers on another machine

A remote runtime is set by `runtime.command` in the config, for example `["docker", "--context", "cloud"]`. Thunderjar puts that command in front of every Docker subcommand it runs for the execution. The run steps stay the same. What changes is which machine each step runs on, and how images get there.

```mermaid
flowchart TD
  H["Host: thunderjar process"] -->|"beforeExecution hook"| RT["Runtime: remote Docker daemon"]
  H -->|"asks: is the image in the store?"| REG[("Image store")]
  RT -->|"pull, or build then push"| REG
  H -->|"docker run / cp / commit / kill"| RT
  RT -->|"push postrun image"| REG
  H -->|"records"| DB[("Run data store")]
```

### Two Docker handles

`cli/index.ts` builds two Docker services once. With no `runtime`, both are the local daemon.

- **Host Docker** is your machine's daemon. It is used for two registry questions only: `preflight` checks its `docker login` (`checkLogin`), and `ensureImages` asks whether the image store has a prerun image (`inRegistry`). The probe in `doctor` also builds and pushes on the local daemon.
- **Runtime Docker** is `createDockerService(command, { remote: true })`. Everything else goes through it: build, push, pull, `run`, `kill`, `cp`, `commit`, `rm`, the measurement containers and the secret search.

Thunderjar's own process stays on the host. It reads the container's files with `docker cp` through the runtime, and the run data store is written from the host.

### Where each step happens

1. **Hook.** `beforeExecution` runs on the host, once, with the execution ID, the concurrency and the number of containers. It is the place to start and size a cloud machine. `afterExecution` releases it, however the execution ended.
2. **Prerun images.** `ensureImages` asks the runtime what it already has, then decides for each image:
   - The runtime has it: nothing to do.
   - The image store has it, according to the host: the runtime pulls it.
   - Otherwise: the runtime builds it from the build context, which is sent to the daemon, and pushes it to the image store. The push also tags it with the stored name that its containers start from.
   - Build secrets and `ssh: true` are passed to that remote `docker build`.
3. **Run.** `docker run --pull missing` goes through the runtime. A remote runtime may pull an image it lacks. The local daemon is told `--pull never`, because its images are built there.
4. **Collect and commit.** `docker cp` and `docker commit` also go through the runtime, so the postrun image is on the remote machine.
5. **Upload.** The runtime pushes the postrun image to the image store. The host never holds it. This is why a `runtime` needs an `imageStore`: the store is how images get to and from the runtime.
6. **Measure and secret search.** The measurement container and the secret search start from the postrun image on the runtime. Each measurement call is one command in a single `docker run --interactive` shell session. A new `docker exec` for each call would cost a network round trip each time.

### What differs from a local run

- **The timeout starts at the marker.** The agent's timeout starts when `thunderjar: run script started` arrives. Pulling the image and starting a cloud machine are not counted. If the marker takes longer than 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), the run is `notStarted`.
- **Registry login is on the runtime.** The runtime pulls and pushes by itself, so it must be logged in to the image store's registry. Thunderjar sends no credentials to it. `preflight` checks the host's `docker login`, not the runtime's. `thunderjar doctor` builds a tiny probe image on the host, pushes it, and pulls it through the runtime, to find a missing login before a run.
- **Concurrency is the runtime's.** `runtime.concurrency` sets how many containers run at once. `--concurrency` and `THUNDERJAR_CONCURRENCY` override it.
- **Disk is logged.** Before and after the runs, `runManifest` logs `docker system df` for the runtime, to the log file. It does this only when the runtime is not the host's daemon. Nothing else watches the remote disk.
- **Stragglers are cleaned up.** After a run that gave up before its container started, `removeContainersNamed` removes any container of this execution that the runtime created late.
- **Ctrl+C.** The run stops at once and removes the execution's containers on the runtime by name prefix. It then runs `afterExecution`.
- **Slow starts and stuck connections.** `docker kill` is tried up to 3 times. If the runtime can't be reached, the local `docker` process is killed so the run does not hang. A process such as the `ssh` that reaches the runtime can keep the output pipe open after the container ends, and Thunderjar does not wait on it.

### Not checked

I read the code and ran none of it, and I did not try a remote daemon. I did not read how `purge` and `remeasure` reach the runtime, or whether other commands use the host handle. `src/cli/HUMANS.md` still says a command given `--local` uses `hostDocker`, but no `--local` option exists in `src`, so I left it out.

--- fragments/reply/07-ctrl-c.md ---
## Ctrl+C in the middle of a run

Ctrl+C and SIGTERM do the same thing. There is no graceful wind-down: everything stops at once, and the run exits 130 for Ctrl+C or 143 for SIGTERM.

```mermaid
flowchart TD
  S["SIGINT or SIGTERM"] --> F["forceQuit signal aborts"]
  F --> RC["runCommand: print notice, remove the execution's containers, run afterExecution"]
  F --> LV["Each level stops its own work"]
  RC --> X["Return 130 or 143 without waiting for the rest"]
  LV --> R["Runs recorded as abandoned, execution recorded as failed"]
```

### How the signal travels

- `runCommand` starts listening for SIGINT and SIGTERM when it begins and stops in `finally`. No other command listens, because a SIGINT listener replaces Node's default exit.
- A signal aborts one `forceQuit` signal. Its `reason` is the first signal received, which picks the exit code. A second signal changes nothing: aborting twice does nothing.
- The terminal also sends Ctrl+C to the `docker` child processes, since they share Thunderjar's process group. They would stop anyway.

### What `runCommand` does at once

1. Sets `stopping` in the run state and an error `Interrupted (SIGINT)`.
2. A dry run, or a run with no manifest yet, returns the exit code now.
3. Otherwise it prints `Interrupted (SIGINT): stopping execution <id>'s containers.` to stderr.
4. It removes every container of this execution on the runtime, by name prefix.
5. It runs `afterExecution` once, so a cloud machine is released.
6. It returns the exit code. It does not wait for the levels below to finish. `run.ts` then calls `process.exit` for a code of 128 or more.

### What each stage does

| Where the run is | What happens |
| --- | --- |
| Image not yet built or pulled | `ensureImages` starts no more builds or pulls. Those images are `skipped`. |
| Run waiting for a slot, a warm-up or the upload backlog | It never starts. It is recorded as `abandoned` with `beforeStart`. |
| Agent running | Its container is removed, which ends `docker run`. The run is `abandoned` with `running`. There is no commit and no postrun image. |
| Committed, measuring | The measurement containers are removed. The run's measures are not saved, and its error says that measuring was cancelled. |
| Committed, in the upload queue | No new push starts and pushes in progress are cancelled. Each image not pushed is a failure with the reason `cancelled`. `drain()` returns at once. |

- An abandoned run still gets a container run record, with `exitCode: null` and the `abandoned` marker, unless recording it fails. `show` reads the marker as `abandoned before it started` or `abandoned`.
- A run that was already committed keeps its record and its postrun image. A run that was `abandoned` while running has no postrun image, so `remeasure` and `checkout` refuse it.
- Every run's own container is also removed in its `finally`.

### How the execution ends

`runManifest` still runs its `finally` as the runs unwind. It removes late containers, logs disk use, and records the execution as `failed`, because it was force quit. `runTestCase` runs `afterExecution` in its `finally`. This is the second run of the hook. `runCommand` has already run it, so the code notes that it runs once. I did not check how the two are kept from both running it.

### Not checked

I read the code but did not run it or press Ctrl+C. I did not check how the hook is kept from running twice, how a second Ctrl+C behaves beyond the abort being a no-op, or what happens when the signal comes during `resolveTestCase` or `preflight`. Then there is no manifest, so `runCommand` returns the exit code and the cleanup does not run.

--- fragments/reply/08-roadmap.md ---
## Roadmap: what is planned for `run`, the CLI and measurements

This comes from `project-md/roadmap.md`. It is a planning list, not a record of what is built. Some items may already exist. For example, the Ctrl+C section above shows that part of "graceful run abort" is done, and `remeasure` is described there as existing although the roadmap calls it "planned, not built". The file marks items with emoji (‼️, 🍳, 😴, 👐, 🪖) and does not say what they mean, so they are left out here.

### The `run` command

- **Show image build status in the table.** This is GitHub issue 157.
- **`--max-cost`.** It would stop starting new iterations once a cost has been spent.
- **Rerun only the failed iterations** of an execution.
- **Spend cap.** Stop an execution once it passes a token cost limit. This is listed under general functionality, and is close to `--max-cost`.
- **Graceful abort.** If a run is stopped with Ctrl+C, it should still save the images it already had.
- **Arbitrary test case runs.** For example `thunderjar run the-test-case --harness-model="claude-code/haiku,opencode/haiku"`, which overrides the test case's models from the command line.
- **Remove `--local`.** Use an environment variable with several configurations instead.
- **Network policy** for run containers.
- **MCP calls.** A fake MCP server that records what was called and with what.

### Remote runs

These also affect `run`.

- **Faster pushing.** Pushing postrun images often becomes the bottleneck.
- **A schedule built from the manifest.** The permutation list becomes a manifest that decides when things run, so that not all postrun images push at once.
- **Use subscriptions** to do runs.
- **Batch runs.** Schedule several test cases in one big batch.

### The rest of the CLI

- **`checkout`.** For a given run, take the saved postrun image, run it and SSH inside, to investigate.
- **`remeasure`.** Apply the current measurements to past postrun images. The roadmap says "planned, not built".
- **`restore`.** Give a run's end state as a local branch. It is also "planned, not built", and the file asks for a better name.
- **Purging.** Remove prerun and postrun images from the local and container stores, and capture refs from local and remote.
- **Browser view.** Show the agent's transcript, its code diff and its final output.

### Measurements

- **Instruments.**
  - **Skill invoked.** It detects whether a skill was invoked and needs configuration for each harness.
  - **Tool call.** The same, for tool calls.
  - **Conversation contains.** Search the agent's session logs for certain text.
  - **Commits.** A helper that lists a run's commits so each can be checked. For example, a red-green TDD check could require that commit 1 touched only the test and commit 2 touched only the source file.
- **Docs.** A guide on writing measurements (instrument, then metrics, then stat) is marked as wanted.
- **Related helpers.** `codeStateAtTagOrBranch`, `codeStateAtCommit`, `promptSetAtTagOrBranch` and `promptSetAtCommit`. Also shipping `codex`, `copilot` and `opencode` harness helpers like `claudeCode`, since their reply and token cost parsing now lives in project files.

### Not checked

I read only `project-md/roadmap.md`. I did not check which items already exist in the code. Several of the measurement instruments listed as future work (`skillInvoked`, `toolCalled`, `commits`) are in the built-in list in the measurements section above, so that part of the file is out of date. I did not find a legend for the emoji.

--- fragments/reply/09-run-design.md ---
## Run design

This summarises `project-md/human-safe-space/refactor-work/architecture-plan.md`, the plan for the `run` refactor. The plan marks each item **Decided**, **Suggested** (not agreed) or **Open**, and those marks are kept here. The sections above describe the code as I read it. This one describes the plan, and the two differ in places (see the end).

```mermaid
flowchart TD
  M["main: builds Dependencies once"] --> L1["L1 runCommand"]
  L1 --> L2["L2 runTestCase"]
  L2 --> L3["L3 runManifest"]
  L3 --> S["Scheduler"]
  S --> P["runPermutation x N"]
  P --> U["UploadQueue"]
```

### The levels

- **Level 1, `runCommand(name, options, deps)`.** Decided.
  - It looks up the test case on the filesystem (`resolveTestCase`) and splits the options into three kinds:
    - Overrides (`--iterations`, `--harness-model`) are merged into `TestCaseConfig`.
    - Mode (`--dry-run`, `--build-only`) goes to level 2 and never enters the config. The modes are `full`, `dry-run` and `build-only`.
    - Output (`--json`) sets the displayer's mode and goes no further down.
  - It owns the displayer: it starts it, and stops it in `finally`. Lower levels only write to the state.
- **Level 2, `runTestCase(config, deps, mode)`.** Decided.
  - It calls `plan`, writes the manifest to the state, and returns for `dry-run`. Otherwise it calls `ensureImages`, returns for `build-only`, and otherwise calls `runManifest`.
  - `plan(config, { concurrency })` is pure. Decided.
- **Manifest.** The permutations and the image each needs. Decided.
  - Suggested contents: execution ID (a ULID), test case name, concurrency, and each permutation's hash, parameters (value, apply function string, hash, in layer order) and pre-run image. Each run has an ID `<execution id>-<permutation hash>-i<n>`.
  - "Needs building" is not in it. It lists every image, and `ensureImages` works out which are missing. This keeps `plan` pure, but `--dry-run` shows the images needed, not the ones that would be built.
  - Concurrency is in the manifest. Its value comes from an environment variable through `Env`. Level 2 passes it to `plan`. Decided, with the passing Suggested.
- **`ensureImages`.** Builds the pre-run images that don't exist. Decided. The host checks which exist on the remote, and the runtime pulls or builds the rest.
- **Level 3, `runManifest(manifest, deps)`.** Decided.
  - It creates an upload queue and a scheduler, runs every run through the scheduler, then waits for `uploads.drain()`.
- **`runPermutation(run, deps, uploads)`.** Decided.
  - It starts a container from the pre-run image, injects secrets from `Env`, runs the agent and waits. It then commits the post-run image.
  - Upload and measurement start in parallel from the commit. Measuring runs in a throwaway container from the post-run image, so the uploaded image is what the agent left.
  - The upload goes through the `UploadQueue`, so the run's slot frees at once.
  - Crashed and timed-out runs are not measured but are recorded. A run record has cost, tokens and wall-clock time.
  - **Open:** if a measurement fails, is that a run status or only a missing metric?

### The services

- **Composition.** Pure DI with no framework. Decided.
  - `main` is the only place that reads `process.env` or builds real adapters. It builds every service up front, and constructing a Docker service connects to nothing, so a dry run pays nothing.
- **`Dependencies`.** `env`, `clock`, `random`, `fs`, `hostDocker`, `runtimeDocker`, `logger`, `state`, `stdout`, `stderr`, `displayer`, `interrupts` and `runStore`.
  - `env` holds settings read from `process.env`: concurrency, the upload backlog cap, the log path and secrets.
  - `runStore` is the run data store, which the plan says is Postgres, reached from the runtime machine.
  - Each function takes only the services it uses, for example `runPermutation` takes `runtimeDocker`, `runStore`, `env`, `clock`, `logger` and `state`.
- **Two Docker services.** `hostDocker` and `runtimeDocker` are two instances of one `DockerService`. Decided.
  - The host is where you type `thunderjar run`. The runtime is where containers run, set from the config. For a local run both point at the same daemon. In tests both are a `FakeDockerService`, and a test can check which one got each call.
  - Suggested split: the host only inspects which images exist on the remote. The runtime builds, pulls, starts the container, commits and pushes.
  - Suggested: there is no separate registry service. Registry calls are methods on `DockerService`.
- **State and displayer.** Decided.
  - Lower levels write to the run state and never print. An injected displayer shows it: interactive polls every second, and `--json` prints once on exit. `--dry-run` goes through the displayer too.
  - **Open:** what the JSON holds (final `RunState`, `RunRecord[]` or a new shape), and where the log path lives.
- **Interrupts.** Suggested. It is not specific to `run`. It turns Ctrl+C into two abort signals, `windDown` (first Ctrl+C: finish what started, start nothing new) and `forceQuit` (second: stop everything).
  - The scheduler listens to `windDown`. `runPermutation` listens to `windDown` until the commit and `forceQuit` after it. The upload queue listens to `forceQuit`.
  - `FakeInterrupts.press()` triggers it in tests.
- **`UploadQueue`.** Suggested. A separate queue with its own concurrency limit, with `enqueue`, `backlog` and `drain`.

### The scheduler

- **Workers.** It runs each task itself, with one worker per concurrency slot. A worker starts its next run only when its current one ends. Decided.
- **Prompt-cache grouping.** Suggested. Iterations of one permutation run close together. The first gets a few seconds (5 s in the sketch) to write the cache before the rest start.
- **Backpressure.** Suggested. New runs wait while `uploads.backlog()` is over `uploadBacklogCap`, polled every second in the sketch.
- **`windDown`.** No new run starts after the first Ctrl+C.
- **`runPermutation` must never throw.** It returns a `RunRecord` with a crashed status. A throw would kill that worker and reject `Promise.all` early while other workers kept running containers.
- **Open:** a worker waits when the next run's permutation is still warming up. Should it pick the next run that is ready instead? Waiting is simpler but wastes slots.

### How the plan differs from the code

- **Ctrl+C.** The plan has two stages: the first stops new work and lets committed runs finish measuring and uploading, and the second force quits. The code in the Ctrl+C section has one stage, which abandons everything at once. I did not check whether a `windDown` signal exists in the code.
- **Run data store.** The plan names Postgres. The configuration section says SQLite or Postgres.
- **Names.** The plan's `deps.state`, `deps.displayer` and `runStore` may not match the code's `ApplicationState`, displayer and `RunDataStore`. I did not compare them.

### Not checked

I read only `architecture-plan.md`, not `interrupts.md`, and did not compare the plan with the code beyond the points above.

--- fragments/notes/sources.md ---
Sources: src/runNext/* (AGENTS.md, runCommand, runTestCase, plan, ensureImages, runManifest, runPermutation, scheduler), src/execution/runScript.ts, src/cli/commands/run/run.ts. Not read: hashPermutations, measure.ts, instruments, uploadQueue, services/RunDataStore. Note src/execution/planExecution.ts is still used by resolveTestCase.

Also read for section 2: src/execution/hashPermutations.ts, src/config/permutations.ts, src/execution/images.ts, prerunDockerfile.ts (joinFragments). Not read: purge internals, run record writer, renderFragment.

Section 3 (03-container-run.md): read runPermutation.ts, execution/runScript.ts, execution/containerRun.ts (parseExecution), docker/docker.ts (runContainer, commitContainer). Not read: scrubbedEnvChanges, searchForSecrets, collectReply.

Section 4 (04-measurements.md): read execution/measure.ts, measurementContext.ts, aggregate.ts, scoreOf.ts, executionSummary.ts (types only), config/measurements.ts, instruments/instrument.ts, instruments.ts, shell.ts, api/declarations.ts (declareMeasurement), runPermutation.ts 245-290, showMeasures.ts, saveSummary.ts. Not read: remeasure, other instruments, shellSession internals, show/view rendering.

Section 5 (05-configuration.md): read config/projectConfig.ts, cli/dataDir.ts, cli/index.ts (settings), cli/program.ts (log opts), api/declarations.ts 880-1120, requiredEnv.ts, runtimeHooks.ts, colour.ts, secretSearch.ts/docker.ts timeouts, runNext/AGENTS.md env table. Not read: honeycombSender, doctor, db migrate. Excluded capture/view/test-only env vars.

Section 6 (06-remote-runtimes.md): read execution/runtimeProbe.ts, runtimeHooks.ts, docker/docker.ts (runtime fns), services/Docker createDockerService, cli/index.ts, ensureImages.ts, runManifest.ts 45-135, uploadQueue head, doctor.ts grep, tj-config skill. Not read: host login preflight code, purge/remeasure.

Section 7 (07-ctrl-c.md): read runNext/AGENTS.md Ctrl+C, runCommand.ts, runPermutation.ts 96-300, runManifest.ts, scheduler.ts, uploadQueue.ts, services/Interrupts, Io.onStop, run.ts exit. Not read: runHook once-guard, docker.run kill internals.

Section 8 (08-roadmap.md): read only repo project-md/roadmap.md. No emoji legend found. reply order now ends with 08-roadmap.md.

Section 9 (09-run-design.md): read only project-md/human-safe-space/refactor-work/architecture-plan.md (not interrupts.md). Keeps Decided/Suggested/Open marks.

Section 6 re-checked against src (docker.ts, services/Docker, ensureImages, runManifest, runCommand preflight, runtimeProbe, doctor). Found no planned/removed items; fixed host-Docker bullet (preflight checkLogin) and Not checked. HUMANS.md mentions a --local option absent from src.

reply order: 01-overview.md, 02-permutations-and-images.md, 03-container-run.md, 04-measurements.md, 05-configuration.md, 06-remote-runtimes.md, 07-ctrl-c.md, 08-roadmap.md, 09-run-design.md
notes order: sources.md
