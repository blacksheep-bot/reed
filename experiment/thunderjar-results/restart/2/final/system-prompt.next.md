You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "exp" at /tmp/claude-0/s/794509531196/scratchpad/tj/runs/365ba18a/sessions/exp.

- The user's answer lives as fragment files in /tmp/claude-0/s/794509531196/scratchpad/tj/runs/365ba18a/sessions/exp/fragments/reply/, one
  `##` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- /tmp/claude-0/s/794509531196/scratchpad/tj/runs/365ba18a/sessions/exp/fragments/notes/ works the same way and is for you. Keep sources,
  assumptions and anything the next session needs, one topic per fragment.
  Your context is cleared after every reply; anything not in a fragment is
  lost.
- Your chat reply is one line saying what changed. Never put the answer in
  chat.

Every fragment follows, as of the start of this turn. They are NOT in
document order (long-unchanged fragments come first); the document order is
listed at the end.

--- fragments/reply/02-permutations-and-images.md ---
## From test case to permutations and prerun images

Steps 2 and 5 of the overview, in detail. The code is `src/config/permutations.ts` (the matrix), `src/execution/hashPermutations.ts` (hashing) and `src/execution/prerunDockerfile.ts` (the Dockerfile).

### The matrix

A test case lists several values for each of five *axes*: base image, code state, prompt set, harness/model pair and initial prompt. Its task is a single value, not an axis. A *permutation* is one choice per axis, so the matrix is the cross product and its size is the product of the axis lengths.

A parameter is named once however many permutations use it. It is loaded, resolved and rendered once, and the result is shared.

### What happens to each permutation (`hashPermutations`)

1. **Load.** Each named parameter's declaration is read from `.thunderjar/parameters/`. Initial prompts are read from the task's `initial-prompts/` folder.
2. **Resolve.** Every parameter with a `resolve` function runs it once, on the host, before anything is rendered. The result must be JSON-like. If any `resolve` fails, nothing is rendered and all failures are reported together.
3. **Render.** Each parameter's `applyParameter` produces a Dockerfile *fragment*, using the resolved value. A harness fragment is also given its version and the model ID and settings.
4. **Hash.** Each parameter gets a hash, then the permutation gets two more (see below).
5. **Join.** The fragments become one Dockerfile in a fixed order: base image, `WORKDIR /workspace`, code state, prompt set, start tag, harness, initial prompt. A harness that doesn't write `/thunderjar/thunderjar-run.sh` is a config error.

### What is hashed

Everything is hashed by what a parameter *outputs*, never by its source. Editing a comment in `index.ts` changes no hash. All hashes are SHA-256.

| Hash | Made from |
|---|---|
| Base image, code state, prompt set | The rendered fragment, plus the content of every file in its `files/` folder. A base image also includes its `runOptions`. |
| Harness | The fragment rendered with a placeholder model (`<modelId>`, and `<name>` for each setting), plus `requiredEnv` and its `files/`. The version is part of the fragment. |
| Initial prompt | The fragment plus `timeoutSeconds`. |
| **Permutation hash** | The five parameter hashes, the real model ID, and the model settings if there are any. |
| **Prerun image hash** | The final Dockerfile text, plus the `files/` hashes of the four folder parameters. Nothing else. |

Details that matter:

- **`files/` content.** Files are hashed by path and content, in sorted order. The parameter folder's name is left out, so renaming it changes nothing. Symlinks are followed, so editing a linked file changes the hash.
- **Resolved values.** They reach a hash only through the fragment text they end up in.
- **The model.** The harness hash doesn't include it, so one harness hash covers every model. The model enters the permutation hash directly. It enters the image hash only if the harness writes it into the Dockerfile, which harnesses normally do (`/thunderjar/model.txt`). So different models usually mean different images.
- **Not hashed.** The task's measurements, the iteration count, concurrency and env values. Measuring or re-running changes no hash.

### What the hashes are for

- **Permutation hash.** It identifies the permutation across executions.
  - The first 8 hex characters appear in run IDs (`<execution>-<hash8>-i<n>`).
  - They appear in the stored postrun image tag (`postrun-e<execution>-h<hash8>-i<nn>`).
  - They are stored on each container-run record as `permutationHash`, which `show` and `checkout` use.
  - The scheduler uses the full hash to give each permutation's first run its cache head start.
- **Prerun image hash.** It names and dedupes the image.
  - The local tag is `thunderjar-prerun:<hash8>`, and the stored tag is `<repository>:prerun-h<hash8>`.
  - `ensureImages` builds one image per distinct image hash, however many permutations share it.
  - Because the tag is derived from content, a later execution finds the image already in the runtime or the registry and skips the build.
  - `purge` uses it to find the images to remove.
- **Parameter hashes.** They are stored with each permutation (shown as the layer, value and hash), so two permutations can be compared parameter by parameter.

### From Dockerfile to image

`ensureImages` builds each distinct image from a temporary build context that holds the `Dockerfile` and each folder parameter's `files/` copied to `parameters/<role>/`, with symlinks followed. The role names the folder, not the parameter, so the Dockerfile doesn't depend on parameter names. A fragment that names another parameter's folder is a config error. The context is deleted afterwards, whether or not the build succeeded.

--- fragments/reply/03-one-container-run.md ---
## One container run: from prerun image to postrun image

Step 7 of the overview, in detail. The code is `src/runNext/runPermutation/runPermutation.ts`, with `src/execution/runScript.ts` (what the container executes), `src/execution/containerRun.ts` (reading the timing) and `src/docker/docker.ts` (`runContainer`, `commitContainer`).

```mermaid
flowchart LR
  A["docker run prerun image: timedRun()"] --> B["collect: run.json, result.json, stderr.log"]
  B --> C["docker commit to postrun image"]
  C --> D["secret search"]
  D --> E["record container run"]
  E --> F["upload (if image store)"]
  E --> G["measure (if completed)"]
```

### What the container executes

The container starts from the prerun image with the entrypoint replaced by `sh -c <timedRun()>`. `timedRun()` is a short shell script, and it is the only thing Thunderjar adds to the image's own contents:

1. Write `{"startedAt": …}` to `/thunderjar/run.json`.
2. Delete any old `/thunderjar/result.json`, so a result is always this run's.
3. Print a start marker line (`thunderjar: run script started`).
4. Run `sh /thunderjar/thunderjar-run.sh`, with its stderr sent to `/thunderjar/stderr.log`. This script is the harness's. It is what calls the agent with the prompt and model.
5. Write `startedAt`, `finishedAt` and the script's `exitCode` to `run.json`. This script itself always exits 0.

