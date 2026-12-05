Sources: src/runNext/* (AGENTS.md, runCommand, runTestCase, plan, ensureImages, runManifest, runPermutation, scheduler), src/execution/runScript.ts, src/cli/commands/run/run.ts. Not read: hashPermutations, measure.ts, instruments, uploadQueue, services/RunDataStore. Note src/execution/planExecution.ts is still used by resolveTestCase.

Also read for section 2: src/execution/hashPermutations.ts, src/config/permutations.ts, src/execution/images.ts, prerunDockerfile.ts (joinFragments). Not read: purge internals, run record writer, renderFragment.

Section 3 (03-container-run.md): read runPermutation.ts, execution/runScript.ts, execution/containerRun.ts (parseExecution), docker/docker.ts (runContainer, commitContainer). Not read: scrubbedEnvChanges, searchForSecrets, collectReply.

Section 4 (04-measurements.md): read execution/measure.ts, measurementContext.ts, aggregate.ts, scoreOf.ts, executionSummary.ts (types only), config/measurements.ts, instruments/instrument.ts, instruments.ts, shell.ts, api/declarations.ts (declareMeasurement), runPermutation.ts 245-290, showMeasures.ts, saveSummary.ts. Not read: remeasure, other instruments, shellSession internals, show/view rendering.

Section 5 (05-configuration.md): read config/projectConfig.ts, cli/dataDir.ts, cli/index.ts (settings), cli/program.ts (log opts), api/declarations.ts 880-1120, requiredEnv.ts, runtimeHooks.ts, colour.ts, secretSearch.ts/docker.ts timeouts, runNext/AGENTS.md env table. Not read: honeycombSender, doctor, db migrate. Excluded capture/view/test-only env vars.

Section 6 (06-remote-runtimes.md): read execution/runtimeProbe.ts, runtimeHooks.ts, docker/docker.ts (runtime fns), services/Docker createDockerService, cli/index.ts, ensureImages.ts, runManifest.ts 45-135, uploadQueue head, doctor.ts grep, tj-config skill. Not read: host login preflight code, purge/remeasure.

Section 7 (07-ctrl-c.md): read runNext/AGENTS.md Ctrl+C, runCommand.ts, runPermutation.ts 96-300, runManifest.ts, scheduler.ts, uploadQueue.ts, services/Interrupts, Io.onStop, run.ts exit. Not read: runHook once-guard, docker.run kill internals.

Roadmap section was removed at user request (doc covers only what exists). Do not re-add.

Section 9 (09-run-design.md): rewritten from code only (user asked; architecture-plan.md is NOT a source). Read runNext/* (types, plan, runTestCase, runCommand, runManifest, scheduler, uploadQueue, runPermutation, ensureImages head), services/Interrupts, Env, RunDataStore interface, Displayer head, cli/index.ts settings. Do not re-add plan marks (Decided/Suggested/Open).

Section 6 re-checked against src (docker.ts, services/Docker, ensureImages, runManifest, runCommand preflight, runtimeProbe, doctor). Found no planned/removed items; fixed host-Docker bullet (preflight checkLogin) and Not checked. HUMANS.md mentions a --local option absent from src.
Env var table removed from 05 at user request (too detailed); keep one sentence only.

Every reply section now has a "### Source files" list before "Not checked" (paths checked with ls/grep against repo). Keep it when editing.
