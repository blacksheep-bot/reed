# How a thunderjar run works

## Overview: from `thunderjar run <test case>` to recorded results

`run` is built in layers under `src/runNext/`. Each layer does one job and hands down to the next.

```mermaid
flowchart TD
  A["src/cli/index.ts: builds every service"] --> B["run.ts: parses flags"]
  B --> C["runCommand (level 1): resolve test case, preflight"]
  C --> D["runTestCase (level 2): plan, hooks, ensureImages"]
  D --> E["runManifest (level 3): record execution, schedule runs, drain uploads"]
  E --> F["runPermutation: agent, commit, record, then measure and upload"]
```

### Steps

1. **Startup** (`src/cli/index.ts`, `src/cli/commands/run/run.ts`)
   - `index.ts` builds every service: Docker, run data store, clock, displayer, tracer and the rest. Nothing below it builds one.
   - `run.ts` maps the flags (`--dry-run`, `--build-only`, `--concurrency`, `--json`, overrides) onto `runCommand`.
2. **Resolve and preflight** (`runCommand`)
   - It finds the project root and loads the config and the test case. It applies overrides, checks required env variables, and hashes each permutation. It also loads the task's measurements.
   - Unless the run is a dry run, preflight fails fast on three things:
     - a build secret whose variable is unset;
     - a missing docker login for the image store's registry;
     - an unusable run data store.
   - It also starts the displayer and listens for Ctrl+C.
3. **Plan** (`runTestCase` calls the pure `plan`)
   - It lays the config out as a `Manifest` with a new ULID execution ID. The manifest holds each permutation, with its prerun image, env and timeout.
   - It also holds every run: permutations × iterations, each with a run ID, container name and postrun image name.
   - `--dry-run` stops here and shows the manifest.
4. **Build images** (`ensureImages`, between the runtime's `beforeExecution` and `afterExecution` hooks)
   - There is one prerun image per distinct image hash. With an image store, it is pulled if the store has it. Otherwise it is built and pushed.
   - Without an image store, it is built on the runtime if missing.
   - `--build-only` stops here.
5. **Run** (`runManifest`)
   - It records the execution as `running`. A scheduler then starts runs, one worker per concurrency slot. After each container run is recorded, a summary is saved.
   - The scheduler gives a permutation's first iteration a prompt-cache warm-up (default 5 s) before its others start. It also holds back new runs while the upload backlog is over its cap.
6. **One run** (`runPermutation`, which never throws)
   - It starts a container from the prerun image running the timed script, which writes `/thunderjar/run.json` (start, end, exit code). The harness's own run script runs inside it.
   - It reads the run file, the harness result and the stderr out of the container. Then `docker commit` makes the postrun image.
   - It optionally searches the postrun image for secrets, then **records the container run** in the store. The outcome is `completed`, `crashed` or `timedOut`.
   - Two things then happen at once: the postrun image is queued for upload if there's an image store, and the task's measurements run in throwaway containers from the postrun image.
   - Measures are written back onto the same container-run record. Runs that crashed or timed out are committed and recorded but not measured.
7. **Finish**
   - Once every run is back and the uploads have drained, the execution is recorded as `complete`. It is recorded as `failed` if any run didn't complete, an upload failed, or it was interrupted.
   - The final summary is saved, the displayer draws its last frame, and the exit code is 0, 1, or 130/143 after Ctrl+C.

### Where results are recorded

The `RunDataStore` (`src/services/RunDataStore/`) holds three kinds of record. It is a local SQLite file, `runs.sqlite`, in the data dir, or a shared Postgres database.

| Record | Written when |
| --- | --- |
| Execution | `running` at the start, then `complete` or `failed` |
| Container run | After the commit, then again with its measures |
| Execution summary | After each container run is recorded, and at the end |

Not yet covered: parameter loading and image Dockerfiles, measurements, the Ctrl+C paths and the viewer.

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

## One container run: execute, collect, commit

`runPermutation` (`src/runNext/runPermutation/runPermutation.ts`) does this for one run, in order: start the container, wait, collect files, commit.

### What the container executes

`docker run` starts the prerun image with `--entrypoint sh -c <timed script>`. The image's own entrypoint is not used. The timed script is `timedRun()` in `src/execution/runScript.ts`:

1. Write `{"startedAt": …}` to `/thunderjar/run.json`.
2. Delete any old `/thunderjar/result.json`, so a result is always this run's.
3. Print the line `thunderjar: run script started`.
4. Run `sh /thunderjar/thunderjar-run.sh` with its stderr sent to `/thunderjar/stderr.log`. The harness's fragment wrote that script, and it is the agent itself.
5. Write `startedAt`, `finishedAt` and `exitCode` to `run.json`.

The timed script always exits 0, so a failing agent shows up in `run.json`, not as a Docker error.

Variables reach the container in three ways:

- The harness's `env` and the test case's `secretEnv` are passed by name (`-e NAME`). Docker copies the value from Thunderjar's own environment, so no value is on a command line.
- The test case's plain `env` is passed with its value.
- The base image's `runOptions` go before both, so these variables win over them.

### The timeout

The permutation's `timeoutSeconds` runs from the moment the start line arrives on `docker run`'s output, not from `docker run`. A slow runtime start is not charged to the agent.

- Past the timeout, `docker kill` stops the container (3 attempts, 2 s apart). The run is `timedOut`.
- If the start line hasn't arrived in 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), or `docker run` fails first, the container never started. The run is recorded as `crashed` with `failedToStart` and nothing is committed.

### What gets collected

Once the container has stopped, three files are read out of it with `docker.readFile`. The container still exists, because it has not been removed yet.

| File | Becomes |
| --- | --- |
| `/thunderjar/run.json` | `execution`: start, finish, exit code, `timedOut`. For a killed run it holds only the start, and the finish is the kill time. A missing or invalid file is an error. |
| `/thunderjar/result.json` | `harnessResult`, the agent's own result. Optional. It is also the source of `reply` and `tokenCosts`, through the harness's `collectReply` and `collectTokenCosts`. |
| `/thunderjar/stderr.log` | `harnessStderr`, stored as its last 16 KiB. |

The outcome comes from `execution`: `timedOut` if killed, `crashed` if the exit code isn't 0, otherwise `completed`.

### How the postrun image is made

`docker commit` turns the stopped container into the postrun image, `<prefix>-postrun:<execution ID>-<permutation>-<iteration>` locally (prefix `thunderjar` by default). It happens for `completed`, `crashed` and `timedOut` runs alike. The image holds the workspace and `/thunderjar/` files exactly as the agent left them. `commitContainer` (`src/docker/docker.ts`) adds three fixes:

- **Entrypoint and command:** copied from the prerun image, so starting the postrun image doesn't run the agent again.
- **Environment:** reset to the prerun image's own variables. Every variable the container was given, such as an API key, is set to empty, because `docker commit` would otherwise save them into the image config, which gets pushed. Only the names are read from the container. The test case's plain `env` is kept with its values.
- **Secret search:** if the agent was given variables by name, `searchForSecrets` scans the committed image's files for their values. This runs before any push. It records only names and paths in `secretsFound`, never values. If the search itself fails, `secretSearchFailed` records why.

The container is removed in a `finally`, whatever happens.

Then the container run is recorded with `result: {}`. Measures are filled in later, on the same record. The postrun image is queued for upload if there is an image store, and the record stores its pushed reference rather than the local name. The local name may exist only on a runtime that is gone.
