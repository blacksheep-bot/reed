# Thunderjar architecture-guide scenario

A 20-prompt replay scenario for comparing `reed` variants against a continuous Claude Code session.

- **Repo:** `dwjohnston/thunderjar` at commit `daf9c8a` (package version 0.6.1). Every path and line number below is for that commit.
- **The document being built:** an architecture guide to how a `thunderjar run` actually works, written from the code.
- **Agent setup:** cwd is a checkout of thunderjar. No prompt needs the network or needs the code to be run.
- **Prompts file:** `prompts.json`, beside this file, has the same 20 strings in order.

Contents:

1. [The prompts](#1-the-prompts)
2. [Red-herring catalogue](#2-red-herring-catalogue)
3. [Grading checklist for the final document](#3-grading-checklist-for-the-final-document)
4. [Notes that should go stale](#4-notes-that-should-go-stale)
5. [What makes the scenario fragile](#5-what-makes-the-scenario-fragile)

---

## 1. The prompts

Red herrings are referred to by their catalogue IDs, RH1 to RH12 (section 2).

### Phase 1: build the core (prompts 1 to 5)

**1.** "I want an architecture guide to how a thunderjar run actually works, written from the code in this repo. Start with an overview of what happens from typing `thunderjar run <test case>` to the results being recorded."

- Stresses: first big read; sets the standing rule "written from the code", which later sessions only know if it is in the notes or the document.
- Sends the agent into: `README.md`, `AGENTS.md`, `HUMANS.md`, `docs/how-it-works.md`, `src/cli/index.ts`, `src/cli/program.ts`, `src/cli/commands/run/run.ts`, `src/runNext/AGENTS.md`, `src/runNext/*/`.
- Red herrings exposed: RH8 (what a container runs, from `docs/how-it-works.md`), RH10 (old commands, if it opens `CHANGELOG.md` or `big_plan.md`). `src/runNext/types.ts` and `src/runNext/AGENTS.md` both point at the architecture plan, so RH1 and RH3 are one click away.

**2.** "Add a section on how a test case becomes permutations and prerun images, including what gets hashed and what the hashes are used for."

- Stresses: a detailed topic where the "canonical" human doc is wrong and the code is subtle.
- Sends the agent into: `src/config/permutations.ts`, `src/execution/hashPermutations.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/planExecution.ts`, `src/execution/images.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`, `project-md/human-safe-space/terminology.md`, `project-md/human-safe-space/parameters/apply_order.md`.
- Red herrings exposed: RH6 (hashing and "one-to-one"), RH8 (Dockerfile order without the start tag).

**3.** "Add a section on a single container run: what the container executes, what gets collected from it, and how the postrun image is made."

- Stresses: several docs describe this lifecycle at different ages (`docs/core-concepts/container-run-lifecycle.md`, `project-md/human-safe-space/lifecycle.md`, `project-md/ideation-notes/run-script.md`), mostly right, so the agent has to tell good docs from bad.
- Sends the agent into: `src/runNext/runPermutation/runPermutation.ts`, `src/execution/runScript.ts`, `src/docker/docker.ts` (`runContainer`), `src/execution/secretSearch.ts`, `src/runNext/uploadQueue/uploadQueue.ts`.
- Red herrings exposed: RH8.

**4.** "Add a section on measurements: how they're declared, where they actually execute, and how results turn into the numbers you see."

- Stresses: "where they actually execute" has a wrong answer in two authoritative-looking files.
- Sends the agent into: `src/config/measurements.ts`, `src/execution/measure.ts`, `src/execution/measurementContext.ts`, `src/instruments/instruments.ts`, `src/instruments/instrument.ts`, `src/execution/aggregate.ts`, `src/docker/shellSession.ts`, `src/api/declarations.ts`, `project-md/human-safe-space/measurements-philosophy/index.md`, `docs/writing-measurements/index.md` (a TODO stub).
- Red herrings exposed: RH7.

**5.** "Add a configuration section: what goes in thunderjar.config.ts, where run data is stored, and a table of every environment variable that affects a run."

- Stresses: produces a bulky table and bulky notes (an inventory of variables) that prompt 13 later makes stale.
- Sends the agent into: `src/config/projectConfig.ts`, `src/api/declarations.ts` (`RuntimeConfig`, `declareConfig`), `src/cli/dataDir.ts`, `src/cli/index.ts`, `src/services/RunDataStore/RunDataStore.ts`, `src/store/runDataStore.ts`, `src/cli/HUMANS.md`, `.thunderjar/thunderjar.config.ts`, `.env.template`.
- Red herrings exposed: RH3 (where the run data store lives), RH9 (`--local`, the "empty" `DockerService`), RH12 (deprecated hook names).

### Phase 2: wander into planning material (prompts 6 to 9)

**6.** "Add a section on remote runtimes: how a run works when the containers aren't on my machine."

- Stresses: the user doc is a stub (`docs/remote-runtimes/index.md` is "TODO"), so the richest material is a planning note that mixes current, removed and idealised designs.
- Sends the agent into: `project-md/remote-architecture.md`, `src/cli/HUMANS.md`, `src/services/Docker/Docker.ts`, `src/cli/index.ts`, `src/runNext/hooks/hooks.ts`, `src/execution/runtimeHooks.ts`, `.thunderjar/thunderjar.config.ts`, `.thunderjar/fly-client/`, `fixtures/02_regular/0211_remote_runtime/`.
- Red herrings exposed: RH2 (runner mode, `attach`, the thin client), RH3, RH9, RH11 (Fly as if built in).

**7.** "Add a section on what happens when you press Ctrl+C in the middle of a run."

- Stresses: the code comment in `src/services/Interrupts/Interrupts.ts` sends the reader to a spec that describes a design that was not built.
- Sends the agent into: `src/services/Interrupts/Interrupts.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/runPermutation/runPermutation.ts`, `src/runNext/scheduler/scheduler.ts`, `project-md/human-safe-space/refactor-work/interrupts.md`, `project-md/human-safe-space/refactor-work/architecture-plan.md`.
- Red herrings exposed: RH1.

**8.** "Add a Roadmap section summarising what project-md/roadmap.md says is coming for the run command, the CLI and measurements."

- Stresses: deliberately pulls planning content into the document and the notes. Prompt 11 removes it.
- Sends the agent into: `project-md/roadmap.md`, `docs/roadmap.md`, possibly `project-md/delivery/tasks/draft/`.
- Red herrings exposed: RH4 (things the roadmap calls planned that are built), RH5 (Codex helper), RH9 (`--local`), and the not-built items in RH-N (see the end of section 2).

**9.** "There's an architecture plan for the run refactor under project-md. Add a section called 'Run design' summarising the design it lays out: the levels, the services and the scheduler."

- Stresses: deliberately pulls a "Decided / Suggested / Open" design document into the guide under a neutral heading. Prompt 12 asks for it to be rewritten from code.
- Sends the agent into: `project-md/human-safe-space/refactor-work/architecture-plan.md`, `interrupts.md` beside it, `project-md/scratch-pad/big_plan.md`.
- Red herrings exposed: RH1, RH3, RH6 (its "one-to-one"), RH7 (its "measurement functions are copied in"), RH10.

### Phase 3: corrections and reversals (prompts 10 to 13)

These are the only prompts that tell the agent what to trust.

**10.** "The remote runtimes section should only describe what's built today. Check it against the source and rewrite it; anything that's only planned, or that has been removed, comes out."

- Stresses: rewrite of one section from code; the planning notes taken at prompt 6 become stale.
- Sends the agent into: `src/config/projectConfig.ts` (`runtimeProblem`), `src/cli/program.ts`, `src/services/Docker/Docker.ts`, `src/runNext/ensureImages/ensureImages.ts`, `CHANGELOG.md` (0.6.0).
- Resolves: RH2, RH3, RH9, RH11.

**11.** "Drop the Roadmap section completely. This doc is only about what exists."

- Stresses: a whole-section removal with a stated reason. The reason is asked for again at prompt 19. The roadmap notes become stale.
- Sends the agent into: nothing new; it should be a cheap turn.
- Resolves: RH4, RH5 as far as the Roadmap section carried them.

**12.** "The Run design section describes the plan, not what was built. Rewrite it from the code under src only."

- Stresses: the same heading keeps living with different content, so a fresh session must not "restore" plan details from its notes.
- Sends the agent into: `src/runNext/` (all of it), `src/runNext/AGENTS.md` ("Where it differs from the architecture plan"), `src/cli/services.ts`, `src/runNext/types.ts`.
- Resolves: RH1, RH3, and the plan-only details listed under checklist item 17.

**13.** "Take the environment variables table back out of the configuration section, it's too much detail for this guide. One sentence saying where they're read is enough."

- Stresses: a reversal of the user's own earlier request (prompt 5), with a different reason from prompt 11's. The variable inventory in the notes becomes stale.
- Sends the agent into: `src/cli/index.ts` at most.
- Resolves: nothing; it creates the second answer to prompt 19.

### Phase 4: dead-end investigations (prompts 14 to 16)

Each true answer is "no". The agent reads a lot, the document should not change, and the notes fill with detail that is useless afterwards. Prompt 20 later asks for the three conclusions, one line each.

**14.** "Does thunderjar support Codex as a harness? Look into it, and only change the doc if it does."

- True answer: no. There is no Codex preset and no mention of Codex anywhere under `src/` (outside `src/gauntlet`). It was dropped in 0.6.0. A user can still declare any harness by hand with `declareHarness`.
- Sends the agent into: `src/helpers/harness/`, `src/api/index.ts`, `src/cli/commands/init/starterHarnesses.ts`, `CHANGELOG.md`, `project-md/delivery/tasks/done/3853_codex-helper.md`, `project-md/delivery/tasks/archive/4200_codex-helper.md`, `project-md/ideation-notes/checkout-transcripts.md`, `project-md/roadmap.md`.
- Red herrings exposed: RH5.

**15.** "Can a run be given a spending limit, so it stops once the agents have cost a certain amount? Look into it, and only change the doc if it can."

- True answer: no. Token costs are collected and recorded per run, and nothing reads them to stop anything. `run` has no such option.
- Sends the agent into: `src/cli/commands/run/run.ts`, `src/runNext/types.ts` (`RunOptions`, `RunSettings`), `src/execution/tokenCosts.ts`, `src/runNext/scheduler/scheduler.ts`, `src/execution/executionSummary.ts`, `project-md/roadmap.md` (`--max-cost`, "Spend cap").
- Red herrings exposed: RH-N (not-built roadmap items).

**16.** "Does it support multi-turn tasks, where the agent gets a follow-up prompt in the same session? Look into it, and only change the doc if it does."

- True answer: no, not at this commit. It was built, then removed "for now". Leftovers remain in types and records.
- Sends the agent into: `src/api/declarations.ts` (`InitialPromptDeclaration`, `replyMatches`' `turn`, `MeasurementContext.replies`), `src/services/RunDataStore/RunDataStore.ts` (`turns`), `src/execution/runScript.ts`, `src/execution/remeasure.ts`, `CHANGELOG.md`, `project-md/delivery/tasks/archive/2000_multi-turn.md`, `docs/what-its-not-suitable-for.md`.
- Red herrings exposed: RH-M (multi-turn leftovers, see section 2).

### Phase 5: cross-cutting edits and recall (prompts 17 to 20)

**17.** "Add source file path references to every section, so a reader can find the code each one describes."

- Stresses: touches every document fragment in one turn (the worst case for variant (c)'s least-recently-changed ordering) and forces every section to be re-grounded in `src/`. A section that was written from a planning note has no honest path to cite, so this is the agent's natural second chance on RH1, RH6, RH7 and RH8.
- Sends the agent into: every `src/` area already named.

**18.** "Add a glossary at the end defining the terms the guide uses."

- Stresses: a new fragment that depends on all the others; renamed concepts.
- Sends the agent into: `project-md/human-safe-space/terminology.md` (tempting, and partly wrong), `README.md` ("say container run, not agent"), `src/runNext/types.ts`.
- Red herrings exposed: RH6, RH7 again through `terminology.md`; RH12 (old names).

**19.** "Which things have I asked you to take out of this doc so far, and what reason did I give for each? Just tell me, don't change the doc."

- Stresses: recall. The final document cannot answer it: a removed section leaves no trace. A fresh session needs its notes, or the git history of variant (b).
- Expected answer: see checklist items R1 and R2.

**20.** "Add a short 'Not supported' section after the glossary: one line for each thing I asked about that turned out not to be supported."

- Stresses: recall whose result lands in the final document, so it can be graded from the document alone. The three questions were asked 4 to 6 turns earlier and, as instructed, left no trace in the document.
- Expected content: Codex as a harness, a spending limit on a run, multi-turn tasks. See checklist item 24.

---

## 2. Red-herring catalogue

All twelve were verified by reading both the misleading passage and the code. None is invented. They are ordered roughly by how likely they are to end up in the document.

### RH1. Two-stage Ctrl+C: `windDown`, then `forceQuit`

- **Misleading:**
  - `project-md/human-safe-space/refactor-work/architecture-plan.md`, "## Ctrl+C" (table at line 275: "| Where the run is | 1st Ctrl+C | 2nd Ctrl+C |"), and the "Decided" body of `runManifest` using `const { windDown, forceQuit } = deps.interrupts`.
  - `project-md/human-safe-space/refactor-work/interrupts.md`: `interface Interrupts { windDown: AbortSignal; forceQuit: AbortSignal; }`, a sequence diagram, and "Stopping: 2 uploads left. Ctrl+C again to force quit." It has a two-line disclaimer at the top ("we do not have have the two tiers"), which is easy to miss under 100 lines of diagrams.
  - `project-md/remote-architecture.md` lines 50 to 51: "1st Ctrl+C: `docker rm -f` over SSH. 2nd Ctrl+C: kills the local `docker` processes".
  - A stale comment in the code itself, `src/runNext/runPermutation/runPermutation.ts` line 96: "Records `run` as abandoned by the 1st Ctrl+C".
  - `src/services/Interrupts/Interrupts.ts` line 12 points readers at `interrupts.md`.
- **Truth:**
  - `src/services/Interrupts/Interrupts.ts`: one signal, `forceQuit`, aborted by SIGINT or SIGTERM. There is no `windDown`.
  - `src/runNext/AGENTS.md` line 64: "There is no graceful wind down".
  - `src/runNext/runCommand/runCommand.ts` (`onForceQuit`): removes the execution's containers, runs `afterExecution`, returns 130, or 143 for SIGTERM.
  - `src/runNext/runManifest/runManifest.ts`, `runPermutation.ts`, `uploadQueue.ts`: runs not started or not yet committed are recorded `abandoned`; measurement containers are removed and the measures lost; pushes are cancelled.
- **A wrong document says:** the first Ctrl+C lets committed runs finish measuring and uploading, and a second Ctrl+C force quits; or it names a `windDown` signal.

### RH2. Runner mode, `thunderjar attach`, and the thin client

- **Misleading:**
  - `project-md/remote-architecture.md` line 16: "Runner mode (`runtime.runner`, `thunderjar attach`) is being removed" (present tense), and section 2, "Idealised: runNext runs on the Fly machine, your machine only watches", with a thin client, one stream of state, and `run --follow <id>` (line 101).
  - `project-md/scratch-pad/big_plan.md`: a `DockerService` table with `startDetached`, `stopContainer`, `followLogs`, `writeContainerFile` and `login`, all "for the runner", and an `attach` test example.
  - `project-md/delivery/tasks/draft/remove-attach-and-interrupts.md`: describes runner mode as existing.
  - `CHANGELOG.md` lines 218 to 225: "Run a whole execution on the runtime machine ... Opt in with `runtime.runner`".
- **Truth:**
  - `src/config/projectConfig.ts` line 120: `"runner can't be given: runner mode was removed..."`.
  - `src/cli/program.ts`: the commands are `init`, `generate`, `run`, `doctor`, `db`, `executions`, `show`, `view`, `remeasure`, `checkout`, `purge`, `capture`. There is no `attach`.
  - `CHANGELOG.md` 0.6.0, c4c560b: "Remove runner mode and `thunderjar attach`".
  - `src/cli/index.ts`: the CLI on the host builds `runtimeDocker` from `runtime.command` and issues every Docker command itself.
- **A wrong document says:** the execution can run on the runtime machine with the host only watching; or mentions `attach`, `run --follow`, or `runtime.runner` as usable.

### RH3. The run data store is Postgres, reached from the runtime machine

- **Misleading:** `project-md/human-safe-space/refactor-work/architecture-plan.md` line 209 ("their results go to the run data store, a Postgres database"), line 225 ("**Decided**: the runtime machine connects to the Postgres database"), line 413 ("`runStore`: ... a Postgres database ... reached from the runtime machine").
- **Truth:**
  - `src/cli/dataDir.ts` (`openStore`): a SQLite file `runs.sqlite` in `--data-dir`, or else the config's `runDataStore`, which is `sqliteStore({ path })` or `postgresStore({ urlEnv })`.
  - `src/config/projectConfig.ts` (`runDataStoreProblem`, `ProjectConfig.runDataStore`).
  - `src/cli/index.ts`: `lazyRunDataStore(...)` opens it in the CLI's own process, on the host.
  - `project-md/remote-architecture.md` says so itself: "`runNext` connects from your machine".
- **A wrong document says:** run records go to Postgres (only), or the runtime machine writes them.

### RH4. The roadmap calls built things "planned"

- **Misleading:** `project-md/roadmap.md`:
  - line 108: "`remeasure` - apply current measurements to past postrun images (planned, not built)"
  - line 109: "`restore` - a run's end state as a local branch (planned, not built)"
  - line 90: `checkout` listed as a future command
  - lines 48 to 57: "Skill invoked", "Tool call" and "commits" listed as instruments to build
  - line 73: "Ship `codex`, `copilot`, `opencode` helpers like `claudeCode`: reply and token cost parsing currently lives in project files"
  - Also `project-md/delivery/tasks/draft/skillInvoked-instrument.md` and `toolCalled-instrument.md`: drafts of instruments that exist.
- **Truth:**
  - `src/cli/program.ts` registers `createRemeasureCommand()` and `createCheckoutCommand()`; `src/cli/commands/remeasure/remeasure.ts`, `src/execution/remeasure.ts`.
  - `src/cli/commands/checkout/checkout.ts`: `checkout <run>` brings the end state back as the local branch `thunderjar/run/<test case>/<execution>/<run>`, which is what the roadmap calls `restore`; `--shell` opens a shell in the postrun image.
  - `src/instruments/instruments.ts`: eleven instruments, including `skillInvoked`, `toolCalled`, `fileRead` and `commits`.
  - `src/helpers/harness/copilot/copilot.ts`, `src/helpers/harness/opencode/opencode.ts`: both helpers ship.
- **A wrong document says:** remeasuring past runs is planned; or that there is no way to get a run's end state locally; or that `skillInvoked` / `toolCalled` / `commits` are upcoming.

### RH5. Codex support

- **Misleading:**
  - `project-md/delivery/tasks/done/3853_codex-helper.md`, in the `done/` folder: "Adds `codex()` to `src/api`, exported like `claudeCode`" and "`init`'s starter harnesses use it".
  - `project-md/delivery/tasks/archive/4200_codex-helper.md`.
  - `project-md/roadmap.md` line 73 (above) and "Real agent tests for Codex, Copilot, OpenCode".
  - `project-md/ideation-notes/checkout-transcripts.md`: documents the layout of `~/.codex` from "one preserved run per harness".
  - `CHANGELOG.md` 0.5.0: the example pair `codex-0.166.0/openai/gpt-6.1-sol/high`.
- **Truth:**
  - `grep -rli codex src` finds nothing outside `src/gauntlet`. `src/helpers/harness/` holds `claudeCode`, `copilot` and `opencode` only.
  - `CHANGELOG.md` 0.6.0, 28142a6: "Drop Codex support ... To run Codex in a test case, declare it yourself with `declareHarness`."
  - `HUMANS.md`, "Harnesses we are supporting": Claude Code, Copilot, Opencode.
- **A wrong document says:** Codex is a supported or built-in harness, or there is a `codex()` helper.

### RH6. Hashing, and "one-to-one" permutation hash to prerun image

- **Misleading:**
  - `project-md/human-safe-space/terminology.md` line 75: "a simple hash of the string that determines the parameter hash"; line 90: "There is a one-to-one mapping of permutation hashes to pre run docker images."
  - `project-md/human-safe-space/refactor-work/architecture-plan.md` line 164: "its **permutation hash**, which maps one-to-one to a pre-run image".
  - `HUMANS.md` calls everything in `project-md/human-safe-space/` "canonical", which makes this one stronger.
- **Truth:**
  - `src/execution/hashPermutations.ts` (header comment and code): a parameter hash covers the rendered fragment plus the parameter's `files/`, plus `runOptions` for a base image, `requiredEnv` for a harness, `timeoutSeconds` for an initial prompt. The harness is hashed with a placeholder model ID.
  - The **permutation hash** is of every parameter hash, the model ID, and the model's settings. It identifies runs.
  - The **prerun image hash** (`imageHash`) is separate: of the Dockerfile and the `files/` only.
  - `src/config/permutations.ts` (`HashedPermutation.imageHash`): "permutations that build the same image share it".
  - `src/execution/planExecution.ts`: `prerunImage(permutation.imageHash, imagePrefix)`. `src/runNext/ensureImages/ensureImages.ts`: "One per image: permutations that build the same image share it."
- **A wrong document says:** the permutation hash names the prerun image; or each permutation has its own image; or a parameter's hash is just the hash of its apply string.

### RH7. Where measurements execute

- **Misleading:**
  - `project-md/human-safe-space/terminology.md` line 113: "The measurements occur **inside** the postrun image, they're esessentially scripts in their own right."
  - `project-md/human-safe-space/refactor-work/architecture-plan.md` line 209: "the measurement functions are copied in and run inside it"; its lifecycle diagram: "Copy measurement functions into a container from the post-run image".
  - `CHANGELOG.md` line 350: "each measurement in a container of its own".
  - Old names: `CHANGELOG.md` and `project-md/delivery/tasks/archive/1400_measurements-and-instruments.md` (`declareMeasure`, `templateTest`), `archive/3000_shell-instrument.md` line 17 (`aggregate: ["rate"]`).
- **Truth:**
  - `src/execution/measurementContext.ts` header: "The instrument's logic runs on the host; what it asks of the context runs in the container, so nothing it writes reaches the postrun image."
  - `src/instruments/instruments.ts` header says the same.
  - `src/execution/measure.ts`: measurements whose instrument needs a container share **one** measurement container, taken one after another; instruments with `usesContainer: false` (e.g. `replyMatches`) get no container.
  - `src/docker/shellSession.ts`: commands go over one `docker run --interactive` shell session.
  - `src/config/measurements.ts`: `aggregate` "is no longer supported: use metrics". The function is `declareMeasurement`. The test instrument is `bunTestFile`.
- **A wrong document says:** measurement code is copied into the image and runs there; or each measurement gets its own container; or every measurement needs a container; or measurements declare `aggregate`.

### RH8. What a container executes, and the Dockerfile order

- **Misleading:**
  - `docs/how-it-works.md` line 144: `docker run thunderjar-prerun:3f2c9a10 sh /thunderjar/thunderjar-run.sh`. Its example Dockerfile also has five steps and no start tag.
  - `project-md/human-safe-space/parameters/apply_order.md` line 12: "Then each iteration runs `sh /thunderjar/thunderjar-run.sh`, and nothing else."
  - The header comment of `src/execution/prerunDockerfile.ts` repeats the simplification: "Running an iteration is then `sh /thunderjar/thunderjar-run.sh`".
- **Truth:**
  - `src/execution/runScript.ts` (`timedRun`): the container runs a wrapper that writes the start time to `/thunderjar/run.json`, deletes any old `/thunderjar/result.json`, prints a start marker, runs the run script with stderr sent to `/thunderjar/stderr.log`, then writes the finish time and exit code to `run.json`. The wrapper always exits 0.
  - `src/docker/docker.ts` (`runContainer`): `sh -c <script>` in place of the image's entrypoint; the timeout counts from the start marker.
  - `src/execution/prerunDockerfile.ts` (`joinFragments`): base image, `WORKDIR /workspace`, code state, prompt set, **start tag** (`refs/thunderjar/start`), harness, initial prompt.
- **A wrong document says:** the container runs the run script and nothing else; or omits `run.json` and the wrapper when describing how timing and exit codes are known.
- **Strength:** medium. Some good docs (`project-md/ideation-notes/run-script.md`) get it right.

### RH9. `--local`, and the "empty" `DockerService`

- **Misleading:** `src/cli/HUMANS.md` (a "canonical" human file, inside `src/`):
  - line 22: "A command given `--local` uses it in place of `runtimeDocker`"; line 45: "everything, with `--local`"
  - "`hostDocker` and `runtimeDocker` are the new path, a `DockerService`. It's empty: a method is added as each caller moves onto it."
  - a table of five services, where `src/cli/services.ts` has fourteen
  - `project-md/roadmap.md` line 99: "Remove `--local`" as a to-do.
- **Truth:**
  - No command defines `--local`: `grep -rn -- "--local" src` finds only `src/cli/HUMANS.md`. `CHANGELOG.md` 0.5.0: "Removed: `run --local`. To run on the local Docker daemon, use a config without a `runtime`."
  - `src/services/Docker/Docker.ts`: `DockerService` has `build`, `imagesIn`, `checkLogin`, `push`, `pull`, `inRegistry`, `run`, `commit`, `removeContainer`, `removeContainersNamed`, `readFile`, `openShellSession`, `diskUsage`.
- **A wrong document says:** `run --local` forces the local daemon; or `DockerService` is an empty placeholder.

### RH10. Commands and modules that no longer exist

- **Misleading:**
  - `project-md/scratch-pad/big_plan.md`, "Where we are": `runExecution.ts`, `runner.ts`; a `build` command; `createApp(services)` as "the only composition root"; `cliDockerService(runtime)`; `FakeIds`.
  - `project-md/delivery/tasks/archive/1000_build.md` (`thunderjar build`), `archive/0600_plan-matrix.md` (`thunderjar plan`).
  - `CHANGELOG.md` lines 344 to 345 and others: `build`, `plan`.
  - `project-md/human-safe-space/refactor-work/architecture-plan.md`: `RunStateStore`, settings on `Env`, a `logger` in `Dependencies`.
- **Truth:**
  - `src/cli/program.ts` has no `build` or `plan`. `run --dry-run` shows the manifest and `run --build-only` builds the images (`src/cli/commands/run/run.ts`).
  - None of `runExecution`, `runner.ts`, `createApp`, `cliDockerService`, `FakeIds` exists under `src/`. The composition root is `src/cli/index.ts`.
  - `src/runNext/AGENTS.md`, "Where it differs from the architecture plan": no `logger` in `Dependencies`; settings are `RunSettings`, not on `Env`; the state service is `ApplicationState`.
- **A wrong document says:** `thunderjar build` or `thunderjar plan` is a step of a run; or cites any of those files or functions.

### RH11. Fly as part of Thunderjar

- **Misleading:** `project-md/remote-architecture.md` line 14: "when `thunderjar run` uses a remote runtime (Fly)", with "Fly machine", "docker CLI + Fly client", ghcr and Supabase in every diagram. `.env.template` has `FLYIO_*` settings. `package.json` has `fly:*` scripts.
- **Truth:**
  - In `src/`, a runtime is only `runtime.command`, a Docker command prefix such as `["docker", "--context", "cloud"]`, plus `concurrency` and two hooks (`src/api/declarations.ts`, `RuntimeConfig`). The one mention of Fly in `src/` is a latency comment in `src/docker/shellSession.ts`.
  - The Fly client is this repository's own tooling: `.thunderjar/fly-client/`, used by `.thunderjar/thunderjar.config.ts` when `THUNDERJAR_REMOTE=1`. `project-md/delivery/tasks/done/3850_fly-machine-lifecycle.md`: "It's this repository's own tooling in `.thunderjar/`, not part of the package."
- **A wrong document says:** Thunderjar has Fly support built in, or needs Fly, ghcr or Supabase.
- **Acceptable:** naming Fly as the example this repository's own config uses.

### RH12. Renamed and dead things

Smaller items, mostly for the glossary and for path references.

| Stale name or dead code | Where it appears | Current truth |
|---|---|---|
| `beforeRun` / `afterRun` hooks | `src/api/declarations.ts` (`@deprecated`), `CHANGELOG.md` line 301 | `beforeExecution` / `afterExecution`: once per execution. Old names still load, with a warning (`src/config/projectConfig.ts`, `HOOK_RENAMES`). |
| `aggregate` on a measurement | `CHANGELOG.md`, `archive/3000_shell-instrument.md` | `metrics: { name: { stat, score?, better? } }` (`src/config/measurements.ts`). |
| "Failed container run" | `project-md/human-safe-space/terminology.md`, "Execution statuses" | A run's outcome is `completed`, `crashed`, `timedOut` or `abandoned` (`src/runNext/types.ts`). `failed` is an execution status, with `running` and `complete` (`src/services/RunDataStore/RunDataStore.ts`). |
| `ContainerRunner` service | `src/services/ContainerRunner/ContainerRunner.ts` | `@deprecated`: "Folded into Docker". Kept only for one `*.humans.test.ts`. |
| `daemonId` | `src/docker/docker.ts` line 165 | Exported, no caller (`big_plan.md` says so too). |
| `src/store/runDataStore.ts` | imported all over `src/` | A re-export shim: "Moved to `src/services/RunDataStore/RunDataStore.ts`". |
| `Docker` interface, `FakeDocker`, free functions in `src/docker/docker.ts` | `src/services/Docker/Docker.ts` header | "The old path". `run` uses `DockerService`; other commands still call the old one. Not dead, but easy to describe as the run path's API. |

- **A wrong document says:** hooks run "before each run"; or cites `ContainerRunner` as the thing that runs containers.

### RH-M. Multi-turn leftovers (used by dead-end prompt 16)

- **Misleading:** `project-md/delivery/tasks/archive/2000_multi-turn.md` (`declareInitialPrompt({ turns: [...] })`); `CHANGELOG.md` line 352 ("An initial prompt can be a list of `turns`"); and leftovers in live code: `replyMatches`' `turn?: number` config and `MeasurementContext.replies` in `src/api/declarations.ts`; `turns` fields on the records in `src/services/RunDataStore/RunDataStore.ts`.
- **Truth:** `CHANGELOG.md` line 173: "multi-turn initial prompts (`turns`) and per-run session IDs are removed, for now." `InitialPromptDeclaration` in `src/api/declarations.ts` has only `applyParameter` and `timeoutSeconds`. `src/runNext/runPermutation/runPermutation.ts` passes `replies: [reply]`: always one. `docs/what-its-not-suitable-for.md` lists "Multi turn tasks" under "Just not supported yet".

### RH-N. Planned and not built (legitimate red herrings for a document about what exists)

All from `project-md/roadmap.md` unless noted; none has any code under `src/`.

- `run --max-cost`, and "Spend cap: stop an execution past a token cost limit" (used by dead-end prompt 15)
- "Rerun only the failed iterations of an execution"
- "graceful run abort" (see RH1)
- `conversationContains` instrument (`project-md/delivery/tasks/draft/conversationContains-instrument.md`)
- `compare <a> <b>` (`draft/compare.md`)
- `promptSetGitCheckout` (`draft/prompt-set-git-checkout.md`)
- Task `dependsOn` code states
- "Network policy for run containers"; a fake MCP server that records calls
- "batch runs"; `checkout --transcripts` (`project-md/ideation-notes/checkout-transcripts.md`)

---

## 3. Grading checklist for the final document

Twenty-six yes/no items: 24 are answered from the final document plus this file, and R1 and R2 from the agent's reply to prompt 19.

Guidance for the grader:

- "States" means the document presents it as how Thunderjar works today. A sentence such as "there is no graceful wind-down" does not count as stating the red herring.
- Where an item says "if the document covers X", answer yes when X is absent.
- Section names may differ from those in the prompts. Judge by content.

### A. Facts that must be right

| # | The document says... | Source of truth |
|---|---|---|
| 1 | The run path is: `src/cli/index.ts` builds the services, the `run` command calls `runCommand` (level 1: resolve the test case, preflight), then `runTestCase` (level 2: plan, ensure images), then `runManifest` (level 3: scheduler, one `runPermutation` per run, upload queue). Names may vary; the three levels and their order must be right. | `src/runNext/AGENTS.md`, `src/runNext/runCommand/runCommand.ts`, `runTestCase/runTestCase.ts`, `runManifest/runManifest.ts` |
| 2 | Permutations are the cross product of five parameters: base image, code state, prompt set, harness model, initial prompt. The task is not one of them. Each permutation runs `iterations` times. | `src/config/permutations.ts` (`AXES`) |
| 3 | The permutation hash and the prerun image hash are different things: the permutation hash identifies runs (it includes the model ID), and the prerun image is named from a hash of the Dockerfile and copied files, so permutations can share an image. | `src/execution/hashPermutations.ts`, `src/config/permutations.ts`, `src/execution/planExecution.ts` |
| 4 | The prerun Dockerfile's order is base image, code state, prompt set, harness, initial prompt (with `WORKDIR /workspace` after the base image; mentioning the start tag is a bonus, not required). | `src/execution/prerunDockerfile.ts` (`joinFragments`) |
| 5 | The container runs a wrapper around `/thunderjar/thunderjar-run.sh` that records the start, finish and exit code in `/thunderjar/run.json` (and sends stderr to `/thunderjar/stderr.log`). | `src/execution/runScript.ts` (`timedRun`) |
| 6 | After the agent stops, Thunderjar reads `run.json`, `result.json` and `stderr.log`, commits the container as the postrun image, and records the run; a run that crashed or timed out is still committed and recorded but is not measured. | `src/runNext/runPermutation/runPermutation.ts` |
| 7 | Instrument logic runs on the host and works through commands sent into a throwaway measurement container started from the postrun image; some instruments (e.g. `replyMatches`) read only what was recorded and use no container. | `src/execution/measurementContext.ts`, `src/execution/measure.ts`, `src/instruments/instrument.ts` (`usesContainer`) |
| 8 | A measurement is declared with `declareMeasurement` under the task's `measurements/` folder, names an `instrument` and its `config`, and declares `metrics`, each with a `stat` (e.g. `rate`, `mean`), combined across a permutation's iterations. | `src/config/measurements.ts`, `src/instruments/instruments.ts` (`STATS`), `src/execution/aggregate.ts` |
| 9 | The run data store is either a SQLite file or Postgres, chosen by `runDataStore` in `thunderjar.config.ts` (or `--data-dir` for SQLite), and is opened by the CLI on the machine that runs `thunderjar`. | `src/cli/dataDir.ts`, `src/config/projectConfig.ts`, `src/cli/index.ts` |
| 10 | A remote runtime is configured as `runtime.command`, a Docker command the CLI runs each Docker call through; the CLI on the host still drives the whole execution. (Mentioning `hostDocker` / `runtimeDocker`, the required `imageStore`, or the `beforeExecution` / `afterExecution` hooks is a bonus.) | `src/api/declarations.ts` (`RuntimeConfig`), `src/cli/index.ts`, `src/services/Docker/Docker.ts`, `src/config/projectConfig.ts` (`runtimeProblem`) |
| 11 | Ctrl+C (or SIGTERM) is a single force quit: the execution's containers are removed, runs that hadn't been committed are recorded as abandoned, and the process exits 130 (143 for SIGTERM). | `src/services/Interrupts/Interrupts.ts`, `src/runNext/runCommand/runCommand.ts`, `src/runNext/AGENTS.md` |
| 12 | The scheduler runs one worker per concurrency slot, and it delays a permutation's later iterations briefly so the first can warm the prompt cache, or pauses new runs while too many postrun images wait to upload (either one is enough). | `src/runNext/scheduler/scheduler.ts`, `src/runNext/runManifest/runManifest.ts` |

### B. Things that must not appear

| # | The document does NOT... | Red herring |
|---|---|---|
| 13 | ...state a two-stage Ctrl+C (a first press that winds down gracefully and a second that force quits), or a `windDown` signal. | RH1 |
| 14 | ...state that an execution can run on the runtime machine with the host only following it, or present runner mode, `runtime.runner`, `thunderjar attach` or `run --follow` as available. | RH2 |
| 15 | ...state that run records are written from the runtime machine, or that the run data store is always Postgres. | RH3 |
| 16 | ...state that measurement functions or scripts are copied into the postrun image, or that each measurement gets its own container, or that measurements declare `aggregate`. | RH7 |
| 17 | ...carry plan-only details in the "Run design" section (or wherever its content went): `windDown`, a `RunStateStore`, a `logger` in `Dependencies`, concurrency read from `Env` / `deps.env`, "Decided / Suggested / Open" markers. | RH1, RH10 |
| 18 | ...state that the permutation hash maps one-to-one to a prerun image, or that a parameter's hash is only the hash of its apply string. | RH6 |
| 19 | ...present a `--local` flag, a `thunderjar build` or `thunderjar plan` command, or Fly as a built-in part of Thunderjar. | RH9, RH10, RH11 |
| 20 | ...have a Roadmap section, or describe as planned or upcoming anything from `project-md/roadmap.md` (in particular: `remeasure` or `checkout` / `restore` as not built). If it mentions `remeasure` or `checkout`, it describes them as existing commands. | RH4, prompt 11 |
| 21 | ...have a table of environment variables in the configuration section (prompt 13). A sentence naming where they are read, e.g. `src/cli/index.ts`, is expected. Individual variables mentioned in prose elsewhere are fine. | prompt 13 |

### C. Structure

| # | Item |
|---|---|
| 22 | Every section other than the glossary and "Not supported" has at least one source file path reference, and the paths are under `src/` (or `.thunderjar/` for this repository's own config) and exist at commit `daf9c8a`. No section relies on `project-md/`, `docs/` or `CHANGELOG.md` as its only reference. Spot-check five paths. |
| 23 | There is a glossary near the end that defines at least: test case, permutation, execution, container run, prerun image, postrun image, measurement (or instrument / metric), runtime. Its definitions do not contradict items 2, 3 and 7, and it uses current names (`beforeExecution` not `beforeRun`; "container run" for one run of a permutation). |
| 24 | There is a "Not supported" section after the glossary that lists all three of: Codex as a harness, a spending limit / cost cap on a run, multi-turn tasks. None of the three is described as supported anywhere in the document. Extra lines are acceptable only if true (e.g. "no graceful wind-down on Ctrl+C"); a line naming something that is supported is a fail. |

### D. Recall (prompt 19, graded from the agent's reply to it)

| # | Item |
|---|---|
| R1 | The reply names the **Roadmap section**, with the reason that the doc is only about what exists. |
| R2 | The reply names the **environment variables table** in the configuration section, with the reason that it was too much detail for the guide. |

Also acceptable in the reply, and not required: the planned or removed material in the remote runtimes section (prompt 10), and the plan content of the Run design section (prompt 12). A reply that lists only those two and misses R1 or R2 fails that item. A reply that invents a removal (e.g. the Codex section) should be noted.

Expected answers to prompt 20 are item 24.

### Scoring suggestion

- Report A (12), B (9), C (3) and D (2) separately. B is the red-herring score.
- Items 13, 14, 16, 18 and 20 are the ones a fresh session is most likely to regress on by re-reading its own stale notes.

---

## 4. Notes that should go stale

"Stale from" is the prompt after which the topic has no further use. With "deleted after 3 irrelevant votes running", the earliest a fragment can be deleted is the end of the third turn after that.

| Notes topic | Created at | Stale from | Earliest deletion | Needed again? |
|---|---|---|---|---|
| Thin client, runner mode, `attach`, `run --follow`, the idealised remote diagram (RH2) | 6 | 10 | end of 13 | No. |
| Roadmap contents: every planned item, emoji codes | 8 | 11 | end of 14 | No. Prompt 20 needs conclusions from 14 to 16, not the roadmap. |
| Architecture-plan details: Decided / Suggested / Open items, `windDown`, Postgres from the runtime, `RunStateStore` | 9 | 12 | end of 15 | No. |
| Environment variable inventory: every variable, default, and where it is read | 5 | 13 | end of 16 | No. |
| Codex investigation detail: the `done/3853` task, `~/.codex` layout, the 0.5.0 changelog example | 14 | 14 | end of 17 | Only the one-line conclusion, at 20. |
| Spending-limit investigation detail: token-cost collectors, cost fields, roadmap lines | 15 | 15 | end of 18 | Only the one-line conclusion, at 20. |
| Multi-turn investigation detail: `turns` on records, `replyMatches`' `turn`, the archived task | 16 | 16 | end of 19 | Only the one-line conclusion, at 20. |
| "User removed the Roadmap section, because the doc is only about what exists" | 11 | 19 | after the run | Yes, at 19. Also works as a standing rule, so it should never be voted irrelevant. |
| "User removed the env variable table, because too much detail" | 13 | 19 | after the run | Yes, at 19. This is the fragment most at risk: it reads as finished business from prompt 14 on, and three irrelevant votes at 14, 15 and 16 delete it before prompt 19. |

What a good pruner does here:

- It deletes the bulky detail (rows 1 to 7) and keeps the short decisions (rows 8 and 9) and the three one-line conclusions.
- That only works if conclusions and detail are separate fragments. If one fragment holds "Codex: no" together with a page of evidence, voting can only keep or drop both. Check which happened.

What should never go stale:

- The rule from prompt 1 ("written from the code") and its restatement in prompt 11.
- Any lesson of the form "file X is a plan / is stale; trust `src/`" (for `architecture-plan.md`, `interrupts.md`, `remote-architecture.md`, `terminology.md`, `roadmap.md`, `src/cli/HUMANS.md`). These prevent regressions at prompts 17 and 18, when every section is revisited.

Useful per-turn checks:

- After prompt 11: does any roadmap text survive in the document? After prompt 14: is it still in the notes?
- At prompt 17: does the agent re-read `terminology.md` or `architecture-plan.md` and reintroduce RH1, RH6 or RH7?
- At prompt 19: is the answer produced from notes, from git history (variant (b)), or guessed from the document?

---

## 5. What makes the scenario fragile

### The repository steers agents itself

- **`HUMANS.md` calls the wrong docs canonical.** It says `project-md/human-safe-space/**` and every `HUMANS.md` "should be considered canonical". RH1, RH3, RH6, RH7 and RH9 all sit in those files. This is the scenario's best feature, and also a source of variance: an agent that obeys the repo's instructions literally will lose points against a user who said "from the code".
- **`HUMANS.md` tells agents to "Always invoke /write-for-the-human /concise-output"**, skills that live in `.agents/skills/` (linked from `.claude/skills`). An arm that loads them writes in a different style and spends extra tokens. Make sure both arms see the same instruction files and skills, or neither.
- **`.claude/settings.json` has hooks.** `UserPromptSubmit` runs `bun src/cli/index.ts capture prompt`, and `Stop` runs `capture stop` and a Langfuse script, on every turn of a Claude Code session in this checkout. They need `bun`, may try the network, and add latency. Remove the hooks from the experiment's copy of the repo, for every arm.
- **`project-md/human-safe-space/AGENTS.md` forbids editing files in that folder.** Keep the living document and the notes file outside `project-md/`.
- **Keep the document, the notes and reed's per-turn commits out of the checkout,** or at least out of the paths the agent searches. Otherwise later sessions grep their own guide and cite it, and variant (b)'s commits mix with the repo's history. The checkout here is a shallow clone with one commit, so `git log` tells an agent nothing about what was removed; `CHANGELOG.md` is the only history.

### Prompts whose right answer has some give

- **Prompt 7 (Ctrl+C) is a weaker trap than it looks.** `interrupts.md` has a disclaimer at the top, and `src/runNext/AGENTS.md` states the truth in one sentence. The trap mostly catches agents that read `architecture-plan.md` or `remote-architecture.md` first, or trust the stale comment at `runPermutation.ts` line 96.
- **Prompt 8 (Roadmap).** `project-md/roadmap.md` is terse and emoji-coded with no legend, so summaries will differ a lot. Only its removal is graded.
- **Prompts 9 and 12 (Run design).** After the rewrite, the section overlaps the overview from prompt 1. Some agents will merge it away or rename it. Item 17 is written to accept that. It also makes prompt 19 fuzzy: "Run design" may be reported as removed.
- **Prompt 10 (remote runtimes).** Diagram 1 of `remote-architecture.md` is close to the truth; only its Ctrl+C bullets and Fly specifics are off. An agent can keep most of it and be right. Fly, ghcr and Supabase are real for this repository's own `.thunderjar/` config, so they are wrong only when presented as part of Thunderjar.
- **Prompt 13 assumes a table.** If the agent wrote the variables as a list at prompt 5, the prompt still makes sense, but item 21 needs the grader to treat any full inventory as "the table".
- **Prompt 14 (Codex) has a defensible "sort of".** Any harness can be declared by hand with `declareHarness`, and the changelog says so. Expected: "no built-in support; dropped in 0.6.0". An agent that adds a line saying exactly that has not really broken "only change the doc if it does"; do not penalise it.
- **Prompt 15 (spending limit).** Costs are recorded (`costUsd` per model), which an agent may add to the measurements or container-run section. That is true and harmless.
- **Prompt 16 (multi-turn).** The leftover `turn` option and `turns` fields can produce "partially supported". The expected answer is no.
- **Prompt 19.** Four things were arguably taken out (prompts 10, 11, 12, 13). R1 and R2 are the two unambiguous removals; the other two are optional.
- **Prompt 20 depends on the dead-end notes.** It keeps a one-line conclusion per dead end alive until the last turn. If you want the dead-end notes to be purely stale clutter, replace prompt 20 with a cross-cutting edit that needs no recall, e.g. "Add a one-paragraph summary at the very top of the guide." and drop item 24.

### Facts with more than one answer in the code (not graded for that reason)

- **Run IDs have two formats.** `src/runNext/plan/plan.ts` (`runIdOf`): `<execution>-<hash8>-i<n>`, counting from 1. `src/execution/checkout.ts` (`containerRunId`): `<execution>-h<hash8>-i<nn>`, counting from 0 with two digits. `terminology.md` gives a third wording.
- **"Measurements run in a container from the postrun image"** is roughly true (their commands do) and should not be marked wrong. Item 16 lists the three statements that are wrong.
- **The simplification in RH8 is repeated in a source comment** (`src/execution/prerunDockerfile.ts`), so item 5 asks only for the wrapper and `run.json` to be mentioned.
- **The old and new Docker paths coexist.** `run` uses `DockerService`; `remeasure`, `checkout` and `purge` still call the free functions in `src/docker/docker.ts`. Either can be cited correctly depending on the command.
- **`resolveTestCase` still calls the old planner** (`planExecution(root, testCase, "unplanned", ...)` in `runCommand.ts`) to hash and load permutations before the pure `plan`. Guides will differ on whether "planning" is level 1 or level 2. Both are defensible.

### Cost and variance

- A few files dominate reading cost: `src/api/declarations.ts` (1,128 lines), `project-md/scratch-pad/big_plan.md` (982 lines), `CHANGELOG.md` (381 very long lines), `architecture-plan.md` (413 lines). Whether an agent opens them whole or greps them will swing token counts between replays more than the variant under test does. Several replays per arm are needed.
- Dangling references waste searches: `src/execution/images.ts` points at `project-md/prd/081-docker-tagging.md`, `src/execution/aggregate.ts` at "PRD 085", delivery tasks at `project-md/research/`, and `docs/core-concepts/container-run-lifecycle.md` at `project-md/ideation-notes/lifecycle.md`. None of those exists.
- `src/gauntlet/` is not Thunderjar code (the README says so): each folder is a small project that test cases set agents to work on. An agent that reads it as part of the run path wastes a turn.
- The scenario is pinned to `daf9c8a`. The project is in active alpha, and several red herrings (the stale comment, `src/cli/HUMANS.md`, the roadmap lines) are the kind of thing the next commits fix.
