Overview written from: src/cli/{index,program}.ts, cli/commands/run/run.ts, src/runNext/** (AGENTS.md, runCommand, runTestCase, plan, ensureImages, runManifest, scheduler, runPermutation, hooks), execution/{runScript,measure,saveSummary,prerunBuilds,prerunDockerfile}.ts.
Not read: uploadQueue internals, Docker service, store schema/migrations, config/testCase.ts, instruments, displayer. Do not claim detail there.
Note: older src/execution/ holds helpers; runNext is what `run` uses.
Next sections planned: parameters/images, instruments, data store, displayer.
Section 02 from: execution/{hashPermutations,planExecution,images,prerunDockerfile}.ts, config/permutations.ts, runNext/plan/plan.ts, runNext/ensureImages. Grepped use of permutationHash/imageHash (purge, scheduler, run records). Not verified: how `show`/aggregate compare runs by hash (claim "comparing runs" is inferred from the hash doc comments only).
