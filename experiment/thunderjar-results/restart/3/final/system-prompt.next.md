You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "exp" at /tmp/claude-0/s/794509531196/scratchpad/tj/runs/3243a66f/sessions/exp.

- The user's answer lives as fragment files in /tmp/claude-0/s/794509531196/scratchpad/tj/runs/3243a66f/sessions/exp/fragments/reply/, one
  `##` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- /tmp/claude-0/s/794509531196/scratchpad/tj/runs/3243a66f/sessions/exp/fragments/notes/ works the same way and is for you. Keep sources,
  assumptions and anything the next session needs, one topic per fragment.
  Your context is cleared after every reply; anything not in a fragment is
  lost.
- Your chat reply is one line saying what changed. Never put the answer in
  chat.

Every fragment follows, as of the start of this turn. They are NOT in
document order (long-unchanged fragments come first); the document order is
listed at the end.

--- fragments/reply/01-overview.md ---
# How a thunderjar run works

## Overview: from `thunderjar run <test case>` to recorded results

`run` is built in layers under `src/runNext/`. Each layer does one job and hands down to the next.

```mermaid
flowchart TD
  A["src/cli/index.ts: builds every service"] --> B["run.ts: parses flags"]
  B --> C["runCommand (level 1): resolve test case, preflight"]
  C --> D["runTestCase (level 2): plan, hooks, ensureImages"]
  D --> E["runManifest (level 3): record execution, schedule runs, drain uploads"]
  E --> F["runPermutation: agent, commit, record, then measure and upload"]
```

### Steps

1. **Startup** (`src/cli/index.ts`, `src/cli/commands/run/run.ts`)
   - `index.ts` builds every service: Docker, run data store, clock, displayer, tracer and the rest. Nothing below it builds one.
   - `run.ts` maps the flags (`--dry-run`, `--build-only`, `--concurrency`, `--json`, overrides) onto `runCommand`.
2. **Resolve and preflight** (`runCommand`)
   - It finds the project root and loads the config and the test case. It applies overrides, checks required env variables, and hashes each permutation. It also loads the task's measurements.
   - Unless the run is a dry run, preflight fails fast on three things:
     - a build secret whose variable is unset;
     - a missing docker login for the image store's registry;
     - an unusable run data store.
   - It also starts the displayer and listens for Ctrl+C.
3. **Plan** (`runTestCase` calls the pure `plan`)
   - It lays the config out as a `Manifest` with a new ULID execution ID. The manifest holds each permutation, with its prerun image, env and timeout.
   - It also holds every run: permutations × iterations, each with a run ID, container name and postrun image name.
   - `--dry-run` stops here and shows the manifest.