`docker run` gets the options from the permutation:

- `-e NAME` for the harness's required env vars and for the test case's `secretEnv`. Only names are passed, so the values come from Thunderjar's environment.
- `-e NAME=value` for the test case's `env`.
- The base image's `runOptions`.
- `--pull` as the runtime says.

Two timers watch it:

- **Start timeout.** If the start marker doesn't arrive in 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), Thunderjar gives up. The container never started, so it is recorded as `crashed` (`failedToStart`) and there is nothing to commit.
- **Agent timeout.** Once the marker arrives, the initial prompt's `timeoutSeconds` starts. If it runs out, `docker kill` is tried up to three times. A killed run is `timedOut`. `run.json` then holds only the start, so the finish time is when the kill happened.

### What gets collected

Collection reads three files out of the stopped container with `docker cp`, before the commit:

| File | What it gives |
|---|---|
| `/thunderjar/run.json` | Start and finish times and the exit code, parsed into the `execution`. Invalid or missing is an error, and the run is `crashed`. |
| `/thunderjar/result.json` | The harness result, as text. `null` if the agent left none. |
| `/thunderjar/stderr.log` | The run script's stderr. Only its last part is stored. |

The outcome follows from `execution`: timed out is `timedOut`, a non-zero exit code is `crashed`, otherwise `completed`.

The container-run record is built from these (`containerRunRecord`):

- **Identity.** Execution ID, test case, task, permutation number and hash, iteration, and the postrun image name. With an image store that is the pushed name, not the local one.
- **Parameters.** Each axis's name, parameter hash and resolved value. Also the harness, its version and the model ID.
- **Env.** Only names for secrets. Values appear only for the test case's plain `env`.
- **`execution`.** The timing and exit code above.
- **`harnessResult` and `harnessStderr`.** The raw text.
- **`reply`.** The harness's `collectReply` applied to the result text. If there is no result file, no `collectReply`, or it throws or returns a non-string, the reply is `unavailable` with a reason.
- **`tokenCosts`.** The harness's `collectTokenCosts` applied to the result text, the same way.
- **`result`.** Empty `{}` until measuring fills it in.
- **Secrets.** `secretsFound` or `secretSearchFailed`, if the secret search below produced either.

### How the postrun image is made

`docker commit` turns the stopped container into the postrun image (tagged `postrun-e<execution>-h<hash8>-i<nn>`, see section 2). It captures the file system exactly as the agent left it, including the `/thunderjar/*` files. The image's config is rewritten so it doesn't carry the run:

- **Entrypoint and command.** Copied from the prerun image, so starting the postrun image doesn't run the agent again.
- **Environment.** `docker commit` would save every variable the container was given, including API keys, and an image store would push them. So the config is rebuilt from the prerun image's variables. Any variable the container had that the image doesn't is set to an empty string, because Docker can't remove a variable from a commit. The values are never read: only the container's variable names are inspected.
- **Test case `env`.** These are not secret, so they are set to their values and the postrun image keeps them.

The config is cleaned, but the files are not. The agent might have written a key into a log, a `.env` or a shell history. So, if the agent was given any secret variable by name, a short-lived container from the postrun image checks its files for each secret's value:

- Only values of at least 12 characters are searched.
- The container compares files against `$NAME` inside Docker and writes only names and paths to `/thunderjar/secret-search.tsv`. The values never leave Docker.
- It is capped at 120 s (`THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS`).
- A hit is recorded (`secretsFound`, 20 paths kept) and logged as a warning. A search that fails is recorded as `secretSearchFailed`. Neither stops the run.

Last, the record is saved to the run data store. Only then do the upload and the measuring start, in parallel, and both read the postrun image. The container itself is always removed in a `finally`, whether or not the run worked.

### What a run can end as

| Outcome | When | Committed, uploaded, measured |
|---|---|---|
| `completed` | Exit code 0, not timed out | Yes, yes, and measured if the task has measurements |
| `crashed` | Non-zero exit, or the container never started, or Docker or the store failed | Committed and uploaded if it started. Not measured |
| `timedOut` | Killed at the agent timeout | Committed and uploaded. Not measured |
| `abandoned` | Force quit before it started or while the agent ran | No commit, no image, no measures |

If only measuring fails, the run stays `completed` and the reason goes in `error`.

Each phase (`agent`, `collect`, `commit`, `secretSearch`, `measure`) is timed into the run state and traced, which is what `--timings` shows.

--- fragments/reply/04-measurements.md ---
## Measurements: declared, executed, scored

Step 7.7 of the overview, in detail. The code is `src/config/measurements.ts` (loading), `src/execution/measure.ts` and `measurementContext.ts` (running), `src/instruments/` (the checks) and `src/execution/{scoreOf,aggregate}.ts` (turning measures into numbers).

```mermaid
flowchart LR
  D["declaration: tasks/&lt;task&gt;/measurements/*.ts"] --> M["measure: instrument.evaluate on the host"]
  M --> X["context: commands run in a measurement container"]
  M --> S["stored measure (raw value) on the container-run record"]
  S --> A["aggregate: score per run, one stat per permutation"]
```

### How a measurement is declared

A task's measurements are the `.ts` files in `tasks/<task>/measurements/`. The file name is the measurement's name. A file with a further dot (`isPrime.test.ts`) is a file that comes with a measurement, not a measurement. Each file calls `declareMeasurement` with three things:

- **`instrument`.** One of the built-ins: `fileCreated`, `grep`, `bunTestFile`, `replyMatches`, `skillInvoked`, `toolCalled`, `fileRead`, `shell`, `commits`, `filesChanged`, `jsAst`.
- **`config`.** The instrument's settings, such as `shell`'s `command`. A config field that names a bundled file (the test file of `bunTestFile`) is resolved to a host path.
- **`metrics`.** One or more named numbers to get from it: `{ stat, score?, better? }` each.

Loading happens in `runCommand`, before anything is built. Every problem is collected and reported together, and a bad file is left out. It checks:

- The instrument is known and its `checkConfig` passes.
- Bundled files exist.
- There is at least one metric, with an identifier for a name, a known `stat`, and `better` of `higher` or `lower`.
- A metric without a `score` needs an instrument with a default score, and its `stat` must combine that score's kind.

