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
