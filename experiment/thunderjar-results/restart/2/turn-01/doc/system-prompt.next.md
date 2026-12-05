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

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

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

--- fragments/notes/01-sources.md ---
# Notes
- Guide is built from src/runNext/** (the live path; src/cli/commands/run/run.ts imports runCommand from runNext), plus src/execution/{planExecution,prerunDockerfile,runScript,measure,measurementContext}.ts.
- src/runNext/AGENTS.md has the level diagram and Ctrl+C table. docs/how-it-works.md is partial/stale.
- Not yet read: harness fragments (src/helpers/harness), instruments, saveSummary internals, store schema, remote runtime (fly-client), hashPermutations. Future sections: those.
- Overview is the first section only; user said "start with".

reply order: 01-overview.md
notes order: 01-sources.md