Each measurement gets a **content hash**: the instrument, its value-shape `version`, its config and the content of its bundled files. The name and the metrics are left out. They are read when results are read, so editing a metric re-scores old runs without re-measuring them. Changing the config or the instrument's version makes old measures *stale*.

### Where they execute

An instrument's logic runs on the **host**. It asks a `MeasurementContext` for what it needs: `exec`, `readFile`, `writeFile`, `glob`, `skillsInvoked`, `toolCalls`, and the recorded `reply` and `harnessResult`. Those calls run **inside a measurement container**.

- **When.** Only for a `completed` run, right after the commit, in parallel with the upload.
- **The container.** It is started from the *postrun* image, so it sees exactly what the agent left, in the image's working directory. It is named `<container>-measure-<n>` and is removed afterwards. It is never committed, so nothing a measurement writes reaches the image. A `shell` command that edits files can't change the run.
- **Secrets.** The postrun image has its secret variables blank, so the container is given them by name from Thunderjar's own environment.
- **Round trips.** Each context call is one command in a shell session in the container, not a `docker exec` each. On a remote runtime that is one round trip.
- **Sharing.** All measurements that need a container share one. They run one after another, in name order, so what one writes the next sees. Only `replyMatches` doesn't need a container. It reads the recorded reply, gets a context with no container (any file or command call throws) and runs at the same time as the others.
- **Failures.** An instrument that throws gets `erroredWhileMeasuring` and the others still run. If a container can't be opened, the whole step fails: the run stays `completed` with the reason in `error`, and no measures are saved. A force quit removes the measurement containers and the measures are dropped.

`thunderjar remeasure` uses the same code on a past run, with the current measurements, from its postrun image (pulled if needed). The agent doesn't run again.

### What gets stored

Each measurement writes one measure onto the container-run record's `result`, keyed by name: the instrument, the content hash, the time taken, and an outcome:

| Outcome | Meaning |
|---|---|
| `measured` | Carries the instrument's raw `data`, such as `{ exitCode, stdout, stdoutTruncated }` for `shell` (stdout capped at 64 KiB). |
| `skipped` | Nothing to measure, such as no file matched. Has an optional reason. |
| `erroredWhileMeasuring` | The instrument failed, with its message. |

The store keeps the raw value, not the score. So the numbers below are computed when results are read.

### From values to the numbers you see

`aggregatePermutation` combines a permutation's iterations, for each measurement and each of its metrics as declared now:

1. **Pick the runs with a value.** A run is left out of every metric of a measurement if its measure is missing (`notMeasured`, for example a crashed run), `skipped`, `erroredWhileMeasuring`, or `stale`.
2. **Score each value.** `scoreOf` uses the metric's own `score` function, or the instrument's default (for example `shell` is whether it exited 0). It returns a number or a boolean.
   - `undefined` means *not applicable*: the run is left out of that metric.
   - A throw, a non-finite number, or the wrong kind of score is *scoreFailed*: left out, with the reason.
3. **Combine.** One `stat` over the scores, with booleans as 1 and 0.

| Stat | Takes | Gives |
|---|---|---|
| `rate` | booleans | Mean: the fraction that were true |
| `count` | booleans | Sum: how many were true |
| `mean`, `median`, `min`, `max`, `sum` | numbers | As named |

Nothing is filled in with zero. Each metric reports its `value`, how many runs were `applicable`, how many were `notApplicable`, and the `failed` ones with reasons. `leftOut` lists every run left out and why. So a rate of 1.0 can come from one applicable run out of five. `value` is `undefined` if no run applied. `better` only tells the viewer which direction is good, and has no effect on the number.

`executionSummary.ts` calls the aggregation to build the execution summary.

--- fragments/reply/05-configuration.md ---
## Configuration: `thunderjar.config.ts` and run data

The code is `src/config/projectConfig.ts` (loading and defaults), `src/api/declarations.ts` (`declareConfig` and the types), `src/cli/dataDir.ts` (opening the run data store) and `src/cli/index.ts` (the environment settings).

### What goes in `thunderjar.config.ts`

The file is `.thunderjar/thunderjar.config.ts`. It default-exports `declareConfig({...})`. `runCommand` loads it before anything is built, and reports every problem together.

| Field | Required | What it does | Default |
|---|---|---|---|
| `imageStore` | yes | `{ repository, deleteCommand? }` is a registry repository that prerun and postrun images are pushed to, using your `docker login`. `null` keeps images in the local Docker daemon, with no push and no login. `deleteCommand` is run by `purge image` for registries that refuse the standard delete. | none: must be given, as `null` if unused |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | none: must be given |
| `build` | no | `secrets`: `{ id, env }[]`, each passed as `docker build --secret id=…,env=…` and checked as set before the build. `ssh`: pass your SSH agent to the build. `concurrency`: prerun images built at once. | no secrets, `ssh: false`, `concurrency: 1` |
| `runtime` | no | `command`: the docker CLI prefix, such as `["docker", "--context", "cloud"]`. `concurrency`: containers at once. `beforeExecution` and `afterExecution`: commands run once per execution, given `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` and `THUNDERJAR_EXECUTION_ID`. A runtime needs an `imageStore`. | the local Docker daemon, `concurrency: 1` |

`runtime.beforeRun` and `afterRun` are the old names of the two hooks. They still work and give a deprecation warning. The scaffold from `thunderjar init` has `imageStore: null` and a SQLite store.

### Where run data is stored

`runDataStore` decides. It holds the execution records and the container-run records with their measures (see sections 1 and 3).

