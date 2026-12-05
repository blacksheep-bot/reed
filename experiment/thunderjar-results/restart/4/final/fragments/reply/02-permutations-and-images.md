## From test case to permutations and prerun images

`resolveTestCase` does this once per execution. It calls `expandPermutations` (`src/config/permutations.ts`) and then `hashPermutations` (`src/execution/hashPermutations.ts`). `plan()` later copies the results into the `Manifest`.

```mermaid
flowchart TD
  T["Test case: 5 arrays"] --> X["expandPermutations: cross product"]
  X --> LD["Load each parameter once"]
  LD --> RS["resolve() for every parameter"]
  RS --> RF["Render each fragment, hash each parameter"]
  RF --> DF["joinFragments: prerun Dockerfile"]
  RF --> PH["permutationHash"]
  DF --> IH["imageHash"]
```

### Permutations

- A test case has five arrays: `baseImage`, `codeState`, `promptSet`, `harnessModel` and `initialPrompt`. The task is a single value, not an axis.
- The permutations are the cross product of the five arrays. The last axis varies fastest. A test case with array sizes `[1, 1, 2, 2, 2]` has 8 permutations.
- A `harnessModel` entry is a `<harness>/<model ID>` pair. It is split at the first `/`, because a model ID may contain `/`.
- `--iterations` does not add permutations. `plan()` repeats each permutation to make its runs.

### Steps in `hashPermutations`

1. **Load.** Each parameter's `index.ts` declaration is loaded once, however many permutations name it. Initial prompts are loaded from the task's `initial-prompts/` folder.
2. **Resolve.** Every parameter's `resolve` runs first, once, with `ctx.exec` running on the host in the repository root. The result must be JSON-like. If any `resolve` throws or returns something else, a `ConfigError` lists them all and nothing is rendered. For example, a code state can resolve a branch name to a commit.
3. **Render and hash.** Each parameter's Dockerfile fragment is rendered with what it resolved to. Each parameter then gets a hash. Parameters are rendered once and shared between permutations.
4. **Join.** `joinFragments` builds the prerun Dockerfile in this order: base image, `WORKDIR /workspace`, code state, prompt set, a start tag, harness, initial prompt. The harness fragment must write `/thunderjar/thunderjar-run.sh`, or `hashPermutations` reports a problem.
5. **Hash the permutation and the image.** These are the two hashes described below.

### What is hashed

The hashes cover what a parameter outputs, not its source. Editing a comment in a declaration changes nothing. A parameter's hash changes only when what it builds or runs changes. All hashes are SHA-256 hex.

| Hash | Input | What it identifies |
| --- | --- | --- |
| Base image, code state, prompt set | Rendered fragment, the `files/` folder, plus the base image's `runOptions` | The parameter |
| Harness | Fragment rendered with the version and a sample model ID, `requiredEnv`, and `files/` | The parameter. It does not include the model. |
| Initial prompt | Fragment and `timeoutSeconds` | The parameter |
| `permutationHash` | All five parameter hashes, the model ID, and the model settings when there are any | A permutation, and so its runs |
| `imageHash` | The joined Dockerfile, and the `files/` of the four folder parameters | A prerun image |

- A `files/` folder is hashed as sorted paths plus a hash of each file's content. A symlink counts as its target's content, and the folder's own name is left out.
- The harness is hashed with the sample model ID `<modelId>`. It is hashed by what it does with a model, and the model goes into the permutation hash separately. The `imageHash` uses the Dockerfile rendered with the real model.
- Model settings are added to the permutation hash only when a model has some. A model without settings keeps the hash it had before settings existed.

### What the hashes are used for

- **`imageHash`:**
  - Permutations with the same Dockerfile and files share one prerun image. `ensureImages` builds one image per distinct `imageHash`.
  - The `imageHash` also names the image: `<prefix>-prerun:<8 hex>` locally, or `<repository>:prerun-h<8 hex>` in the image store. This is how `ensureImages` finds an existing or stored image to reuse.
  - `purge` uses it to find the images to remove.
  - The harness writes the model ID into the image and the initial prompt writes the prompt. Because of that, permutations that differ in either usually have different images.
- **`permutationHash`:**
  - It is in the run ID `<execution id>-<8 hex>-i<n>`, in the stored postrun image tag, and on the run record.
- **Parameter hashes:**
  - They are shown in the manifest, and each one is written to the run record with its parameter name. This lets runs of the same parameter be compared even when the file has been edited since.

### Source files

- `src/config/permutations.ts`: `expandPermutations`.
- `src/execution/hashPermutations.ts`: loading, `resolve`, rendering and all hashes.
- `src/execution/prerunDockerfile.ts`: `joinFragments`.
- `src/execution/images.ts`: image names.
- `src/execution/purge.ts`: where `imageHash` is used to remove images.
- `src/runNext/plan/plan.ts`: copies the results into the `Manifest`.
- `src/runNext/ensureImages/ensureImages.ts`: one build per `imageHash`.

### Not checked

I read the code but did not run it. I did not check the `purge` and `view` code beyond finding where `imageHash` is used, and I did not read the code that writes the run record.
