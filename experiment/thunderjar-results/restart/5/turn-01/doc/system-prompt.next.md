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

--- fragments/notes/01-sources.md ---
Read for overview: src/runNext/{AGENTS.md,runCommand,runTestCase,plan,ensureImages,runManifest,scheduler,runPermutation}/*.ts, src/execution/{runScript,prerunDockerfile,measure}.ts, src/cli/commands/run/run.ts.
Not yet read in depth: uploadQueue, config/testCase.ts, store/runDataStore.ts (sqlite/postgres), Docker services, measurement contexts, instruments, harness helpers, fly-client.
src/execution/ is the older engine; runNext reuses its helpers (images, prerunBuilds, measure, saveSummary).
Prerun Dockerfile order: base image, WORKDIR /workspace, code state, prompt set, start tag, harness, initial prompt (see prerunDockerfile.ts).
Next: sections per level, image build, measurement, data store, Ctrl+C.

reply order: 01-overview.md
notes order: 01-sources.md
