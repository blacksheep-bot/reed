Read for overview: src/runNext/{AGENTS.md,runCommand,runTestCase,plan,ensureImages,runManifest,scheduler,runPermutation}/*.ts, src/execution/{runScript,prerunDockerfile,measure}.ts, src/cli/commands/run/run.ts.
Not yet read in depth: uploadQueue, config/testCase.ts, store/runDataStore.ts (sqlite/postgres), Docker services, measurement contexts, instruments, harness helpers, fly-client.
src/execution/ is the older engine; runNext reuses its helpers (images, prerunBuilds, measure, saveSummary).
Prerun Dockerfile order: base image, WORKDIR /workspace, code state, prompt set, start tag, harness, initial prompt (see prerunDockerfile.ts).
Next: sections per level, image build, measurement, data store, Ctrl+C.
Section 02 sources: src/execution/{hashPermutations,planExecution,images}.ts, src/config/permutations.ts, runNext/{plan,ensureImages,scheduler}.
Section 03 sources: runNext/runPermutation/runPermutation.ts, execution/runScript.ts, docker/docker.ts (runContainer, commitContainer, scrubbedEnvChanges), api/files.ts. Not read: secretSearch internals, measurementContext, uploadQueue.
Section 04 sources: src/config/measurements.ts, instruments/{instrument,instruments,shell}.ts, execution/{measure,measurementContext,remeasure,aggregate,scoreOf,executionSummary}.ts, runNext/runPermutation (measuring part), cli/commands/show/show.ts, services/Displayer/renderRun/showMeasures.ts, api/declarations.ts. Not read: individual instruments except shell, measureTesting.
Updated order: 01..04.
Section 05 sources: api/declarations.ts (declareConfig, stores, runtime, build), config/projectConfig.ts, cli/dataDir.ts, cli/index.ts (setting, Honeycomb), cli/program.ts, cli/colour.ts, docker/{docker,registry}.ts, execution/{secretSearch,runtimeHooks}.ts, config/requiredEnv.ts, runNext/AGENTS.md. Not traced: THUNDERJAR_LOG_LEVEL choices, Honeycomb endpoint default. Updated order: 01..05.
