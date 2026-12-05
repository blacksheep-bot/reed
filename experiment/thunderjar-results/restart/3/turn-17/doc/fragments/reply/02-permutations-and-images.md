## From test case to permutations and prerun images

A test case names five parameter lists. `hashPermutations` (`src/execution/hashPermutations.ts`) turns them into permutations, each with its hashes and Dockerfile. `runCommand` calls it before anything is planned.

### Expanding the matrix

- The five axes are base image, code state, prompt set, harness model pair, and initial prompt. The task is a single value, not an axis.
- `expandPermutations` takes the cross product, with the last axis varying fastest. Three prompt sets and two models give six permutations.
- Each iteration of a permutation is a separate run. Iterations share the permutation and its image.

### Loading, resolving, rendering

Each parameter is loaded, resolved and rendered once, however many permutations use it.

1. **Load** each declaration from `.thunderjar/parameters/`. A harness pair `<harness>/<model ID>` is split at its first `/`.
2. **Resolve**: every parameter's optional `resolve` runs first, once per execution, on the host in the repository root. Its result must be JSON-like. It reaches the hashes only through the text it ends up in. If any `resolve` fails, nothing is rendered.
3. **Render** each parameter's `applyParameter` into a Dockerfile fragment. A fragment may use only its own `files/`, through `ctx.dir`.
4. **Join** the fragments in build order:
   1. base image (must start with `FROM`)
   2. `WORKDIR /workspace`
   3. code state
   4. prompt set
   5. a line that tags the starting commit as `refs/thunderjar/start`
   6. harness
   7. initial prompt

The result must write the run script (`/thunderjar/thunderjar-run.sh`), or it is a config error.

### What gets hashed

Hashes are of what a parameter outputs, never of its source. Editing a comment in a declaration changes nothing.

| Hash | Input |
| --- | --- |
| Base image, code state, prompt set | its fragment, its `files/` (path and content hash, sorted), plus the base image's `runOptions` |
| Harness | its fragment (with version) rendered with a placeholder model ID, `requiredEnv`, and `files/` |
| Initial prompt | its fragment and `timeoutSeconds` |
| **Permutation hash** | all five parameter hashes, the model ID, and the model's settings if it has any |
| **Image hash** | the finished Dockerfile and the four `files/` lists, and nothing else |

- `files/` is hashed by content. Symlinks are followed, and the folder's own name is left out, so renaming a parameter keeps its hash.
- The harness is hashed against a placeholder model ID. The real model ID is in the permutation hash alone.
- The image hash is of the Dockerfile rendered with the real model, so a different model usually means a different image. Permutations that render the same Dockerfile and files share one image.

### What the hashes are used for

| Hash | Used for |
| --- | --- |
| Permutation hash | Identifies a permutation's runs. It is in the run ID (`<execution ID>-<8 chars>-i<n>`), in each container run record, and in the stored postrun image tag. |
| Parameter hashes | Stored on every container run record, next to each parameter's name and resolved value. `show` lists them. They tell you which parameter differs between two runs. |
| Image hash | Names the prerun image, `thunderjar-prerun:<8 chars>`. With an image store the tag is `prerun-h<8 chars>`. `ensureImages` builds, pulls and pushes one image per distinct hash. `purge` finds images by it. |

An unchanged image hash means the image is reused: an existing image is not rebuilt, and with an image store it is pulled. Image names and tags use the first 8 characters of the hash, `abbreviateHash`. The full SHA-256 is what is compared.

### Building the image

`buildPrerunImage` assembles a temporary build context holding the Dockerfile and each folder parameter's `files/` copied (links followed) to `parameters/<role>/`. A parameter's `index.ts` is never copied. It builds the image, then deletes the context, even if the build fails.

**Source files:** `src/execution/hashPermutations.ts`, `src/execution/prerunDockerfile.ts`, `src/execution/prerunBuilds.ts`, `src/execution/images.ts`, `src/execution/planExecution.ts`, `src/config/permutations.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/execution/purge.ts`.
