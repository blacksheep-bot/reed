Sources read: src/cli/index.ts, src/cli/commands/run/run.ts, src/runNext/{AGENTS.md,runCommand,runTestCase,plan,ensureImages,runManifest,scheduler,runPermutation}, src/execution/runScript.ts, RunDataStore.ts (grep only).
Also read for section 02: src/execution/{hashPermutations,prerunDockerfile,prerunBuilds,images,planExecution}.ts, src/config/permutations.ts. Hash uses checked by grep (runPermutation, show.ts, purge.ts, plan.ts); purge only grepped, not read.
Not read yet: config loading (src/config/loader), measure.ts, uploadQueue, displayer, Postgres details.
Doc plan: overview and permutations/images done; later sections = measurements, interrupts, storage.
Section 03 (container run) read: runNext/runPermutation/runPermutation.ts, execution/runScript.ts, execution/containerRun.ts (parseExecution), docker/docker.ts (runContainer, commitContainer, scrubbedEnvChanges). Not checked: storedStderr truncation size, searchForSecrets internals, abandon/force-quit paths.