| Store | Where | Notes |
|---|---|---|
| `sqliteStore({ path })` | A file. A relative `path` is relative to the folder that holds `.thunderjar/`. | `init` writes `./.thunderjar/.data/runs.sqlite`. |
| `postgresStore({ urlEnv })` | The database whose URL is in the variable `urlEnv` names, such as `THUNDERJAR_DB_URL`. | The config never holds the credential. A run stops with a config error if the variable is unset. Tables are in `schema` (default `thunderjar`). `thunderjar db migrate` creates and updates them, using the URL in `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). The runtime URL only needs select, insert and update. |

The `--data-dir <dir>` option overrides the config. It uses `<dir>/runs.sqlite`, a local SQLite file, and the config's `runDataStore` isn't consulted. The folder is relative to the current directory. The store is also checked in preflight, and `thunderjar run` records where it is.

Postrun images are stored separately: in the local Docker, or the `imageStore` repository.

### Environment variables

Thunderjar reads its environment variables from the shell that runs it, mostly in `src/cli/index.ts`. They tune concurrency, timeouts, logging and tracing, and hold the credentials the config names.

--- fragments/reply/06-remote-runtimes.md ---
## Remote runtimes: containers that aren't on your machine

The code is `src/cli/index.ts` (the two Docker services), `src/docker/docker.ts` (`DockerRuntime`), `src/docker/shellSession.ts`, `src/execution/{runtimeHooks,runtimeProbe}.ts` and `src/runNext/{ensureImages,runManifest}`. The project's own example is `.thunderjar/fly-client/` with the remote branch of `.thunderjar/thunderjar.config.ts`.

### What makes a runtime remote

Set `runtime.command` in the config, such as `["docker", "--context", "cloud"]`. Thunderjar puts that prefix in front of every `docker` subcommand it sends to the runtime. It has no other idea of "remote": the command could reach a cloud machine over SSH, or a script that starts one first. A runtime needs an `imageStore` (`null` is a config error), because the remote daemon can't see your local images. The command is read from the config at startup, so it applies to every command that uses the runtime.

`src/cli/index.ts` builds two Docker services:

| Service | Reaches | Used for |
|---|---|---|
| `hostDocker` | Your own `docker` (`THUNDERJAR_DOCKER`) | `docker login` check and "is this image in the registry?" |
| `runtimeDocker` | The runtime's command. With no `runtime`, it is the same object as `hostDocker`. | Everything else: build, pull, push, `run`, `cp`, `commit`, measurement containers, cleanup |

### How a run differs

The steps are those in sections 1 to 4. These are the differences.

- **Preflight.** Still on your machine: `docker login` for the registry, build secrets and the run data store. It doesn't contact the runtime. `thunderjar doctor` does: it builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime. Run it first.
- **Hooks.** `beforeExecution` runs before images are made, and `afterExecution` after the run. Each is given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`, so a hook can start a machine and size it for the run. A hook that fails stops the run.
- **Prerun images.** The host asks the registry whether the image is there. Then the runtime does the work:
  - Already on the runtime: nothing.
  - In the registry: the runtime pulls it.
  - Otherwise: the runtime builds it, from a build context made on your machine and sent to it, and pushes it to the store.
