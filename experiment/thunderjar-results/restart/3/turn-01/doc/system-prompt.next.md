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

__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__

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

Not yet covered: parameter loading and image Dockerfiles, measurements, the Ctrl+C paths and the viewer.

--- fragments/notes/sources.md ---
Sources read: src/cli/index.ts, src/cli/commands/run/run.ts, src/runNext/{AGENTS.md,runCommand,runTestCase,plan,ensureImages,runManifest,scheduler,runPermutation}, src/execution/runScript.ts, RunDataStore.ts (grep only).
Not read yet: config loading (src/config), prerunBuilds/Dockerfile assembly, measure.ts, uploadQueue, displayer, Postgres details.
Doc plan: overview done; later sections = image building, measurements, interrupts, storage.

reply order: 01-overview.md
notes order: sources.md
