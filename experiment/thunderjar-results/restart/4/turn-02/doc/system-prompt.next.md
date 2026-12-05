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

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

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

--- fragments/notes/sources.md ---
Sources: src/runNext/* (AGENTS.md, runCommand, runTestCase, plan, ensureImages, runManifest, runPermutation, scheduler), src/execution/runScript.ts, src/cli/commands/run/run.ts. Not read: hashPermutations, measure.ts, instruments, uploadQueue, services/RunDataStore. Note src/execution/planExecution.ts is still used by resolveTestCase.

Also read for section 2: src/execution/hashPermutations.ts, src/config/permutations.ts, src/execution/images.ts, prerunDockerfile.ts (joinFragments). Not read: purge internals, run record writer, renderFragment.

reply order: 01-overview.md, 02-permutations-and-images.md
notes order: sources.md