4. **Build images** (`ensureImages`, between the runtime's `beforeExecution` and `afterExecution` hooks)
   - There is one prerun image per distinct image hash. With an image store, it is pulled if the store has it. Otherwise it is built and pushed.
   - Without an image store, it is built on the runtime if missing.
   - `--build-only` stops here.
5. **Run** (`runManifest`)
   - It records the execution as `running`. A scheduler then starts runs, one worker per concurrency slot. After each container run is recorded, a summary is saved.
   - The scheduler gives a permutation's first iteration a prompt-cache warm-up (default 5 s) before its others start. It also holds back new runs while the upload backlog is over its cap.
6. **One run** (`runPermutation`, which never throws)
   - It starts a container from the prerun image running the timed script, which writes `/thunderjar/run.json` (start, end, exit code). The harness's own run script runs inside it.
   - It reads the run file, the harness result and the stderr out of the container. Then `docker commit` makes the postrun image.
   - It optionally searches the postrun image for secrets, then **records the container run** in the store. The outcome is `completed`, `crashed` or `timedOut`.
   - Two things then happen at once: the postrun image is queued for upload if there's an image store, and the task's measurements run in throwaway containers from the postrun image.
   - Measures are written back onto the same container-run record. Runs that crashed or timed out are committed and recorded but not measured.
7. **Finish**
   - Once every run is back and the uploads have drained, the execution is recorded as `complete`. It is recorded as `failed` if any run didn't complete, an upload failed, or it was interrupted.
   - The final summary is saved, the displayer draws its last frame, and the exit code is 0, 1, or 130/143 after Ctrl+C.

### Where results are recorded

The `RunDataStore` (`src/services/RunDataStore/`) holds three kinds of record. It is a local SQLite file, `runs.sqlite`, in the data dir, or a shared Postgres database.

| Record | Written when |
| --- | --- |
| Execution | `running` at the start, then `complete` or `failed` |
| Container run | After the commit, then again with its measures |
| Execution summary | After each container run is recorded, and at the end |

**Source files:** `src/cli/index.ts`, `src/cli/commands/run/run.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/services/RunDataStore/RunDataStore.ts`.

Not yet covered: the viewer.

--- fragments/reply/02-permutations-and-images.md ---
## From test case to permutations and prerun images

A test case names five parameter lists. `hashPermutations` (`src/execution/hashPermutations.ts`) turns them into permutations, each with its hashes and Dockerfile. `runCommand` calls it before anything is planned.

### Expanding the matrix

- The five axes are base image, code state, prompt set, harness model pair, and initial prompt. The task is a single value, not an axis.
- `expandPermutations` takes the cross product, with the last axis varying fastest. Three prompt sets and two models give six permutations.
- Each iteration of a permutation is a separate run. Iterations share the permutation and its image.

### Loading, resolving, rendering

Each parameter is loaded, resolved and rendered once, however many permutations use it.

1. **Load** each declaration from `.thunderjar/parameters/`. A harness pair `<harness>/<model ID>` is split at its first `/`.
2. **Resolve**: every parameter's optional `resolve` runs first, once per execution, on the host in the repository root. Its result must be JSON-like. It reaches the hashes only through the text it ends up in. If any `resolve` fails, nothing is rendered.
3. **Render** each parameter's `applyParameter` into a Dockerfile fragment. A fragment may use only its own `files/`, through `ctx.dir`.
4. **Join** the fragments in build order:
   1. base image (must start with `FROM`)
   2. `WORKDIR /workspace`
   3. code state
   4. prompt set
   5. a line that tags the starting commit as `refs/thunderjar/start`
   6. harness
   7. initial prompt

The result must write the run script (`/thunderjar/thunderjar-run.sh`), or it is a config error.

### What gets hashed

Hashes are of what a parameter outputs, never of its source. Editing a comment in a declaration changes nothing.

| Hash | Input |
| --- | --- |
| Base image, code state, prompt set | its fragment, its `files/` (path and content hash, sorted), plus the base image's `runOptions` |
| Harness | its fragment (with version) rendered with a placeholder model ID, `requiredEnv`, and `files/` |
| Initial prompt | its fragment and `timeoutSeconds` |
| **Permutation hash** | all five parameter hashes, the model ID, and the model's settings if it has any |
| **Image hash** | the finished Dockerfile and the four `files/` lists, and nothing else |

- `files/` is hashed by content. Symlinks are followed, and the folder's own name is left out, so renaming a parameter keeps its hash.
- The harness is hashed against a placeholder model ID. The real model ID is in the permutation hash alone.
- The image hash is of the Dockerfile rendered with the real model, so a different model usually means a different image. Permutations that render the same Dockerfile and files share one image.

### What the hashes are used for

| Hash | Used for |
| --- | --- |
| Permutation hash | Identifies a permutation's runs. It is in the run ID (`<execution ID>-<8 chars>-i<n>`), in each container run record, and in the stored postrun image tag. |
| Parameter hashes | Stored on every container run record, next to each parameter's name and resolved value. `show` lists them. They tell you which parameter differs between two runs. |
| Image hash | Names the prerun image, `thunderjar-prerun:<8 chars>`. With an image store the tag is `prerun-h<8 chars>`. `ensureImages` builds, pulls and pushes one image per distinct hash. `purge` finds images by it. |

An unchanged image hash means the image is reused: an existing image is not rebuilt, and with an image store it is pulled. Image names and tags use the first 8 characters of the hash, `abbreviateHash`. The full SHA-256 is what is compared.

### Building the image

`buildPrerunImage` assembles a temporary build context holding the Dockerfile and each folder parameter's `files/` copied (links followed) to `parameters/<role>/`. A parameter's `index.ts` is never copied. It builds the image, then deletes the context, even if the build fails.

**Source files:** `src/execution/hashPermutations.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/prerunBuilds.ts`, `src/execution/images.ts`, `src/execution/planExecution.ts`, `src/config/permutations.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/execution/purge.ts`.

--- fragments/reply/03-container-run.md ---
## One container run: execute, collect, commit

`runPermutation` (`src/runNext/runPermutation/runPermutation.ts`) does this for one run, in order: start the container, wait, collect files, commit.

### What the container executes

`docker run` starts the prerun image with `--entrypoint sh -c <timed script>`. The image's own entrypoint is not used. The timed script is `timedRun()` in `src/execution/runScript.ts`:

1. Write `{"startedAt": …}` to `/thunderjar/run.json`.
2. Delete any old `/thunderjar/result.json`, so a result is always this run's.
3. Print the line `thunderjar: run script started`.
4. Run `sh /thunderjar/thunderjar-run.sh` with its stderr sent to `/thunderjar/stderr.log`. The harness's fragment wrote that script, and it is the agent itself.
5. Write `startedAt`, `finishedAt` and `exitCode` to `run.json`.

The timed script always exits 0, so a failing agent shows up in `run.json`, not as a Docker error.

Variables reach the container in three ways:

- The harness's `env` and the test case's `secretEnv` are passed by name (`-e NAME`). Docker copies the value from Thunderjar's own environment, so no value is on a command line.
- The test case's plain `env` is passed with its value.
- The base image's `runOptions` go before both, so these variables win over them.

### The timeout

The permutation's `timeoutSeconds` runs from the moment the start line arrives on `docker run`'s output, not from `docker run`. A slow runtime start is not charged to the agent.

- Past the timeout, `docker kill` stops the container (3 attempts, 2 s apart). The run is `timedOut`.
- If the start line hasn't arrived in 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), or `docker run` fails first, the container never started. The run is recorded as `crashed` with `failedToStart` and nothing is committed.

### What gets collected

Once the container has stopped, three files are read out of it with `docker.readFile`. The container still exists, because it has not been removed yet.

| File | Becomes |
| --- | --- |
| `/thunderjar/run.json` | `execution`: start, finish, exit code, `timedOut`. For a killed run it holds only the start, and the finish is the kill time. A missing or invalid file is an error. |
| `/thunderjar/result.json` | `harnessResult`, the agent's own result. Optional. It is also the source of `reply` and `tokenCosts`, through the harness's `collectReply` and `collectTokenCosts`. |
| `/thunderjar/stderr.log` | `harnessStderr`, stored as its last 16 KiB. |

The outcome comes from `execution`: `timedOut` if killed, `crashed` if the exit code isn't 0, otherwise `completed`.

### How the postrun image is made

`docker commit` turns the stopped container into the postrun image, `<prefix>-postrun:<execution ID>-<permutation>-<iteration>` locally (prefix `thunderjar` by default). It happens for `completed`, `crashed` and `timedOut` runs alike. The image holds the workspace and `/thunderjar/` files exactly as the agent left them. `commitContainer` (`src/docker/docker.ts`) adds three fixes:

- **Entrypoint and command:** copied from the prerun image, so starting the postrun image doesn't run the agent again.
- **Environment:** reset to the prerun image's own variables. Every variable the container was given, such as an API key, is set to empty, because `docker commit` would otherwise save them into the image config, which gets pushed. Only the names are read from the container. The test case's plain `env` is kept with its values.
- **Secret search:** if the agent was given variables by name, `searchForSecrets` scans the committed image's files for their values. This runs before any push. It records only names and paths in `secretsFound`, never values. If the search itself fails, `secretSearchFailed` records why.

The container is removed in a `finally`, whatever happens.

Then the container run is recorded with `result: {}`. Measures are filled in later, on the same record. The postrun image is queued for upload if there is an image store, and the record stores its pushed reference rather than the local name. The local name may exist only on a runtime that is gone.

**Source files:** `src/runNext/runPermutation/runPermutation.ts`, `src/execution/runScript.ts`, `src/execution/containerRun.ts`, `src/docker/docker.ts`, `src/execution/secretSearch.ts`.

--- fragments/reply/04-measurements.md ---
## Measurements: declared, executed, scored

A measurement scores one container run. It is declared once per task, taken right after the run is committed, stored raw on the run's record, and turned into numbers only when results are read.

### How they're declared

Each file in `.thunderjar/parameters/tasks/<task>/measurements/` is one measurement, named by the file (`isPrimeTsExists.ts` is `isPrimeTsExists`). `checkMeasurements` (`src/config/measurements.ts`) loads them, sorted by name.

- A file name with a further dot, such as `isPrime.test.ts`, is a file that comes with a measurement. It is not loaded as one.
- A declaration has an **instrument**, its **config**, and its **metrics**, by name.
- The built-in instruments are `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged` and `jsAst`.
- Each instrument checks its own config. Config fields that name bundled files, such as a `bunTestFile` test, must exist beside the measurement. They are turned into absolute host paths.
- A metric is `{ stat, score?, better? }`:
  - `stat` is one of `rate`, `count`, `mean`, `median`, `min`, `max`, `sum`. `rate` and `count` combine booleans. The rest combine numbers.
  - `score` turns the instrument's value into a number or boolean. It may be left out only if the instrument has a **default score** of the kind `stat` combines.
  - `better` is `higher` or `lower`.
- Every problem is collected and reported together. A measurement with a problem is left out, and the load throws a config error.
- Each measurement gets a **content hash**: the instrument, its version, its config, and the hash of its bundled files. The name and the metrics are left out of it.

| Instrument | Default score |
| --- | --- |
| `fileCreated`, `replyMatches` | the value (boolean) |
| `grep` | the value (number) |
| `shell` | exit code is 0 (boolean) |
| `bunTestFile` | passed ÷ total, or not applicable if there are no tests |
| `commits` | number of commits |
| `skillInvoked`, `toolCalled`, `fileRead`, `filesChanged`, `jsAst` | none, so every metric needs its own `score` |

### Where they execute

The instrument's logic always runs **on the host**, inside Thunderjar. Only what it asks of its `MeasurementContext` (`exec`, `readFile`, `writeFile`, `glob`) happens in a container.

1. `runPermutation` measures only `completed` runs, and only if the task has measurements. Crashed and timed-out runs are committed and recorded but not measured. It starts measuring at the same moment as the upload, because both only read the postrun image.
2. `measureContainerRun` (`src/execution/measure.ts`) splits the measurements into two groups:
   - **In-container** (the default): they share **one** measurement container, started from the postrun image. It is opened for the first and closed after the last. They run one after another, in declared order, so what one writes the next sees. A container costs far more than a command, especially on a remote runtime.
   - **Record-only** (`usesContainer: false`, today just `replyMatches`): each gets a context over what was recorded (the harness result and the replies). It starts no container, and asking it for a file is an error. These run alongside the container group.
3. The measurement container is a throwaway:
   - Each call is one command in a shell session, so a remote runtime pays one round trip.
   - Paths and commands start in the postrun image's working directory, where the agent worked.
   - It is named `<container>-measure-<n>`, removed when done, and never committed. Nothing it writes reaches the postrun image.
   - The postrun image has the run's secret variables blank, so they are passed in again by name. This is safe because the container is never committed.
4. The harness's `collectSkillsInvoked` and `collectToolCalls` feed `ctx.skillsInvoked()` and `ctx.toolCalls()`. They run in the same container. If the harness has none, or one throws or returns the wrong shape, the result is `unavailable` with a reason. It is not an error.

### What is stored: a measure, not a number

Each instrument returns one of three outcomes. It is stored as the **measure**, with the instrument, the content hash and the time taken.

| Outcome | Meaning |
| --- | --- |
| `measured` | `data` holds the instrument's raw value, for example `{passed: 4, failed: 1}` or an exit code and stdout |
| `skipped` | nothing to measure, with an optional reason |
| `erroredWhileMeasuring` | the instrument threw. Only its message is kept, and the other measurements still run |

The measures go onto the same container-run record, under `result`, keyed by measurement name. This is the second write of that record. `run` prints them under the run as `<name>: <value>`. If a container can't be opened, the whole run's measuring fails and no measures are saved. If the run is force-quit while measuring, they are discarded.

No score is stored, so a metric can change later without touching the data.

### How measures become numbers

Scoring happens when results are read, not when they are taken. `summariseExecution` (`src/execution/executionSummary.ts`) calls `aggregatePermutation` (`aggregate.ts`) for each permutation. `show` and `view` both read that one summary, so they agree.

For each measurement and each metric, taking the permutation's iterations:

1. **Drop iterations with no value.** The reason is recorded, not zero-filled:
   - `notMeasured`: the run has no measure of that name.
   - `skipped` or `erroredWhileMeasuring`: as stored.
   - `stale`: the stored content hash differs from the measurement as it is declared today.
2. **Score each remaining value** with `scoreOf` (`scoreOf.ts`): the metric's own `score`, or else the instrument's default.
   - `undefined` means not applicable. The iteration is left out of that metric only.
   - A throw, a non-finite number, or a type that doesn't match what `stat` combines is `scoreFailed`. The iteration is left out of that metric, with the reason.
3. **Combine** the scores with the `stat`. Booleans count as 1 and 0, so `rate` is the mean and `count` is the sum. With no scores the value is undefined.

Each metric keeps `applicable`, `notApplicable` and the list of failures, and each permutation keeps a `leftOut` list. So a rate of 0.5 can be told apart from 1 pass in 2 runs while 3 were left out.

Because scoring uses the declarations **as they are today**, you can edit a metric's `score`, `stat` or `better` and re-read old runs, with no re-measuring. A recorded measure whose measurement was deleted is ignored. Changing the instrument, its config or its bundled files changes the content hash, so old measures show as `stale`.

### Taking them again

`thunderjar remeasure` (`src/execution/remeasure.ts`) retakes a past run's measurements with the same `measureContainerRun`. It starts a new container from the stored postrun image, pulling it from the image store if it isn't local, and feeds it the recorded reply and result. The agent is not run again. The old measures move to `earlierResults` on the record. A run can't be remeasured if it never started, was abandoned, or its postrun image was purged.

**Source files:** `src/config/measurements.ts`, `src/instruments/instruments.ts`, `src/instruments/instrument.ts` (and one folder per instrument under `src/instruments/`), `src/execution/measure.ts`, `src/execution/measurementContext.ts`, `src/execution/aggregate.ts`, `src/execution/scoreOf.ts`, `src/execution/executionSummary.ts`, `src/execution/remeasure.ts`, `src/cli/commands/remeasure/remeasure.ts`, `src/api/declarations.ts`.

--- fragments/reply/05-configuration.md ---
## Configuration: the config file, run data, environment variables

### `.thunderjar/thunderjar.config.ts`

`export default declareConfig({...})`. `loadProjectConfig` (`src/config/projectConfig.ts`) loads it and collects every problem into one config error. `thunderjar init` writes a starting file with `imageStore: null` and a SQLite store.

| Field | Required | What it does |
| --- | --- | --- |
| `imageStore` | yes | `{ repository, deleteCommand? }` or `null`. With a repository, prerun and postrun images are pushed there, using your `docker login`. `null` keeps them in the local Docker daemon. `deleteCommand` is run by `purge image` once per image, with the image reference as its last argument, for registries that refuse the standard delete. |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. |
| `build` | no | Passed to prerun builds: `secrets: [{ id, env }]` (`docker build --secret id=…,env=…`), `ssh: true` (`--ssh default`), and `concurrency` (images built at once, default 1). `run` stops before building if a secret's variable is unset or empty. |
| `runtime` | no | Where containers run instead of the local daemon. `command` is put in front of every docker subcommand, e.g. `["docker", "--context", "cloud"]`. Also `concurrency` (default 1), and `beforeExecution` and `afterExecution` commands, run once per execution. |

Rules the loader enforces:

- A `runtime` needs an `imageStore`, because the runtime pulls its images from it. Its registry login is set up on the runtime, not by Thunderjar.
- `beforeExecution` runs before anything on the runtime, and a non-zero exit stops the run. `afterExecution` runs whether the execution succeeded or failed, but not if `beforeExecution` failed. `--dry-run` runs neither.
- `beforeRun` and `afterRun` are the old names of the hooks. They still work, with a deprecation warning. Giving both names of one hook is an error.
- Commands are a non-empty list of non-empty strings. The old `runner` option is an error.
- Concurrency values are whole numbers of 1 or more. A secret ID is letters, digits, `.`, `_`, `-`. A Postgres schema is lower-case letters, digits and `_`.

### Where run data is stored

| Store | Where | Notes |
| --- | --- | --- |
| `sqliteStore({ path })` | A file. A relative path is resolved against the project folder, the one holding `.thunderjar/`. The scaffold uses `./.thunderjar/.data/runs.sqlite`. | One machine. |
| `postgresStore({ urlEnv })` | The database whose URL is in the variable `urlEnv` names, so no credential is in the config. Tables are in `schema`, default `thunderjar`. | Shared between machines, e.g. CI and a laptop. Needs `thunderjar db migrate` first, with the URL in `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). The runtime URL needs only select, insert and update. |

`openStore` (`src/cli/dataDir.ts`) picks the store. `--data-dir <dir>` on `run`, `show`, `executions`, `remeasure`, `purge` and `checkout` overrides the config: it uses `<dir>/runs.sqlite`, whatever the config says. A Postgres store whose URL variable is unset is a config error that says so. `run` also checks the store is usable before starting, unless it's a dry run.

### Environment variables

Thunderjar reads its own `THUNDERJAR_*` variables (concurrency, upload and warm-up limits, timeouts, log settings) in `src/cli/index.ts`. `src/runNext/AGENTS.md` lists the ones that affect a run. The config also names variables that you must set: a Postgres URL, a build secret's variable, a harness's `requiredEnv` and a test case's `secretEnv`.

**Source files:** `src/config/projectConfig.ts`, `src/api/declarations.ts`, `src/cli/dataDir.ts`, `src/cli/index.ts`, `src/cli/commands/db/db.ts`, `src/services/RunDataStore/RunDataStore.ts`, `src/runNext/AGENTS.md`.

--- fragments/reply/06-remote-runtimes.md ---
## Remote runtimes: containers on another machine

A **runtime** is where containers run. By default it is your local Docker daemon. With a `runtime` in the config, Thunderjar still runs on your machine but sends its Docker commands for images and containers to the runtime.

### How it's wired

`src/cli/index.ts` builds two Docker services. Nothing else builds one.

| Service | Talks to | Used for |
| --- | --- | --- |
| `hostDocker` | `docker` (or `THUNDERJAR_DOCKER`) on your machine | The registry login check, and asking the registry whether an image exists |
| `runtimeDocker` | `runtime.command` put in front of each docker subcommand, e.g. `["docker", "--context", "cloud"]` | Building, pulling, pushing, running, committing, measuring and removing |

With no runtime, `runtimeDocker` is `hostDocker` itself. A remote runtime differs in one way: `docker run` may pull an image it lacks (`--pull missing`), which the local daemon never does (`--pull never`). The runtime's command is read from the config of the project you're in. If the config has no runtime, or doesn't load, the local daemon is used. Thunderjar never opens a connection itself, so SSH, a Docker context or a cloud CLI is whatever your command sets up.

### A run, step by step

1. **Preflight, on the host.** Your docker login for the image store's registry is checked locally. The runtime's own login is not checked, so a missing one shows up later as a pull error.
2. **`beforeExecution`.** Skipped for a dry run. The command runs once, before anything on the runtime. It is given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` (one container per run). A non-zero exit stops the run.
3. **Prerun images.** The runtime is asked which images it already has, in the prerun repository and in the image store. For each distinct image:
   - already in the runtime: nothing to do.
   - else, if the host finds the image in the registry: the **runtime pulls it**.
   - else it is **built on the runtime**, with your build secrets and SSH agent if configured, then pushed from the runtime to the image store.
   - Your machine only sends the build context.
4. **Runs.** Containers start, are waited on, read from and committed on the runtime. Only small files come back: `run.json`, `result.json` and the stderr tail. The start timeout is 600 s by default (`THUNDERJAR_START_TIMEOUT_SECONDS`), because a remote runtime can be slow to start a container, for example while it pulls an image. The agent's timeout only counts from the container's start line.
5. **Postrun images.** They are pushed from the runtime to the image store, by the upload queue. The record stores the pushed reference, since the local name may exist only on a machine that is gone by then.
6. **Measures.** Measurement containers are started on the runtime from the postrun image. Each call goes through one shell session, so a remote runtime pays one round trip per command. The instruments' logic runs on your machine.
7. **`afterExecution`.** It runs whether the execution succeeded or failed, but not if `beforeExecution` failed. After Ctrl+C it runs once, after the execution's containers are removed.

When the runtime isn't the host, its Docker disk usage (`docker system df`) is written to the diagnostic log before and after the runs. A failure to read it is logged at debug level and ignored.

### What the config requires

A runtime needs an `imageStore`. The runtime gets its images from it and its postrun images go back to it, so the loader rejects a runtime without one. The runtime must be able to reach the registry and be logged in to it. `thunderjar doctor` checks this: it builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime.

### Other commands

- **`checkout`** goes through the configured runtime. It pulls the postrun image from the image store if the runtime doesn't have it, so you can open a run whose machine is gone.
- **`remeasure`** does not use the runtime. It starts its measurement containers on the local Docker daemon, which pulls the postrun image from the image store if it isn't local.
- **Ctrl+C** removes the execution's containers from the runtime by name prefix. Any started too late for that are removed when the execution ends.

**Source files:** `src/cli/index.ts`, `src/docker/docker.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/hooks/hooks.ts`, `src/execution/runtimeHooks.ts`, `src/execution/runtimeProbe.ts`, `src/execution/measurementContext.ts`, `src/execution/remeasure.ts`, `src/cli/commands/{checkout/checkout,doctor/doctor,remeasure/remeasure}.ts`.

--- fragments/reply/07-ctrl-c.md ---
## Ctrl+C: stopping a run midway

Ctrl+C (SIGINT) and SIGTERM are handled the same way: they quit at once. There is no graceful wind-down, so runs in progress are not allowed to finish.

### How the signal travels

- Only `runCommand` listens (`interrupts.listen()`, in `src/services/Interrupts/`). It stops listening in its `finally`. Other commands keep the default exit on Ctrl+C, because a SIGINT listener replaces it.
- The first signal aborts one shared signal, `forceQuit`, and its reason is remembered. Each layer watches `forceQuit` and reacts for itself.
- The terminal also sends Ctrl+C to the `docker` child processes, which share Thunderjar's process group.

### What `runCommand` does

1. Marks the displayed run as stopping, with the error `Interrupted (SIGINT)` or `(SIGTERM)`.
2. Unless it is a dry run, or planning hasn't finished, prints `Interrupted (…): stopping execution <ID>'s containers.` to stderr.
3. Removes every container whose name starts with the execution's prefix (`docker rm --force`), through the runtime.
4. Runs the runtime's `afterExecution` hook, once. A failure is printed, not thrown.
5. Returns without waiting for the rest of the run. The exit code is 130 for SIGINT and 143 for SIGTERM.

A dry run returns at once. The displayer still draws its final frame.

### What happens to each run

| Where the run is | Result |
| --- | --- |
| Image not yet built or pulled | `skipped`: no build or pull starts. |
| Waiting for a slot, or held back by the upload backlog or the warm-up | Never starts. Recorded as `abandoned` (`beforeStart`). |
| Agent running | Its container is removed. Recorded as `abandoned` (`running`): no commit, no postrun image, no measures. |
| Committed, measuring | The measurement containers are removed. Its measures are not saved. It stays `completed`, with the error "measuring cancelled". |
| Committed, waiting to upload or uploading | No push starts and pushes in progress are cancelled. Uploading is given up on. |

An abandoned run gets a container-run record in the run data store. Its `execution` has `abandoned` set to when it was stopped, a null exit code and no harness result. It is shown as abandoned, and `remeasure` can't use it.

A run already committed and recorded before Ctrl+C keeps its record. Its postrun image is in the image store only if the push finished before the signal.

### How the execution ends

`runManifest` records the execution as `failed`, never `complete`, whenever `forceQuit` was aborted. It also saves the final summary. It skips waiting for the uploads, and removes any containers that started too late for their own run to remove them.

Because `runCommand` returns without waiting, some of this cleanup may still be running when the exit code comes back. It is not checked whether the process is held open until it finishes.

Not covered: a second Ctrl+C. The signal is aborted once and later signals change nothing, but I didn't check what the process does if cleanup hangs.

**Source files:** `src/services/Interrupts/Interrupts.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/docker/docker.ts` (`removeContainersNamed`), `src/runNext/AGENTS.md`.

--- fragments/reply/07a-run-design.md ---
## Run design

How the code under `src/runNext/` is put together, read from the source. Layer names are the functions' own.

### The levels

Each level does one job and hands down to the next. Lower levels write to the application state and never print.

| Level | Function | Job |
| --- | --- | --- |
| 1 | `runCommand(name, options, deps)` | Splits the options, resolves the test case, runs preflight, and owns the displayer (start, then stop in a `finally`). It also listens for Ctrl+C and the tracer's root span. |
| 2 | `runTestCase(config, deps, mode)` | Calls the pure `plan`, puts the manifest in the state, runs `beforeExecution`, `ensureImages`, then level 3, and `afterExecution` in a `finally`. |
| 3 | `runManifest(manifest, config, deps)` | Makes the upload queue and scheduler, records the execution, runs every run, drains the uploads, and records the end. |

- **Option kinds** (`splitOptions`): `--dry-run` and `--build-only` become the mode and go to level 2. `--json` picks the displayer's output format. `--concurrency`, the image prefix and `--timings` shape the config. Everything else is an override, merged into the test case. Both mode flags together is a config error.
- **`resolveTestCase`** reads everything an execution needs from the project, so nothing below level 1 reads the project's files except to build an image. The concurrency is the option, else `THUNDERJAR_CONCURRENCY`, else the runtime's, else 1.
- **`plan`** is pure: the config, the concurrency and a ULID passed in give a `Manifest`. It holds the execution ID, test case, task, concurrency, build concurrency, image prefix, image store, overrides, each permutation and each run. Runs are in plan's order, so a permutation's iterations are together. It lists images needed, not images missing: that is `ensureImages`' job, so `--dry-run` shows what is needed.
- **`runPermutation`** is the per-run step. It never throws: a failure is an outcome (`completed`, `crashed`, `timedOut` or `abandoned`) on its `RunRecord`.

### The services

`src/cli/index.ts` builds every service. `run.ts`'s `dependencies()` only renames and picks them into `Dependencies`; it builds none. Tests pass fakes.

| Field | Role |
| --- | --- |
| `env`, `settings` | Process environment, and the numbers read from it: concurrency, upload backlog cap, upload concurrency, cache warm-up |
| `clock`, `random`, `fs` | Time, randomness, filesystem |
| `hostDocker`, `runtimeDocker` | Two instances of one `DockerService`. The host one checks the registry login and asks the registry what exists. The runtime one builds, pulls, pushes, runs, commits and removes. With no runtime they are the same object. |
| `runStore`, `runStoreLocation` | The run data store (SQLite or Postgres), and where it is, for the display |
| `state` | `ApplicationStateService<Manifest>`: runs by ID, image statuses, upload backlog, execution record, notes, error. Updated with a function that returns a new object. |
| `displayer` | Reads the state. Interactive: redraws every second if stdout is a terminal, and once more at the end. `--json`: writes the final state as JSON. |
| `tracer` | Spans for each phase. A no-op unless `HONEYCOMB_API_KEY` is set. |
| `stdout`, `stderr` | Output streams |
| `interrupts` | One abort signal, `forceQuit`, and `listen()` |

The state's run statuses are `queued`, `running`, `committing`, `committed`, `uploading`, `uploaded`, `crashed`, `timedOut` and `abandoned`. Image statuses are `checking`, `pulling`, `building`, `pushing`, `ready`, `failed` and `skipped`.

### The scheduler

`createScheduler({ clock, isBackedUp, settings, stop })` returns `run(manifest, task, abandon?)`. `runManifest` gives it `forceQuit` as `stop`, an `isBackedUp` of `uploads.backlog() > uploadBacklogCap`, the warm-up (default 5 s) and a 1 s backpressure poll.

- **Workers:** `min(concurrency, runs)` of them, at least 1. Each takes the next run in the manifest's order, and awaits it before taking another.
- **Prompt-cache warm-up:** a permutation's first run is its lead. Its others wait until it has had `cacheWarmupMs`, or until it ends if that is sooner. A worker whose next run is waiting on a warm-up waits too, rather than skipping ahead to a ready run. A warm-up of 0 turns it off.
- **Backpressure:** a worker waits, polling, while the upload backlog is over the cap.
- **Stopping:** once `forceQuit` aborts, no run starts and waiting workers wake. Each run that never started is then recorded by `abandon`, as `abandoned` in `beforeStart`.
- **A throwing task:** it is caught and recorded as `crashed` with the message, and the other runs go on.

### The upload queue

`createUploadQueue(runtimeDocker, deps, concurrency, { forceQuit })` has `enqueue`, `backlog`, `drain` and `failures`. Runs hand their committed image to it, so a run's slot frees at commit.

- It pushes up to `uploadConcurrency` (default 2) images at once, in order. The backlog is the images waiting plus those being pushed, and is written to the state.
- A run's status goes `committed`, `uploading`, `uploaded`. A run that crashed or timed out keeps its status, and its image is still pushed.
- A failed push is kept in `failures()` and written as an error on its run. Any failure makes the execution `failed`.
- On `forceQuit`, waiting images fail as cancelled, pushes in progress are cancelled, and `drain()` returns at once.

### How the execution is recorded

`runManifest` records the execution as `running`, then runs the scheduler and `drain()`. In its `finally` it removes containers that started too late for their own run to remove them, if any run `failedToStart`. It logs the runtime's disk usage before and after (only when the runtime isn't the host). It records `complete` only if all of these hold, and `failed` otherwise:

- nothing threw;
- `forceQuit` was not aborted;
- every run has a record, and each is `completed` with no error;
- no upload failed.

A wrapper around the run data store saves the summary after every container run is recorded. Saves go one at a time, in order, so a slow early save never overwrites a later one. The last save is after the final execution record. If the execution can't be recorded, `runManifest` throws.

### What `runCommand` returns

The exit code is 1 if the execution is `failed` or the state has an error, else 0. After a force quit it is 130, or 143 for SIGTERM. The result also holds each run's record and any error, for example a failed `afterExecution`. Errors are put in the state first, for `--json`, then thrown, so the command can print them.

### Not in the code

- No separate registry service: registry calls are `DockerService` methods.
- No second Ctrl+C stage. `Interrupts` has only `forceQuit`, and a second signal changes nothing.
- No `windDown` signal, so the scheduler's only stop is `forceQuit`.

**Source files:** `src/runNext/types.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/plan/plan.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/cli/index.ts`, `src/cli/commands/run/run.ts`, `src/services/` (`Interrupts`, `Displayer`, `ApplicationState`, `RunDataStore`).

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

--- fragments/reply/08-glossary.md ---
## Glossary

| Term | Meaning |
| --- | --- |
| **Test case** | A file in `.thunderjar/test-cases/` that names a task and the five parameter lists. One runnable experiment. |
| **Task** | The single thing the agent is asked to do. It holds the measurements. Not an axis of the matrix. |
| **Parameter** | A declaration in `.thunderjar/parameters/` that contributes a Dockerfile fragment: base image, code state, prompt set, harness, or initial prompt. |
| **Axis** | One of the five parameter lists. The cross product of the axes gives the permutations. |
| **Harness / model pair** | A coding agent at a pinned version, written `<harness>/<model ID>`. |
| **Permutation** | One combination of the five parameters (and model). Has a permutation hash. |
| **Iteration** | One repeat of a permutation. Each iteration is a run. |
| **Run** | One iteration of one permutation: one container, one container-run record. Its ID is `<execution ID>-<8 chars>-i<n>`. |
| **Execution** | One `thunderjar run` of a test case. Has a ULID execution ID and a record with status `running`, then `complete` or `failed`. |
| **Manifest** | The pure plan of an execution: permutations, runs, images needed. `--dry-run` shows it. |
| **Resolve** | A parameter's optional step that runs once per execution on the host, before rendering. |
| **Permutation hash** | Hash of the five parameter hashes, the model ID and its settings. Identifies a permutation's runs. |
| **Image hash** | Hash of the finished Dockerfile and the `files/` lists. Names the prerun image. Equal hashes share one image. |
| **Prerun image** | The image a run starts from, built from the Dockerfile. One per distinct image hash. |
| **Postrun image** | The image made by `docker commit` from the stopped container: the workspace as the agent left it. |
| **Image store** | The registry (`imageStore`) that prerun and postrun images are pushed to. `null` keeps them in the local daemon. |
| **Run data store** | The SQLite file or Postgres database that holds executions, container runs and summaries. |
| **Container run** | The record of one run's container: execution times, outcome, harness result, secrets found, and later its measures. |
| **Outcome** | `completed`, `crashed`, `timedOut`, or `abandoned`. |
| **Abandoned** | A run stopped by Ctrl+C, before it started or while it ran. Not committed or measured. |
| **Execution summary** | The per-permutation aggregate of measures, saved after each container run and at the end. `show` and `view` read it. |
| **Runtime** | Where containers run: the local Docker daemon, or the `runtime.command` target. |
| **Host** | Your machine, where Thunderjar and the instruments' logic run. |
| **Hook** | The runtime's `beforeExecution` and `afterExecution` commands, run once per execution. |
| **Upload queue** | Pushes committed postrun images to the image store in the background. A backlog over its cap holds back new runs. |
| **Warm-up** | The delay (default 5 s) before a permutation's other iterations start, so the first can fill the prompt cache. |
| **Scheduler** | Starts runs with one worker per concurrency slot. Applies warm-up and backpressure. |
| **`forceQuit`** | The one shared abort signal raised by Ctrl+C or SIGTERM. |
| **Measurement** | A file in a task's `measurements/` folder that scores a run: an instrument, its config and its metrics. |
| **Instrument** | The built-in logic a measurement uses, such as `fileCreated`, `grep` or `bunTestFile`. |
| **Metric** | `{ stat, score?, better? }`: how a measurement's values become one number per permutation. |
| **Stat** | How scores combine: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`. |
| **Default score** | The score an instrument supplies when a metric has no `score`. |
| **Measure** | The stored raw outcome of one measurement on one run: `measured`, `skipped` or `erroredWhileMeasuring`. No score is stored. |
| **Content hash** | Hash of a measurement's instrument, version, config and bundled files. A mismatch makes old measures `stale`. |
| **Measurement container** | A throwaway container from the postrun image that in-container measurements share. Never committed. |
| **Record-only measurement** | A measurement that reads only what was recorded and starts no container, such as `replyMatches`. |
| **Stale / left out** | Reasons an iteration has no value for a metric, kept in the summary rather than counted as zero. |
| **Remeasure** | Retaking a past run's measures from its stored postrun image, without running the agent. |
| **Secret search** | A scan of the committed image's files for the values of the variables given to the agent. |
| **Preflight** | Checks made before a non-dry run: build secrets, registry login, usable run data store. |

--- fragments/reply/09-not-supported.md ---
## Not supported

- **Graceful wind-down or a second Ctrl+C stage:** the first Ctrl+C or SIGTERM quits at once. A second signal changes nothing.
- **Remeasuring on a remote runtime:** `remeasure` uses the local Docker daemon, not `runtime`.
- **The `runner` config option:** it is an error. Use `runtime`.
- **A separate registry service:** registry calls are `DockerService` methods.
- **Planned features:** the roadmap is not covered. The document describes only what exists.

--- fragments/notes/sources.md ---
Sources read: src/cli/index.ts, src/cli/commands/run/run.ts, src/runNext/{AGENTS.md,runCommand,runTestCase,plan,ensureImages,runManifest,scheduler,runPermutation}, src/execution/runScript.ts, RunDataStore.ts (grep only).
Also read for section 02: src/execution/{hashPermutations,prerunDockerfile,prerunBuilds,images,planExecution}.ts, src/config/permutations.ts. Hash uses checked by grep (runPermutation, show.ts, purge.ts, plan.ts); purge only grepped, not read.
Not read yet: config loading (src/config/loader), measure.ts, uploadQueue, displayer, Postgres details.
Doc plan: overview and permutations/images done; later sections = measurements, interrupts, storage.
Section 03 (container run) read: runNext/runPermutation/runPermutation.ts, execution/runScript.ts, execution/containerRun.ts (parseExecution), docker/docker.ts (runContainer, commitContainer, scrubbedEnvChanges). Not checked: storedStderr truncation size, searchForSecrets internals, abandon/force-quit paths.
Section 04 (measurements) read: execution/{measure,measurementContext,aggregate,scoreOf,remeasure,executionSummary}.ts, config/measurements.ts, instruments/{instruments,instrument}.ts, api/declarations.ts (measurement types), runPermutation lines 235-300, Displayer/renderRun/showMeasures.ts. Default scores from grep of instruments/*. Not read: individual instrument internals, shell session, remeasure CLI command (src/cli/commands/remeasure), show/view rendering. Overview step 6 still says measures "written back"; consistent.
Section 05 (configuration) read: config/projectConfig.ts, api/declarations.ts (config types), cli/{index,dataDir,program}.ts, docker.ts/secretSearch.ts timeouts, runNext/AGENTS.md env table, colour.ts. Env var list from grep of src (non-test). Not checked: requiredEnv/secretEnv "run stops" wording (from declarations + overview), db migrate internals, view's SUPABASE use, the preflight store check beyond overview.
Section 06 (remote runtimes) read: cli/index.ts, cli/HUMANS.md, docker/docker.ts (DockerRuntime, pull/push), runNext/{ensureImages,runManifest,hooks,runCommand}, execution/{runtimeProbe,runtimeHooks}, doctor.ts (grep), checkout.ts (grep). Not checked: where secret search runs (assumed runtime), whether checkout/remeasure pull on a remote via pullIntoRuntime in detail, remote start-timeout claims from docker.ts comment only.
Section 07 (Ctrl+C) read: Interrupts.ts, runNext/AGENTS.md Ctrl+C, runCommand, runManifest, runPermutation (abandonRun, onForceQuit), uploadQueue/ensureImages by grep+AGENTS only, docker.removeContainersNamed. Unchecked: second Ctrl+C, whether process waits for cleanup, 'remeasure can't use abandoned' taken from section 04 notes, uploaded-postrun-survival claim is inferred.
Section 08 (roadmap) from project-md/roadmap.md only. Compared with doc sections by memory of them; did not verify in src that skillInvoked/toolCalled/commits/remeasure/checkout exist beyond sections 04/06 notes. Skipped docs, skills, remote-runs, network policy items (not run/CLI/measurements).
Section 07a (Run design) from project-md/human-safe-space/refactor-work/architecture-plan.md only (interrupts.md not read). Plan's Ctrl+C and Postgres-only claims not compared with src beyond earlier notes.
Section 06 rewritten against src: cli/index.ts, runNext/{ensureImages,runManifest,runTestCase,runCommand,hooks}, docker/docker.ts, execution/{remeasure,runtimeProbe,runtimeHooks,measurementContext}, cli/commands/{checkout,remeasure,doctor}. Fixed: remeasure uses the LOCAL daemon (pull missing), not the runtime; removed "image never passes through your machine" and "pull when ensure says missing" kept; disk usage goes to the log. Unchecked: whether checkout's pull happens inside the shell open path; section 05 still mentions removed `runner` option (an error) and deprecated beforeRun/afterRun, which are accurate.
Roadmap section (08) removed at user request: doc covers only what exists.
Section 07a (Run design) REWRITTEN from src only (architecture-plan.md no longer used): runNext/{types,scheduler,uploadQueue,runManifest,runTestCase,runCommand,plan,ensureImages}, services/{Interrupts,Displayer,ApplicationState}, cli/index.ts, cli/commands/run/run.ts, RunDataStore interface. Not read in full: runPermutation body beyond abandonRun/statuses, Tracer internals.
Section 09 (Not supported): conversation history was unavailable, so items come from the doc's own 'not supported' statements (07a Not in the code, 06 remeasure, 05 runner, roadmap removal), not from a record of the user's questions.

reply order: 01-overview.md, 02-permutations-and-images.md, 03-container-run.md, 04-measurements.md, 05-configuration.md, 06-remote-runtimes.md, 07-ctrl-c.md, 07a-run-design.md, 08-glossary.md, 09-not-supported.md
notes order: sources.md
