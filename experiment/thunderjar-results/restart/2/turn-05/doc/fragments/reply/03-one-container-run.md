## One container run: from prerun image to postrun image

Step 7 of the overview, in detail. The code is `src/runNext/runPermutation/runPermutation.ts`, with `src/execution/runScript.ts` (what the container executes), `src/execution/containerRun.ts` (reading the timing) and `src/docker/docker.ts` (`runContainer`, `commitContainer`).

```mermaid
flowchart LR
  A["docker run prerun image: timedRun()"] --> B["collect: run.json, result.json, stderr.log"]
  B --> C["docker commit to postrun image"]
  C --> D["secret search"]
  D --> E["record container run"]
  E --> F["upload (if image store)"]
  E --> G["measure (if completed)"]
```

### What the container executes

The container starts from the prerun image with the entrypoint replaced by `sh -c <timedRun()>`. `timedRun()` is a short shell script, and it is the only thing Thunderjar adds to the image's own contents:

1. Write `{"startedAt": …}` to `/thunderjar/run.json`.
2. Delete any old `/thunderjar/result.json`, so a result is always this run's.
3. Print a start marker line (`thunderjar: run script started`).
4. Run `sh /thunderjar/thunderjar-run.sh`, with its stderr sent to `/thunderjar/stderr.log`. This script is the harness's. It is what calls the agent with the prompt and model.
5. Write `startedAt`, `finishedAt` and the script's `exitCode` to `run.json`. This script itself always exits 0.

`docker run` gets the options from the permutation:

- `-e NAME` for the harness's required env vars and for the test case's `secretEnv`. Only names are passed, so the values come from Thunderjar's environment.
- `-e NAME=value` for the test case's `env`.
- The base image's `runOptions`.
- `--pull` as the runtime says.

Two timers watch it:

- **Start timeout.** If the start marker doesn't arrive in 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), Thunderjar gives up. The container never started, so it is recorded as `crashed` (`failedToStart`) and there is nothing to commit.
- **Agent timeout.** Once the marker arrives, the initial prompt's `timeoutSeconds` starts. If it runs out, `docker kill` is tried up to three times. A killed run is `timedOut`. `run.json` then holds only the start, so the finish time is when the kill happened.

### What gets collected

Collection reads three files out of the stopped container with `docker cp`, before the commit:

| File | What it gives |
|---|---|
| `/thunderjar/run.json` | Start and finish times and the exit code, parsed into the `execution`. Invalid or missing is an error, and the run is `crashed`. |
| `/thunderjar/result.json` | The harness result, as text. `null` if the agent left none. |
| `/thunderjar/stderr.log` | The run script's stderr. Only its last part is stored. |

The outcome follows from `execution`: timed out is `timedOut`, a non-zero exit code is `crashed`, otherwise `completed`.

The container-run record is built from these (`containerRunRecord`):

- **Identity.** Execution ID, test case, task, permutation number and hash, iteration, and the postrun image name. With an image store that is the pushed name, not the local one.
- **Parameters.** Each axis's name, parameter hash and resolved value. Also the harness, its version and the model ID.
- **Env.** Only names for secrets. Values appear only for the test case's plain `env`.
- **`execution`.** The timing and exit code above.
- **`harnessResult` and `harnessStderr`.** The raw text.
- **`reply`.** The harness's `collectReply` applied to the result text. If there is no result file, no `collectReply`, or it throws or returns a non-string, the reply is `unavailable` with a reason.
- **`tokenCosts`.** The harness's `collectTokenCosts` applied to the result text, the same way.
- **`result`.** Empty `{}` until measuring fills it in.
- **Secrets.** `secretsFound` or `secretSearchFailed`, if the secret search below produced either.

### How the postrun image is made

`docker commit` turns the stopped container into the postrun image (tagged `postrun-e<execution>-h<hash8>-i<nn>`, see section 2). It captures the file system exactly as the agent left it, including the `/thunderjar/*` files. The image's config is rewritten so it doesn't carry the run:

- **Entrypoint and command.** Copied from the prerun image, so starting the postrun image doesn't run the agent again.
- **Environment.** `docker commit` would save every variable the container was given, including API keys, and an image store would push them. So the config is rebuilt from the prerun image's variables. Any variable the container had that the image doesn't is set to an empty string, because Docker can't remove a variable from a commit. The values are never read: only the container's variable names are inspected.
- **Test case `env`.** These are not secret, so they are set to their values and the postrun image keeps them.

The config is cleaned, but the files are not. The agent might have written a key into a log, a `.env` or a shell history. So, if the agent was given any secret variable by name, a short-lived container from the postrun image checks its files for each secret's value:

- Only values of at least 12 characters are searched.
- The container compares files against `$NAME` inside Docker and writes only names and paths to `/thunderjar/secret-search.tsv`. The values never leave Docker.
- It is capped at 120 s (`THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS`).
- A hit is recorded (`secretsFound`, 20 paths kept) and logged as a warning. A search that fails is recorded as `secretSearchFailed`. Neither stops the run.

Last, the record is saved to the run data store. Only then do the upload and the measuring start, in parallel, and both read the postrun image. The container itself is always removed in a `finally`, whether or not the run worked.

### What a run can end as

| Outcome | When | Committed, uploaded, measured |
|---|---|---|
| `completed` | Exit code 0, not timed out | Yes, yes, and measured if the task has measurements |
| `crashed` | Non-zero exit, or the container never started, or Docker or the store failed | Committed and uploaded if it started. Not measured |
| `timedOut` | Killed at the agent timeout | Committed and uploaded. Not measured |
| `abandoned` | Force quit before it started or while the agent ran | No commit, no image, no measures |

If only measuring fails, the run stays `completed` and the reason goes in `error`.

Each phase (`agent`, `collect`, `commit`, `secretSearch`, `measure`) is timed into the run state and traced, which is what `--timings` shows.
