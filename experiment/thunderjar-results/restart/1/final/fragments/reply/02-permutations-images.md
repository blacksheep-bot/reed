## From test case to permutations and prerun images

All of this happens in `hashPermutations` (`src/execution/hashPermutations.ts`), called while the test case is resolved. Nothing is built or run yet.

### The matrix

A test case lists values for five parameters: base image, code state, prompt set, harness model pair, and initial prompt. A **permutation** is one combination of them, so the matrix is the cross product (`expandPermutations`, the last axis varying fastest). `iterations` then repeats each permutation. A harness model pair is `<harness>/<model ID>`, split at the first `/`.

### Steps

1. **Load** each parameter's declaration from `.thunderjar/parameters/`. Each is loaded once, however many permutations use it.
2. **Resolve.** A parameter's `resolve` runs once per execution, before anything is rendered. It may run host commands, such as git. Its result must be JSON-like. If any `resolve` fails, nothing is rendered.
3. **Render** each parameter's Dockerfile fragment with what it resolved to, and hash it.
4. **Join** the fragments into the permutation's prerun Dockerfile, in this order: base image, `WORKDIR /workspace`, code state, prompt set, a tag of the start commit, harness, initial prompt. The harness fragment must write `/thunderjar/thunderjar-run.sh`, or the permutation is rejected.
5. **Hash** the permutation and its image.

### What gets hashed

Hashes use SHA-256 over what a parameter outputs, never its source. Editing a comment in a declaration changes nothing.

| Hash | Input |
|---|---|
| Base image, code state, prompt set | rendered fragment, the content of every file in its `files/` folder, and for the base image its `runOptions` |
| Harness | rendered fragment (with the harness version, and a placeholder model ID), `requiredEnv`, and `files/` |
| Initial prompt | rendered fragment and `timeoutSeconds` |
| **Permutation hash** | the five parameter hashes, the model ID, and the model's settings if it has any |
| **Image hash** | the full prerun Dockerfile, with the harness rendered for the real model, plus every folder parameter's `files/` |

- `files/` is hashed as a sorted list of paths and content hashes. Symlinks are followed and the folder's own name is left out.
- The harness parameter hash uses a placeholder model ID, so the model isn't in it. The model appears in the permutation hash on its own, and in the image hash through the rendered Dockerfile.
- The image hash covers only what the image is built from. The permutation hash also covers things that affect the run but not the image, such as `runOptions` and `timeoutSeconds`, through the parameter hashes.

### What the hashes are for

- **Prerun image name and sharing.** The image is tagged `thunderjar-prerun:<first 8 hex of image hash>`. With an image store it is `<repository>:prerun-h<8 hex>`. Permutations with the same image hash share one image, and so does every later execution. `ensureImages` builds each distinct hash once. It skips the image if the runtime has it, or pulls it from the store if it's there.
- **Identity of a run's setup.** The permutation hash goes into every run record, with each parameter's name and hash. It is also in the run ID (`<execution>-<8 hex>-i<n>`), the stored postrun tag, and the scheduler's cache warm-up, which is per permutation.
- **Comparing runs.** Equal hashes mean equal setups, so runs from different executions can be compared.
- **Purge.** `purge` finds prerun images by image hash.

The execution's postrun images aren't named by the image hash. They're `thunderjar-postrun:<execution>-<permutation number>-<iteration>`.

**Source files:** `src/execution/hashPermutations.ts`, `src/execution/planExecution.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/images.ts`, `src/config/permutations.ts`, `src/runNext/plan/plan.ts`, `src/runNext/ensureImages/ensureImages.ts`.
