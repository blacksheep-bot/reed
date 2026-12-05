You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "exp" at /tmp/claude-0/s/794509531196/scratchpad/tj/runs/394b2c97/sessions/exp.

- The user's answer lives as fragment files in /tmp/claude-0/s/794509531196/scratchpad/tj/runs/394b2c97/sessions/exp/fragments/reply/, one
  `##` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- /tmp/claude-0/s/794509531196/scratchpad/tj/runs/394b2c97/sessions/exp/fragments/notes/ works the same way and is for you. Keep sources,
  assumptions and anything the next session needs, one topic per fragment.
  Your context is cleared after every reply; anything not in a fragment is
  lost.
- Your chat reply is one line saying what changed. Never put the answer in
  chat.

Every fragment follows, as of the start of this turn. They are NOT in
document order (long-unchanged fragments come first); the document order is
listed at the end.

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

--- fragments/reply/01-overview.md ---
# How a thunderjar run works

## Overview: `thunderjar run <test case>` to recorded results

A run is one **execution** with a new ULID. It takes a test case, expands it into **permutations** (one per combination of base image, code state, prompt set, harness/model and initial prompt), runs each one **iterations** times in a Docker container, and records each container run and its measurements.

The code is in `src/runNext/`. `src/cli/commands/run/run.ts` only parses options and calls `runCommand`. Three levels do the work, and the lower levels never print. They write to the shared run state, and the displayer draws it.

```mermaid
flowchart TD
  cli["CLI: run.ts"] --> L1["L1 runCommand: resolve, preflight"]
  L1 --> L2["L2 runTestCase: plan, hooks, ensureImages"]
  L2 --> L3["L3 runManifest: record, schedule, drain uploads"]
  L3 --> P["runPermutation: one run"]
  P --> A["agent container"] --> C["commit postrun image"] --> R["record"]
  C --> M["measure in a fresh container"] --> R
  C --> U["upload postrun image"]
```

### Steps

1. **CLI.** `run.ts` turns flags (`--dry-run`, `--build-only`, `--concurrency`, `--json`, `--iterations`, overrides) into `RunOptions`. It maps `Services` onto `Dependencies`, and exits 130 or 143 if interrupted.
2. **Level 1, `runCommand`.**
   - It starts the displayer, a tracing root span and the Ctrl+C listener.
   - `resolveTestCase` finds the `.thunderjar` root and loads the project config. It loads `test-cases/<name>.ts`, applies the overrides and checks required env vars. It hashes every permutation, loads the task's measurements and picks the concurrency: `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then the runtime's, then 1.
   - `preflight` (skipped for a dry run) checks that build secrets are set, that `docker login` works for the image store, and that the run data store is usable. It fails here in seconds, before any agent runs.
3. **Level 2, `runTestCase`.**
   - The pure `plan()` builds the `Manifest`: every permutation and run, with its container name and prerun and postrun image names.
   - A dry run stops here and prints the manifest.
   - Otherwise the runtime's `beforeExecution` hook runs, then `ensureImages`. `--build-only` stops after that.
   - `afterExecution` always runs in a `finally`.
4. **`ensureImages`.** It de-duplicates by image hash. Per image, it uses what the runtime already has, or pulls it from the image store, or builds it (and pushes it, with a store). Builds run in parallel up to the build concurrency, and the first failure stops new ones.
5. **Level 3, `runManifest`.**
   - It records the execution as `running` in the run data store.
   - A scheduler runs one worker per concurrency slot over the manifest's runs.
   - It waits for the upload queue to drain, then records the execution as `complete`, or `failed` if any run didn't complete, an upload failed, or it was interrupted.
6. **`runPermutation`, one run.** It never throws.
   1. Run the container from the prerun image, executing the harness's `thunderjar-run.sh` under a timing wrapper, with the timeout.
   2. Read `run.json`, the harness result and the stderr out of the container.
   3. `docker commit` the container into the postrun image.
   4. Search the image's files for the values of secrets that were passed in.
   5. Record the container run (outcome, reply, token costs, harness result) in the run data store.
   6. Queue the postrun image for upload.
   7. If the agent completed and the task has measurements, run them in a throwaway container from the postrun image, then record the run again with `result` filled in.

   A crashed or timed-out agent is committed, recorded and uploaded, but not measured.

### Where the results end up

- **Run data store:** SQLite or Postgres, set in `thunderjar.config.ts`. It holds the execution record and one container-run record per run. `saveSummary` re-saves a summary after each run, so a viewer sees progress.
- **Postrun images:** pushed to the image store, if there is one.
- **Exit code:** 0 if the execution is `complete`, 1 if it failed, 130 or 143 if interrupted.