- **Starting a container.** `docker run` is given `--pull missing`, so the runtime fetches an image it lacks. A local daemon never pulls. The start timeout is long (600 s) because a remote runtime can be slow to start.
- **Collecting, committing, secret search.** All run on the runtime. `docker cp` copies the three files back to your machine's temporary folder. The commit and the secret search happen next to the container, so secret values don't travel.
- **Postrun images.** Pushed to the image store from the runtime, not from your machine. The stored image name is the pushed one, because the local name may exist only on a runtime that's gone.
- **Measurements.** Each measurement container starts on the runtime. A `docker exec` can cost several round trips (about 1.8 s on Fly, in the code's comment), so every context call goes through one shell session per container: a single `docker run --interactive` that reads commands from stdin. This is why the measurements of one run share one container and run in sequence.
- **Disk.** Before and after the execution it logs the runtime's Docker disk use, only when the runtime isn't your machine.
- **Run data.** Stays where `runDataStore` says. The records are written from your machine, so a remote run needs a store that machine can reach. Postgres is the usual choice if several machines record.
- **Ctrl+C and cleanup.** Containers are removed by name prefix through the runtime. A container that started too late to be removed with its run (after a start timeout) is removed at the end.

### Example: the Fly setup in this repo

With `THUNDERJAR_REMOTE=1`, the config sets `imageStore` to a ghcr repository, `runDataStore` to Postgres (`THUNDERJAR_RUN_DATA=sqlite` keeps the local SQLite file instead) and `runtime.command` to `bun ./.thunderjar/fly-client/index.ts docker`. Container concurrency and build concurrency are both `FLYIO_INSTANCE_SIZE` (default 16) times `CONCURRENCY_RATIO` (default 2). The config sets no hooks: the client starts the machine itself. The fly client:

- Creates or starts the Fly machine when a `docker` command arrives.
- Forwards each command to the machine's daemon over one shared SSH connection, passing stdin, output and the exit code through.
- Adds `--network host` to `build`.
- Resets a timer when each command ends. A detached `watch` process stops the machine after `FLY_SLEEP_MINUTES` of idle and destroys it after `FLY_DESTROY_MINUTES`. Idle means no running containers and no `docker` command in flight.

Thunderjar knows nothing of Fly. It only runs the command. Setting up a different cloud means a different `command` and, if needed, hooks.

--- fragments/notes/01-sources.md ---
# Notes
- Guide is built from src/runNext/** (the live path; src/cli/commands/run/run.ts imports runCommand from runNext), plus src/execution/{planExecution,prerunDockerfile,runScript,measure,measurementContext}.ts.
- src/runNext/AGENTS.md has the level diagram and Ctrl+C table. docs/how-it-works.md is partial/stale.
- Section 02 sources: src/config/permutations.ts, src/execution/{hashPermutations,prerunDockerfile,images,prerunBuilds}.ts, runNext/{plan,ensureImages}. Read in full; not run.
- Not yet read: harness fragments (src/helpers/harness), instruments, saveSummary internals, store schema, remote runtime (fly-client). Future sections: those.
- Unverified: that harnesses write the model ID into the image (comment in permutations.ts says so; I didn't open a harness). Purge use of imageHash seen only at purge.ts:163.
- Section 03 sources: runNext/runPermutation/runPermutation.ts, runNext/timed/timed.ts, execution/{runScript,containerRun,secretSearch,reply}.ts, docker/docker.ts (runContainer, commitContainer, scrubbedEnvChanges). Read; not run.
- 03 checks: docker cp confirmed; stderr keeps last bytes (storedStderr). Unverified: exact local postrun tag prefix (images.ts postrunImage not opened); harness script contents not opened.
- Section 04 sources: config/measurements.ts, execution/{measure,measurementContext,scoreOf,aggregate,remeasure}.ts, instruments/{instrument,instruments,shell}.ts, runPermutation.ts L252-300. Read; not run.
- 04 unverified: only replyMatches has usesContainer:false (grep'd); other instrument internals not read; `thunderjar remeasure` CLI command name not checked (only execution/remeasure.ts); saveSummary->aggregate link inferred from grep of executionSummary.ts; "name order" comes from tsFilesIn sorting (not checked, checkMeasurements doc says sorted by name).
- Section 05 sources: api/declarations.ts L890-1128, config/projectConfig.ts, cli/{index,dataDir,program,colour}.ts, docker/{docker,registry}.ts, execution/secretSearch.ts, config/requiredEnv.ts, runNext/AGENTS.md env table, harness requiredEnv via grep. Read; not run.
- 05 unverified: "store is also checked in preflight, and run records where it is" (from overview, not re-read); imageStore/runDataStore required (type says so; didn't test missing); capture vars excluded; whether claudeCode apiKeyEnv semantic exact. TMPDIR use seen in docker cp + measureTesting only. Check any bug: --data-dir "relative to cwd" from openStore resolvePath(cwd).
- Section 06 sources: cli/index.ts (hostDocker/runtimeDocker), docker/{docker,shellSession}.ts, execution/{runtimeHooks,runtimeProbe}.ts, runNext/{ensureImages,runManifest,runCommand}, services/Docker/Docker.ts, config/projectConfig.ts runtimeProblem, .thunderjar/{thunderjar.config.ts,AGENTS.md,fly-client/index.ts}. docs/remote-runtimes/index.md is TODO.
- 06 unverified: that `doctor` CLI is what calls probeRuntime (inferred from file header); docker cp/commit/secret search on runtimeDocker (inferred from runPermutation using runtimeDocker only); build context sent from host (inferred from buildPrerunImage making temp dir locally); dockerRuntimeCommand (cli/index.ts) not read, so how command is found is from config.
- Section 07 sources: services/Interrupts/Interrupts.ts, runNext/AGENTS.md Ctrl+C table, runCommand.ts, runManifest.ts, runPermutation.ts L96-300, ensureImages.ts, uploadQueue.ts. Read; not run. Unverified: execution record 'failed' persisted after quit; upload counted as failed (CANCELLED -> fail).
- Section 06 re-checked against source (turn 2): cli/index.ts, ensureImages, runManifest, runtimeHooks, projectConfig runtimeProblem, shellSession, measurementContext, runtimeProbe/doctor, fly-client/{docker,index}.ts, .thunderjar/{AGENTS.md,thunderjar.config.ts}. Nothing planned/removed was in the section (runner mode and --local, removed/planned, were never in it). Fixed fly concurrency (FLYIO_INSTANCE_SIZE x CONCURRENCY_RATIO, also build), added idle watch, no hooks in config. Not run.
- Section 06 re-checked against source (turn 2): cli/index.ts, ensureImages, runManifest, runtimeHooks, projectConfig runtimeProblem, shellSession, measurementContext, runtimeProbe/doctor, fly-client/{docker,index}.ts, .thunderjar/{AGENTS.md,thunderjar.config.ts}. Found nothing planned or removed in the section (runner mode and --local were never in it). Fixed Fly concurrency (FLYIO_INSTANCE_SIZE x CONCURRENCY_RATIO, also build), added idle watch, no hooks in config. Not run.
- Roadmap section dropped by user request: doc covers only what exists.
- Section 05: env var tables removed by user request (too detailed); one sentence remains. Don't re-add.

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

--- fragments/reply/01-overview.md ---
# How a thunderjar run works

## Overview: from `thunderjar run <test case>` to recorded results

`thunderjar run` is one *execution* of a test case. It turns the test case into a matrix of *permutations*, builds one Docker image per distinct permutation, runs the agent in a container from each image (once per iteration), commits each container into an image, measures that image, and records everything in the run data store.

The code is `src/runNext/`, in three levels: `runCommand/runCommand.ts`, `runTestCase/runTestCase.ts` and `runManifest/runManifest.ts`. The level diagram is in `src/runNext/AGENTS.md`. Each level hands the next a narrower job. Below level 1 nothing prints: everything writes to a shared state object that the displayer draws.

```mermaid
flowchart TD
  cli["src/cli/index.ts: builds every service once"] --> cmd["run command (src/cli/commands/run/run.ts)"]
  cmd --> L1["L1 runCommand: resolve test case, preflight, Ctrl+C"]
  L1 --> L2["L2 runTestCase: plan, hooks, ensureImages"]
  L2 --> L3["L3 runManifest: record execution, schedule runs, drain uploads"]
  L3 --> P["runPermutation (per run): agent, commit, record, measure, upload"]
```

### Source files by step

| Step | Files |
|---|---|
| 1 | `src/cli/index.ts`, `src/cli/commands/run/run.ts` |
| 2, 3 | `src/runNext/runCommand/runCommand.ts`, `src/config/projectConfig.ts`, `src/config/measurements.ts` |
| 4 | `src/runNext/plan/plan.ts`, `src/runNext/types.ts` |
| 5 | `src/runNext/runTestCase/runTestCase.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/execution/prerunDockerfile.ts` |
| 6 | `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts` |
| 7 | `src/runNext/runPermutation/runPermutation.ts`, `src/execution/runScript.ts`, `src/execution/measure.ts` |
| 8 | `src/runNext/runManifest/runManifest.ts`, `src/runNext/uploadQueue/uploadQueue.ts`, `src/execution/saveSummary.ts` |

### The steps

1. **Startup.** `src/cli/index.ts` builds every service (Docker, clock, run data store, displayer, tracer, interrupts and so on) in one place. The `run` command only renames them into `Dependencies`. It builds nothing itself.
2. **Resolve (L1, `runCommand`).** It finds the `.thunderjar/` root, loads `thunderjar.config.ts` and the test case, and applies CLI overrides. It checks that required env vars are set. It then hashes every permutation and loads the task's measurements. The result is one `TestCaseConfig`.
3. **Preflight (L1, skipped for `--dry-run`).** Fails in seconds, before anything is built. It checks build-secret variables, `docker login` for the image store's registry, and that the run data store is usable.
4. **Plan (L2, `plan`).** A pure function. It lays the config out as a `Manifest`: permutations (cross product of base image, code state, prompt set, harness/model, task and initial prompt) and, per permutation, `iterations` runs. Each run has a run ID, a container name and a postrun image name. The execution ID is a new ULID. `--dry-run` stops here and prints the manifest.
5. **Hooks and images (L2, `ensureImages`).** The runtime's `beforeExecution` hook runs first. Permutations with the same image hash share one prerun image. For each image, in parallel up to the build concurrency:
   - If the runtime already has it, skip.
   - If an image store is configured and the image is in the registry, pull it.
   - Otherwise build it, and push it if there is a store.

   The Dockerfile is the parameters' fragments joined in a fixed order: base image, `WORKDIR /workspace`, code state, prompt set, a git tag of the starting commit, harness, initial prompt. The harness fragment writes `/thunderjar/thunderjar-run.sh`. `--build-only` stops here.
6. **Schedule (L3, `runManifest` and `scheduler`).** It records the execution as `running`, then starts one worker per concurrency slot.
   - Each permutation's first run gets a head start (`THUNDERJAR_CACHE_WARMUP_MS`, 5 s by default) so it can fill the prompt cache before its siblings start.
   - New runs wait while the upload backlog is over the cap.
7. **One run (`runPermutation`).** Never throws. A failure comes back as a record with an outcome.
   1. `docker run` the prerun image. The container runs `timedRun()`, which wraps `thunderjar-run.sh` and writes start time, end time and exit code to `/thunderjar/run.json`. It is killed at the initial prompt's timeout.
   2. Read `run.json`, the harness result file and stderr out of the container.
   3. `docker commit` the container to its postrun image.
   4. Search the postrun image's files for the values of any secrets the agent was given.
   5. Record the container run in the store: parameters, execution timing, reply and token costs, both collected by the harness's functions.
   6. Enqueue the postrun image for push (if there is an image store) and measure it. These happen at the same time.
   7. Measure, but only if the agent `completed`. Crashed and timed-out runs are recorded and committed, not measured. Measurements run in throwaway containers from the postrun image, so they see exactly what the agent left. Instruments that need a container share one, run one after another. Instruments that only read the recorded reply or result don't open one. The measures are written back onto the same container-run record.
8. **Finish (L3).** It waits for the upload queue to drain. It then records the execution as `complete` if every run completed and every upload succeeded, or `failed` otherwise. It saves a summary, which is also saved after each run so a viewer can follow along. L2 then runs `afterExecution`, and L1 stops the displayer and flushes tracing.

The exit code is 1 if the execution failed. Ctrl+C or SIGTERM removes the execution's containers and runs `afterExecution`. The exit code is then 130 or 143, and unfinished runs are recorded as `abandoned`.

### Where results end up

- The run data store holds an execution record, and one container-run record per run, with its measures.
- It is a SQLite `runs.sqlite` by default, or Postgres, per `runDataStore` in the config or `--data-dir`.
- Postrun images are the other artefact: kept in the local Docker, or pushed to the image store.

--- fragments/reply/07-ctrl-c.md ---
## Ctrl+C: what happens mid-run

The code is `src/services/Interrupts/Interrupts.ts`, and the handlers in `src/runNext/runCommand/runCommand.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/scheduler/scheduler.ts`, `src/runNext/runPermutation/runPermutation.ts` and `src/runNext/uploadQueue/uploadQueue.ts`. The table of what each level does is also in `src/runNext/AGENTS.md`.

There is no graceful wind-down. Ctrl+C (SIGINT) or SIGTERM quits at once. Only `run` listens (`runCommand` starts and stops the listening), because a SIGINT listener replaces the default exit and other commands would stop exiting on Ctrl+C.

### The signal

`deps.interrupts` gives one `AbortSignal`, `forceQuit`. It aborts once, and keeps the first signal as its reason. Each level watches it and reacts for itself. The terminal also sends Ctrl+C to the `docker` child processes, as they share Thunderjar's process group, so they would stop anyway.

### What each level does

1. **L1, `runCommand`.**
   1. Marks the run state as stopping, with the error `Interrupted (SIGINT)` (or `SIGTERM`).
   2. If the test case is resolved and it isn't `--dry-run`, it prints `Interrupted …: stopping execution <id>'s containers.`
   3. It removes every container whose name starts with the execution's prefix, through the runtime.
   4. It runs `afterExecution` (once).
   5. It returns exit code **130** for SIGINT or **143** for SIGTERM. It doesn't wait for the rest of the run.
   6. The displayer stops and tracing flushes, as usual.

   A `--dry-run`, or an interrupt before the plan exists, skips the cleanup and returns the code at once.
2. **L2, `ensureImages`.** No new build or pull starts. Images that hadn't started are `skipped`.
3. **L3, `runManifest` and scheduler.** No new run starts. Runs that never started are recorded as `abandoned` (`beforeStart`). The upload drain returns early. The execution is then recorded as `failed`, never `complete`.
4. **Each run, `runPermutation`.** It depends on where the run is:

| Where the run is | What happens |
|---|---|
| Image not yet built or pulled | The image is `skipped`. |
| Waiting for a slot | Never starts: `abandoned`. |
| Agent running, not yet committed | Its container is removed, which ends `docker run`. The run is `abandoned` (`running`), with no commit and no image. |
| Committed, measuring | The measurement containers are removed. Measures are dropped, and the run keeps its outcome with the error "measuring cancelled". |
| Committed, in the upload queue | No new push starts, and pushes in progress are cancelled. The upload counts as failed. |

An abandoned run is saved to the run data store with `abandoned` set on its `execution`, and no `containerRun` for a run that never started.

### Not covered

I read this from the code and didn't press Ctrl+C. I didn't check whether the execution record is saved as `failed` before the process exits, because L1 doesn't wait for L3 to finish.

--- fragments/reply/09-run-design.md ---
## Run design

How `thunderjar run` is built, from the code in `src/runNext/`, `src/services/` and `src/cli/index.ts`.

Files: `src/runNext/types.ts` (`Dependencies`, `Manifest`), `runCommand/runCommand.ts`, `runTestCase/runTestCase.ts`, `plan/plan.ts`, `runManifest/runManifest.ts`, `scheduler/scheduler.ts`, `uploadQueue/uploadQueue.ts`, `runPermutation/runPermutation.ts`, `src/services/Interrupts/Interrupts.ts` and `src/cli/index.ts`. Nothing here comes from a plan document.

### The three levels

Each level hands the next a narrower job. Only level 1 starts and stops the displayer. Lower levels write to the run state (`deps.state`) and never print.

| Level | Function | Job |
|---|---|---|
| 1 | `runCommand(name, options, deps)` | Splits the options, resolves the test case, runs preflight, and wraps the rest in the displayer, the tracer's root span and the Ctrl+C handler. Returns the exit code. |
| 2 | `runTestCase(config, deps, mode)` | Calls `plan`, puts the manifest in the state, then runs `beforeExecution`, `ensureImages` and level 3. `afterExecution` runs in a `finally`. The mode decides where it stops. |
| 3 | `runManifest(manifest, config, deps)` | Builds the upload queue and the scheduler, records the execution, runs every run through the scheduler, drains the uploads and records how it ended. |

`splitOptions` sorts the command-line options into three kinds:

- **Overrides** (`--iterations`, `--harness-model` and the like) are merged into the `TestCaseConfig`.
- **Mode** (`--dry-run`, `--build-only`, or `full`) goes to level 2 only. Both together is a config error. `dry-run` stops after `plan` and `build-only` after `ensureImages`.
- **Output** (`--json`) sets the displayer's mode and goes no further.

`--concurrency`, `--image-prefix` and `--timings` are also taken out of the overrides. Concurrency and the prefix go into the config. `--timings` sets a flag on the state.

### Config and manifest

`resolveTestCase` builds the `TestCaseConfig`: the test case with overrides applied, plus everything an execution reads from the project. That is the project config (image store, build options, runtime hooks), each permutation loaded and hashed, and the task's measurements. Below level 1 nothing reads the project's files except to build an image. Concurrency is the first set of: `--concurrency`, `THUNDERJAR_CONCURRENCY`, `runtime.concurrency`, then 1.

`plan(config, { concurrency, executionId })` is pure. Level 2 gets the execution ID (a ULID) from the `random` service and passes it in. The `Manifest` holds:

- the execution ID, test case name, task, concurrency, build concurrency, image prefix, image store repository (or null) and overrides;
- each permutation: number, hash, image hash, parameters (layer, value, hash) in layer order, model ID, harness version, prerun image name (and the stored name with an image store), env names, test case env, secret env names, base image run options and the agent timeout;
- each run, in plan order with a permutation's iterations together: run ID (`<execution>-<hash8>-i<n>`), permutation hash and number, iteration, container name and postrun image name (and the stored name with an image store).

The manifest lists the image each permutation needs. It doesn't say which are missing: `ensureImages` works that out. So `--dry-run` shows the images needed, not the ones that would be built.

### Services

`src/cli/index.ts` is the only place that builds the real services, each once, up front. They are passed down as `Dependencies`.

| Service | Role |
|---|---|
| `env` | `cwd` and `variables` (the process environment) |
| `settings` | Numbers read from the environment in `index.ts`: concurrency, upload backlog cap (default 4), upload concurrency (default 2), cache warm-up (default 5000 ms) |
| `clock`, `random`, `fs` | Time and timers, ULIDs, the file system. Each has a fake for tests. |
| `hostDocker`, `runtimeDocker` | Two `DockerService` objects. They are the same object unless the config sets `runtime.command`. |
| `runStore`, `runStoreLocation` | The run data store, opened lazily on first use, and a function that says where it is |
| `state` | The `ApplicationState` store that lower levels write the run state to |
| `displayer` | Draws the state: interactive frames, or JSON on stop |
| `tracer` | Spans. Real (Honeycomb) only with `HONEYCOMB_API_KEY`, otherwise a no-op. |
| `stdout`, `stderr` | Output streams |
| `interrupts` | One `forceQuit` abort signal |

Which Docker each call uses:

- **`hostDocker`:** `checkLogin` in preflight, and `inRegistry` in `ensureImages`.
- **`runtimeDocker`:** everything else: listing images, build, pull, push, run, commit, copy, measurement containers, removing containers and disk usage.

A test can pass a fake for each service. There is no separate registry service: registry calls are methods on the Docker service.

### The scheduler

`runManifest` gives the scheduler `stop: forceQuit`, `isBackedUp: () => uploads.backlog() > uploadBacklogCap` and the settings (`cacheWarmupMs`, and a 1 s backpressure poll). It calls `scheduler.run(manifest, runPermutation, abandonRun)`.

The scheduler starts one worker per concurrency slot (at most the number of runs). Each worker takes the next run in manifest order, and starts the one after only when its own run ends. What a worker does before it starts a run:

1. **Cache warm-up.** The first run of a permutation is the lead. Its siblings wait until the lead has run for `cacheWarmupMs`, or until it finishes if that is sooner. A worker whose next run is waiting does not skip ahead to another run.
2. **Backpressure.** While `isBackedUp()` is true it sleeps and polls every second.
3. **Stop.** If `forceQuit` has aborted, it stops taking runs.

If `runPermutation` throws anyway, the scheduler records that run as `crashed` and the rest go on. Runs that never started are filled in at the end with `abandonRun(…, "beforeStart")`, in order.

### The upload queue

`createUploadQueue(runtimeDocker, deps, concurrency, { forceQuit })` has `enqueue`, `backlog`, `drain` and `failures`. It pushes postrun images in the order they were enqueued, up to the upload concurrency at once, so a run's slot frees at commit. The backlog counts images waiting plus images being pushed. A failed push is a failure, with the reason on its run. After `forceQuit`, waiting images fail as cancelled, in-flight pushes are cancelled and `drain` resolves at once. A failure makes the execution `failed`.

### One run

`runPermutation(run, context, deps, uploads)` is what the scheduler calls. It must never throw: it returns a `RunRecord` with an outcome (`completed`, `crashed`, `timedOut` or `abandoned`). Steps 7 and 7.1 to 7.7 of section 1 and sections 3 and 4 describe what it does. A run that never starts, or is force quit before the commit, is recorded by `abandonRun`.

### The execution

`runManifest` records the execution as `running`, marks every run `queued` in the state, and runs the scheduler. The summary is saved after each container run is recorded, one save at a time and in order, so a viewer sees the execution as it goes. After the drain it records `complete` only if all of these hold, and `failed` otherwise:

- nothing threw;
- no force quit;
- every planned run has a record;
- every run is `completed` with no `error`;
- no upload failed.

For a runtime that isn't the host it logs the runtime's disk use before and after. If a run gave up before its container started, the execution's containers are removed at the end by name prefix.

### Interrupts

There is one signal, `forceQuit`. Ctrl+C or SIGTERM aborts it, keeping the first as its reason (exit code 130 or 143). There is no wind-down signal: the first Ctrl+C quits. Section 7 has what each level does. Level 1 listens only while `run` runs.

### Not checked

I read this from the code and ran nothing. I didn't read the tests, and I read only part of `ensureImages`, `runPermutation` and the services' own code. Open questions in the code's own comments, such as whether the run settings move onto `Env`, are not settled by this section.

--- fragments/reply/10-glossary.md ---
## Glossary

Terms as this guide uses them, in alphabetical order.

| Term | Meaning |
|---|---|
| **Abandoned** | A run outcome: the run was force quit before it started or while the agent ran. No commit, no image, no measures. |
| **Agent timeout** | The initial prompt's `timeoutSeconds`. It starts once the container prints its start marker. A run killed at it is `timedOut`. |
| **Axis** | One of the five lists in a test case that a permutation picks from: base image, code state, prompt set, harness/model pair, initial prompt. |
| **Base image** | The axis that gives the Dockerfile's `FROM` line and system tools. It may carry `runOptions` for `docker run`. |
| **Code state** | The axis that sets the workspace the agent starts in: a commit, a patch, a subfolder, what is installed. |
| **Container run** | One `docker run` of a prerun image, and the record it leaves in the run data store. |
| **Content hash** | A measurement's hash of its instrument, version, config and bundled files. A change makes old measures stale. |
| **Execution** | One `thunderjar run` of a test case. It has an ID (a ULID) and an execution record. |
| **Force quit** | The one abort signal, raised by Ctrl+C or SIGTERM. There is no graceful wind-down. |
| **Fragment** | The piece of Dockerfile a parameter renders. Fragments are joined in a fixed order into one Dockerfile. |
| **Harness** | The coding agent at a pinned version (for example Claude Code). It writes `/thunderjar/thunderjar-run.sh` and the functions that read its reply and token costs. |
| **Image hash** | The hash of the final Dockerfile text and the `files/` hashes. Permutations with the same one share a prerun image. |
| **Image store** | The registry repository that prerun and postrun images are pushed to, or `null` for the local Docker daemon only. |
| **Initial prompt** | The axis that holds the task's prompt text and the agent timeout. |
| **Instrument** | A built-in check, such as `shell` or `grep`. Its logic runs on the host. |
| **Iteration** | One of a permutation's repeated runs. The count is set by the test case. |
| **Manifest** | The pure output of `plan`: the execution's permutations and runs. |
| **Measure** | The stored raw result of one measurement for one run, with outcome `measured`, `skipped` or `erroredWhileMeasuring`. |
| **Measurement** | A declared check on a task, in `tasks/<task>/measurements/`. It has an instrument, a config and metrics. |
| **Measurement container** | A throwaway container from the postrun image that measurements run commands in. It is never committed. |
| **Metric** | A named number taken from a measurement, with a `stat`, an optional `score` and a `better` direction. |
| **Parameter** | A named, reusable declaration for one axis, in `.thunderjar/parameters/`. |
| **Permutation** | One choice per axis. Its hash is made from the five parameter hashes, the model ID and the model settings. |
| **Postrun image** | The image made by `docker commit` of a finished container. It holds what the agent left. |
| **Preflight** | Checks made before anything is built: build secrets, `docker login`, the run data store. |
| **Prerun image** | The image built from a permutation's Dockerfile, before the agent runs. |
| **Prompt set** | The axis that puts instructions (`AGENTS.md`, `CLAUDE.md`, skills) over the code state. |
| **Resolve** | A parameter's optional host-side function. It runs once before rendering, and its JSON-like result is used by `applyParameter`. |
| **Run** | One iteration of one permutation. Its ID is `<execution>-<hash8>-i<n>`. |
| **Run data store** | Where execution and container-run records live: SQLite or Postgres. |
| **Runtime** | Where containers run: the local Docker daemon, or a remote one reached through `runtime.command`. |
| **Score** | The number or boolean a metric's `score` function, or the instrument's default, gives for one run's measure. |
| **Stale** | A stored measure whose content hash differs from the current measurement. It is left out of aggregation. |
| **Start timeout** | The wait for the start marker (600 s by default). If it passes, the run is `crashed` with `failedToStart`. |
| **Stat** | How a metric combines scores over iterations: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`. |
| **Task** | The single (not an axis) job a test case gives the agent, with its initial prompts and measurements. |
| **Test case** | The file in `.thunderjar/test-cases/` that lists the axes and the task. One execution runs one. |
| **`timedRun()`** | The short shell script the container runs. It wraps the harness script and writes `run.json`. |
| **Warm-up** | The head start (default 5 s) a permutation's first run gets, so it fills the prompt cache before its siblings start. |

--- fragments/reply/11-not-supported.md ---
## Not supported

- **Codex as a built-in harness.** `src/helpers/harness` has only `claudeCode`, `copilot` and `opencode`. Codex support was dropped (CHANGELOG 28142a6). You can still declare one yourself with `declareHarness`.
- **Runner mode.** The remote-runtime code has no such mode. A remote runtime is only `runtime.command`.
- **`--local`.** The `run` command has no such flag. `imageStore: null` keeps images in the local Docker daemon.

--- fragments/notes/02-run-design.md ---
- Section 09 run design: rewritten from code only (user asked; the plan doc is no longer a source). Sources: runNext/{types,runCommand,runTestCase,plan,runManifest,scheduler,uploadQueue}.ts, runPermutation.ts (abandonRun + doc comment), services/Interrupts, cli/index.ts, grep of hostDocker/runtimeDocker use. Not run; tests not read; ensureImages/runPermutation only partly read.
- Unverified: "--image-prefix"/"--timings" CLI flag spellings (from RunOptions fields only).
- Codex check (turn 3): no built-in helper (src/helpers/harness has claudeCode, copilot, opencode). CHANGELOG 28142a6 dropped Codex support; skills/tj-harness-model/SKILL.md L83 shows a user-declared Codex via declareHarness. Reply doc deliberately unchanged.
- Turn 4: added source-file lines to sections 01 (table by step), 07, 09; 02-06 already had them. Paths checked with ls; Types.ts location assumed src/runNext/types.ts (exists).
- Turn 5: added 10-glossary.md (terms from guide text only, not re-verified against code).

reply order: 01-overview.md, 02-permutations-and-images.md, 03-one-container-run.md, 04-measurements.md, 05-configuration.md, 06-remote-runtimes.md, 07-ctrl-c.md, 09-run-design.md, 10-glossary.md, 11-not-supported.md
notes order: 01-sources.md, 02-run-design.md
