Sources: src/runNext/* (AGENTS.md, runCommand, runTestCase, plan, ensureImages, runManifest, runPermutation, scheduler), src/execution/runScript.ts, src/cli/commands/run/run.ts. Not read: hashPermutations, measure.ts, instruments, uploadQueue, services/RunDataStore. Note src/execution/planExecution.ts is still used by resolveTestCase.

Also read for section 2: src/execution/hashPermutations.ts, src/config/permutations.ts, src/execution/images.ts, prerunDockerfile.ts (joinFragments). Not read: purge internals, run record writer, renderFragment.

Section 3 (03-container-run.md): read runPermutation.ts, execution/runScript.ts, execution/containerRun.ts (parseExecution), docker/docker.ts (runContainer, commitContainer). Not read: scrubbedEnvChanges, searchForSecrets, collectReply.
