You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "exp" at /tmp/claude-0/s/794509531196/scratchpad/tj/runs/c36de723/sessions/exp.

- The user's answer lives as fragment files in /tmp/claude-0/s/794509531196/scratchpad/tj/runs/c36de723/sessions/exp/fragments/reply/, one
  `##` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- /tmp/claude-0/s/794509531196/scratchpad/tj/runs/c36de723/sessions/exp/fragments/notes/ works the same way and is for you. Keep sources,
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

`thunderjar run` is a pipeline in four stages. It resolves the test case, builds the images, runs the agent in a container for each run, then measures and records each one. The code is in `src/runNext/`, with helpers from `src/execution/`, `src/config/` and `src/services/`.

```mermaid
flowchart TD
  A["cli/index.ts: build services, parse argv"] --> B["runCommand (level 1): resolve test case, preflight"]
  B --> C["runTestCase (level 2): plan manifest, hooks"]
  C --> D["ensureImages: pull or build prerun images"]
  D --> E["runManifest (level 3): record execution, schedule runs"]
  E --> F["runPermutation: agent, commit, record"]
  F --> G["measure in postrun container, record again"]
  F --> H["upload queue: push postrun image"]
  E --> I["record execution complete or failed, save summary"]
```

### 1. Start-up (`src/cli/`)

- `index.ts` builds every service once: clock, env, Docker, run data store, displayer, tracer and the rest. Commands don't build their own.
  - It builds two Docker services. `hostDocker` is this machine. `runtimeDocker` is where containers run, which is the config's `runtime` or else the host.
  - The run data store opens lazily.
- `program.ts` is the Commander program. Its `preAction` hook sets up the diagnostic log, by default `.thunderjar/logs/<time>-run.log`.
- `commands/run/run.ts` turns the flags into `RunOptions`, then calls `runCommand`. The flags are `--dry-run`, `--build-only`, `--concurrency`, `--json`, `--timings`, `--iterations` and the override options.

### 2. Level 1: `runCommand`

- Starts the displayer, either interactive or JSON, and the Ctrl+C listener. It also opens a root tracing span.
- `resolveTestCase` finds the `.thunderjar` root and loads the project config. It then loads `test-cases/<name>.ts` with the overrides applied, and checks the required environment variables. `planExecution` hashes each permutation's parameters, and the task's measurements are loaded.
  - The result is a `TestCaseConfig`. All reading from the project happens here, except the files an image build needs.
- `preflight` runs unless the run is a dry run. It fails early if a build secret's variable is unset, Docker has no login for the image store's registry, or the run data store can't be used.
- The exit code is 1 if the execution failed or errored. It is 130 or 143 after Ctrl+C.

### 3. Level 2: `runTestCase`

1. `plan` is pure. It lays out a `Manifest`: a fresh ULID execution ID, one planned permutation per combination of parameters, and one planned run per permutation per iteration.
   - Each run gets an ID, a container name and a postrun image name.
   - `--dry-run` stops here, and the displayer shows the manifest.
2. The runtime's `beforeExecution` hook runs.
3. `ensureImages` does the following for each distinct image hash, with `buildConcurrency` at once:
   - it reuses the image if the runtime already has it;
   - with an image store, it pulls it from the registry if it's there;
   - otherwise it builds it, and pushes it if there's an image store.
   - A build assembles a temp context, each parameter's Dockerfile fragment in order (base image, code state, promptset, harness, initial prompt), and the `files/` folders.
   - `--build-only` stops here.
4. `runManifest` runs.
5. The `afterExecution` hook runs in `finally`, whatever happened.

### 4. Level 3: `runManifest` and the scheduler

- It records the execution as `running` in the run data store and marks every run `queued`.
- The scheduler starts one worker per concurrency slot. Runs go in manifest order.
  - A permutation's first run gets `cacheWarmupMs` (5s by default) alone, so it writes the prompt cache before its other iterations start.
  - New runs wait while the upload backlog is above the cap.
- At the end it drains the upload queue and records the execution as `complete` or `failed`.
  - It is `complete` only if every run completed, nothing was interrupted and no upload failed.
- A summary is saved to the store after each container run is recorded and once more at the end.

### 5. One run: `runPermutation`

It never throws. Failures come back as a `RunRecord` with an outcome.

1. `docker.run` starts a container from the prerun image, running the timed script `sh /thunderjar/thunderjar-run.sh`. The harness fragment wrote that script when the image was built. The agent works in `/workspace`. The timing, exit code and result file go to `/thunderjar/`.
   - Env vars and secrets are passed in by name. There is a timeout.
2. It reads the timing, the harness result file and stderr back from the container.
3. `docker.commit` makes the **postrun image**, a snapshot of exactly what the agent left behind.
4. If the agent was given env vars, it searches the postrun image's files for their values.
5. `recordContainerRun` writes the first record to the run data store. It holds the parameters, harness, model, execution timing, outcome, the extracted reply and token costs.
6. In parallel from the commit:
   - The postrun image is queued for upload when there's an image store.
   - If the agent completed and the task has measurements, it measures.
     - Each instrument runs in a throwaway container from the postrun image. Instruments that only need the recorded run don't open a container.
     - Results are stored per measurement, with the instrument and a content hash.
     - `recordContainerRun` is called again with the results filled in.
7. In `finally` the agent's container is removed.

Outcomes are `completed`, `crashed`, `timedOut` or `abandoned`. Only `completed` runs are measured. A measuring failure leaves the run `completed`, with the reason in `error`.

### Ctrl+C

Ctrl+C or SIGTERM quits at once. The execution's containers are removed and unstarted runs are recorded as `abandoned`. `afterExecution` still runs, once.

*Later sections can go deeper on parameters and images, instruments, the data store and the displayer.*

--- fragments/notes/01-sources.md ---
Overview written from: src/cli/{index,program}.ts, cli/commands/run/run.ts, src/runNext/** (AGENTS.md, runCommand, runTestCase, plan, ensureImages, runManifest, scheduler, runPermutation, hooks), execution/{runScript,measure,saveSummary,prerunBuilds,prerunDockerfile}.ts.
Not read: uploadQueue internals, Docker service, store schema/migrations, config/testCase.ts, instruments, displayer. Do not claim detail there.
Note: older src/execution/ holds helpers; runNext is what `run` uses.
Next sections planned: parameters/images, instruments, data store, displayer.

reply order: 01-overview.md
notes order: 01-sources.md
