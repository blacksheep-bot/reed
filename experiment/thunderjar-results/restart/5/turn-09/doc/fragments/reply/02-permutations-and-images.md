## From test case to permutations and prerun images

`resolveTestCase` (Level 1) does this work, through `planExecution` and `hashPermutations` in `src/execution/`. Nothing is built or run. `plan()` later copies the results into the manifest.

### Permutations

A test case names five **axes**, each an array: base image, code state, prompt set, harness/model pair and initial prompt. The task is one value, not an axis. `expandPermutations` takes the cross product, with the last axis varying fastest. Permutations are numbered from 1 in that order. A test case with axis sizes `[1, 1, 2, 2, 2]` has 8 permutations.

`hashPermutations` then does four things in order:

1. **Load** each parameter's declaration. Folder parameters are in `parameters/baseImages`, `codeStates` and `promptSets`. A harness is in `harnessModels/<harness>`, and an initial prompt in `tasks/<task>/initial-prompts/`. Each parameter is loaded once, however many permutations use it.
2. **Resolve.** Every parameter's `resolve`, if it has one, runs once per execution, before anything is rendered. A throw, or a result JSON can't hold, fails with a `ConfigError` that names the parameter.
3. **Render** each parameter's Dockerfile fragment with what it resolved to.
4. **Hash** (below), and join the fragments into the permutation's prerun Dockerfile.

The harness fragment must write `thunderjar-run.sh`, or the permutation is a config problem.

### What is hashed

Hashes are SHA-256 of the **output** of each parameter, never its source. Editing a comment changes nothing.

| Hash | Of |
| --- | --- |
| Base image, code state, prompt set | rendered fragment, the content of every file under its `files/` (by sorted path, symlinks followed), and for a base image its `runOptions` |
| Harness | rendered fragment, `requiredEnv` and `files/`. The fragment is rendered with a placeholder model ID, so the model is not in it |
| Initial prompt | rendered fragment and `timeoutSeconds` |
| **Permutation hash** | the five parameter hashes, the model ID, and the model's settings if it has any |
| **Image hash** | the full prerun Dockerfile, and the `files/` of the base image, code state, prompt set and harness |

The Dockerfile is the fragments joined in this order: base image, code state, prompt set, harness, initial prompt. This time the harness is rendered with the pair's real model.

The two hashes differ on purpose:

- The permutation hash says what was tested, so it includes things that don't change the image (such as the model's settings).
- The image hash says what gets built, and nothing else. `timeoutSeconds` and `runOptions` are not in it, because they only affect how the container runs. The model ID and prompt are in it, because the harness and initial prompt write them into the image.

### What the hashes are used for

Names use the first 8 hex characters of a hash.

| Hash | Use |
| --- | --- |
| Image hash | Names the prerun image: local `thunderjar-prerun:<hash8>`, stored `<repository>:prerun-h<hash8>`. `ensureImages` de-duplicates by it, so permutations with the same image build once. It decides whether to reuse, pull or build. The image is shared across executions, so an unchanged image is never rebuilt |
| Permutation hash | Identifies the permutation's runs: run ID `<execution id>-<hash8>-i<n>`, the stored postrun tag `postrun-e<execution>-h<hash8>-i<nn>` (`nn` counts from 0), and the permutation's results in the run data store. The scheduler uses it to give each permutation's first run a cache warm-up before its other iterations start |
| Parameter hashes | Recorded with each run as each parameter's `parameterHash`. They show which parameter changed between two executions |

Local container and postrun names don't use hashes. They use the execution ID and the permutation and iteration numbers, e.g. `thunderjar-postrun:<execution>-<p>-<i>`.
