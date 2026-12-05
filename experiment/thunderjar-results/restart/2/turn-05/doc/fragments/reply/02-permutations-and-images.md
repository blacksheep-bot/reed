## From test case to permutations and prerun images

Steps 2 and 5 of the overview, in detail. The code is `src/config/permutations.ts` (the matrix), `src/execution/hashPermutations.ts` (hashing) and `src/execution/prerunDockerfile.ts` (the Dockerfile).

### The matrix

A test case lists several values for each of five *axes*: base image, code state, prompt set, harness/model pair and initial prompt. Its task is a single value, not an axis. A *permutation* is one choice per axis, so the matrix is the cross product and its size is the product of the axis lengths.

A parameter is named once however many permutations use it. It is loaded, resolved and rendered once, and the result is shared.

### What happens to each permutation (`hashPermutations`)

1. **Load.** Each named parameter's declaration is read from `.thunderjar/parameters/`. Initial prompts are read from the task's `initial-prompts/` folder.
2. **Resolve.** Every parameter with a `resolve` function runs it once, on the host, before anything is rendered. The result must be JSON-like. If any `resolve` fails, nothing is rendered and all failures are reported together.
3. **Render.** Each parameter's `applyParameter` produces a Dockerfile *fragment*, using the resolved value. A harness fragment is also given its version and the model ID and settings.
4. **Hash.** Each parameter gets a hash, then the permutation gets two more (see below).
5. **Join.** The fragments become one Dockerfile in a fixed order: base image, `WORKDIR /workspace`, code state, prompt set, start tag, harness, initial prompt. A harness that doesn't write `/thunderjar/thunderjar-run.sh` is a config error.

### What is hashed

Everything is hashed by what a parameter *outputs*, never by its source. Editing a comment in `index.ts` changes no hash. All hashes are SHA-256.

| Hash | Made from |
|---|---|
| Base image, code state, prompt set | The rendered fragment, plus the content of every file in its `files/` folder. A base image also includes its `runOptions`. |
| Harness | The fragment rendered with a placeholder model (`<modelId>`, and `<name>` for each setting), plus `requiredEnv` and its `files/`. The version is part of the fragment. |
| Initial prompt | The fragment plus `timeoutSeconds`. |
| **Permutation hash** | The five parameter hashes, the real model ID, and the model settings if there are any. |
| **Prerun image hash** | The final Dockerfile text, plus the `files/` hashes of the four folder parameters. Nothing else. |

Details that matter:

- **`files/` content.** Files are hashed by path and content, in sorted order. The parameter folder's name is left out, so renaming it changes nothing. Symlinks are followed, so editing a linked file changes the hash.
- **Resolved values.** They reach a hash only through the fragment text they end up in.
- **The model.** The harness hash doesn't include it, so one harness hash covers every model. The model enters the permutation hash directly. It enters the image hash only if the harness writes it into the Dockerfile, which harnesses normally do (`/thunderjar/model.txt`). So different models usually mean different images.
- **Not hashed.** The task's measurements, the iteration count, concurrency and env values. Measuring or re-running changes no hash.

### What the hashes are for

- **Permutation hash.** It identifies the permutation across executions.
  - The first 8 hex characters appear in run IDs (`<execution>-<hash8>-i<n>`).
  - They appear in the stored postrun image tag (`postrun-e<execution>-h<hash8>-i<nn>`).
  - They are stored on each container-run record as `permutationHash`, which `show` and `checkout` use.
  - The scheduler uses the full hash to give each permutation's first run its cache head start.
- **Prerun image hash.** It names and dedupes the image.
  - The local tag is `thunderjar-prerun:<hash8>`, and the stored tag is `<repository>:prerun-h<hash8>`.
  - `ensureImages` builds one image per distinct image hash, however many permutations share it.
  - Because the tag is derived from content, a later execution finds the image already in the runtime or the registry and skips the build.
  - `purge` uses it to find the images to remove.
- **Parameter hashes.** They are stored with each permutation (shown as the layer, value and hash), so two permutations can be compared parameter by parameter.

### From Dockerfile to image

`ensureImages` builds each distinct image from a temporary build context that holds the `Dockerfile` and each folder parameter's `files/` copied to `parameters/<role>/`, with symlinks followed. The role names the folder, not the parameter, so the Dockerfile doesn't depend on parameter names. A fragment that names another parameter's folder is a config error. The context is deleted afterwards, whether or not the build succeeded.