See the next sections for each level in more detail (not yet written).

--- fragments/reply/02-permutations-and-images.md ---
## From test case to permutations and prerun images

`resolveTestCase` (Level 1) does this work, through `planExecution` and `hashPermutations` in `src/execution/`. Nothing is built or run. `plan()` later copies the results into the manifest.

### Permutations

A test case names five **axes**, each an array: base image, code state, prompt set, harness/model pair and initial prompt. The task is one value, not an axis. `expandPermutations` takes the cross product, with the last axis varying fastest. Permutations are numbered from 1 in that order. A test case with axis sizes `[1, 1, 2, 2, 2]` has 8 permutations.

`hashPermutations` then does four things in order:

1. **Load** each parameter's declaration. Folder parameters are in `parameters/baseImages`, `codeStates` and `promptSets`. A harness is in `harnessModels/<harness>`, and an initial prompt in `tasks/<task>/initial-prompts/`. Each parameter is loaded once, however many permutations use it.
2. **Resolve.** Every parameter's `resolve`, if it has one, runs once per execution, before anything is rendered. A throw, or a result JSON can't hold, fails with a `ConfigError` that names the parameter.
3. **Render** each parameter's Dockerfile fragment with what it resolved to.
4. **Hash** (below), and join the fragments into the permutation's prerun Dockerfile.

The harness fragment must write `thunderjar-run.sh`, or the permutation is a config problem.

### What is hashed

Hashes are SHA-256 of the **output** of each parameter, never its source. Editing a comment changes nothing.

| Hash | Of |
| --- | --- |
| Base image, code state, prompt set | rendered fragment, the content of every file under its `files/` (by sorted path, symlinks followed), and for a base image its `runOptions` |
| Harness | rendered fragment, `requiredEnv` and `files/`. The fragment is rendered with a placeholder model ID, so the model is not in it |
| Initial prompt | rendered fragment and `timeoutSeconds` |
| **Permutation hash** | the five parameter hashes, the model ID, and the model's settings if it has any |
| **Image hash** | the full prerun Dockerfile, and the `files/` of the base image, code state, prompt set and harness |

The Dockerfile is the fragments joined in this order: base image, code state, prompt set, harness, initial prompt. This time the harness is rendered with the pair's real model.

The two hashes differ on purpose:

- The permutation hash says what was tested, so it includes things that don't change the image (such as the model's settings).
- The image hash says what gets built, and nothing else. `timeoutSeconds` and `runOptions` are not in it, because they only affect how the container runs. The model ID and prompt are in it, because the harness and initial prompt write them into the image.

### What the hashes are used for

Names use the first 8 hex characters of a hash.

| Hash | Use |
| --- | --- |
| Image hash | Names the prerun image: local `thunderjar-prerun:<hash8>`, stored `<repository>:prerun-h<hash8>`. `ensureImages` de-duplicates by it, so permutations with the same image build once. It decides whether to reuse, pull or build. The image is shared across executions, so an unchanged image is never rebuilt |
| Permutation hash | Identifies the permutation's runs: run ID `<execution id>-<hash8>-i<n>`, the stored postrun tag `postrun-e<execution>-h<hash8>-i<nn>` (`nn` counts from 0), and the permutation's results in the run data store. The scheduler uses it to give each permutation's first run a cache warm-up before its other iterations start |
| Parameter hashes | Recorded with each run as each parameter's `parameterHash`. They show which parameter changed between two executions |

Local container and postrun names don't use hashes. They use the execution ID and the permutation and iteration numbers, e.g. `thunderjar-postrun:<execution>-<p>-<i>`.

--- fragments/reply/03-container-run.md ---
## One container run

`runPermutation` (`src/runNext/runPermutation/`) does one run: one container from one prerun image. It never throws. A failure comes back as a `RunRecord` with an outcome of `completed`, `crashed`, `timedOut` or `abandoned`.

### What the container executes

`docker run --name <container> --entrypoint sh <prerun image> -c <timed script>`. The image already holds everything the agent needs. Thunderjar adds only a timing wrapper, from `timedRun()` in `src/execution/runScript.ts`. The wrapper does this:

1. Writes `{"startedAt": …}` to `/thunderjar/run.json`. If the run is later killed, the file still says when it started.
2. Deletes any old `/thunderjar/result.json`, so a result is always this run's.
3. Prints the line `thunderjar: run script started`.
4. Runs `sh /thunderjar/thunderjar-run.sh`, which the harness's fragment wrote. Its stderr goes to `/thunderjar/stderr.log`.
5. Rewrites `run.json` with `startedAt`, `finishedAt` and `exitCode`, so the wrapper itself exits 0.

