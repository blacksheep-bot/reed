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

--- fragments/reply/01-overview.md ---
# How a thunderjar run works

## Overview: from `thunderjar run <test case>` to recorded results

`thunderjar run` is one *execution* of a test case. It turns the test case into a matrix of *permutations*, builds one Docker image per distinct permutation, runs the agent in a container from each image (once per iteration), commits each container into an image, measures that image, and records everything in the run data store.

The code is `src/runNext/`, in three levels. Each level hands the next a narrower job. Below level 1 nothing prints: everything writes to a shared state object that the displayer draws.

```mermaid
flowchart TD
  cli["src/cli/index.ts: builds every service once"] --> cmd["run command (src/cli/commands/run/run.ts)"]
  cmd --> L1["L1 runCommand: resolve test case, preflight, Ctrl+C"]
  L1 --> L2["L2 runTestCase: plan, hooks, ensureImages"]
  L2 --> L3["L3 runManifest: record execution, schedule runs, drain uploads"]
  L3 --> P["runPermutation (per run): agent, commit, record, measure, upload"]
```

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

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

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

reply order: 01-overview.md, 02-permutations-and-images.md, 03-one-container-run.md, 04-measurements.md
notes order: 01-sources.md