How the container is started:

| Input | How it is passed |
| --- | --- |
| `runOptions` | Extra `docker run` options from the base image |
| Test case `env` | `-e NAME=value`. These aren't secret |
| Harness `requiredEnv` and test case `secretEnv` | `-e NAME`, by name only. The value comes from Thunderjar's environment and is never logged |

**Timeout.** The initial prompt's `timeoutSeconds` starts counting when Thunderjar sees the start line on stdout, not when the container is created. If it runs past that, it is killed with `docker kill`. If no start line arrives in time, the container is `notStarted`. The run is recorded as `crashed` with the reason, and there is nothing to commit.

### What is collected

After the container stops, three files are read out of it with `docker.readFile`:

| File | Gives |
| --- | --- |
| `run.json` | `execution`: start and finish times, exit code, whether it timed out, the timeout |
| `result.json` | `harnessResult`: the harness's own output. May be missing |
| `stderr.log` | `harnessStderr`, stored truncated |

The harness's functions then work on `harnessResult`:

- `collectReply` gives the `reply`.
- `collectTokenCosts` gives the `tokenCosts`. If it can't parse the result, the costs are `unavailable`.

The outcome comes from `execution`: `timedOut` if it was killed, `crashed` if the exit code isn't 0, otherwise `completed`.

The record also holds the permutation and its hash, the iteration, each parameter's name and hash, the harness version and model ID, and the postrun image reference. For env it keeps the names of the harness and secret variables, and the test case `env` values. It never keeps a secret's value.

### How the postrun image is made

`docker commit` turns the stopped container into `thunderjar-postrun:<execution>-<p>-<i>`. It captures the workspace and every file the agent and the timing wrapper left, including the three files above. The commit has three tweaks:

- **Entrypoint and command** are copied from the prerun image. Starting the postrun image doesn't run the agent again.
- **Environment is scrubbed.** `docker commit` would save every variable the container was given, including API keys, into the image config, and that config is pushed. So the env is reset to the prerun image's own variables. Secret variables the container had are set to blank. The test case's non-secret `env` is set back to its values. Only variable names are read from the container.
- **Secret search.** After the commit, a throwaway container searches the postrun image's files for the values of the secrets the agent was given. It records any matches as `secretsFound` (names and paths only), or `secretSearchFailed` if it couldn't search. This runs before the push.

The commit happens for `completed`, `crashed` and `timedOut` runs. It doesn't happen for `notStarted` or `abandoned` ones. The container is removed at the end in a `finally`.

### After the commit

1. The run is recorded in the run data store.
2. The image is queued for upload, if there is an image store. The upload runs alongside the measuring, because both only read the image.
3. If the agent `completed` and the task has measurements, each measurement runs in a throwaway container named `<container>-measure-<n>`, started from the postrun image. The image stays exactly as the agent left it. The record is saved again with `result` filled in.
4. A measuring failure leaves the run `completed`, with the reason in `error`.

### Ctrl+C

When the force quit fires (the code's `forceQuit` signal), a run changes as follows. How the signal relates to each Ctrl+C press was not checked:

- A run that hasn't started, or whose agent is still running, has its container removed. It is recorded as `abandoned`, with no commit and no image.
- A run that is measuring has its measurement containers removed and its measures are not saved. It stays `completed`, with the reason in `error`.

--- fragments/notes/01-sources.md ---
Read for overview: src/runNext/{AGENTS.md,runCommand,runTestCase,plan,ensureImages,runManifest,scheduler,runPermutation}/*.ts, src/execution/{runScript,prerunDockerfile,measure}.ts, src/cli/commands/run/run.ts.
Not yet read in depth: uploadQueue, config/testCase.ts, store/runDataStore.ts (sqlite/postgres), Docker services, measurement contexts, instruments, harness helpers, fly-client.
src/execution/ is the older engine; runNext reuses its helpers (images, prerunBuilds, measure, saveSummary).
Prerun Dockerfile order: base image, WORKDIR /workspace, code state, prompt set, start tag, harness, initial prompt (see prerunDockerfile.ts).
Next: sections per level, image build, measurement, data store, Ctrl+C.
Section 02 sources: src/execution/{hashPermutations,planExecution,images}.ts, src/config/permutations.ts, runNext/{plan,ensureImages,scheduler}.
Section 03 sources: runNext/runPermutation/runPermutation.ts, execution/runScript.ts, docker/docker.ts (runContainer, commitContainer, scrubbedEnvChanges), api/files.ts. Not read: secretSearch internals, measurementContext, uploadQueue.

reply order: 01-overview.md, 02-permutations-and-images.md, 03-container-run.md
notes order: 01-sources.md
