## One container run: execute, collect, commit

`runPermutation` (`src/runNext/runPermutation/runPermutation.ts`) does the work in `runContainer`. The Docker calls are in `src/docker/docker.ts`. The script the container runs is built in `src/execution/runScript.ts`.

```mermaid
flowchart TD
  P["Prerun image"] --> R["docker run: timedRun script"]
  R --> S{"How did it stop?"}
  S -->|never started| N["Record failedToStart, no commit"]
  S -->|exited or killed at timeout| C["Collect: run.json, result.json, stderr.log"]
  C --> M["docker commit into postrun image"]
  M --> Q["Secret search, then record"]
```

### What the container executes

- The container is started from the prerun image with `docker run --name <container> --entrypoint sh <image> -c <script>`. The image's own entrypoint is replaced.
- The script is `timedRun()`. It is a small wrapper around `sh /thunderjar/thunderjar-run.sh`, the file the harness's Dockerfile fragment wrote. In order, the wrapper:
  1. Writes `{"startedAt": ...}` to `/thunderjar/run.json`.
  2. Deletes `/thunderjar/result.json`, so any result is from this run.
  3. Prints the line `thunderjar: run script started`.
  4. Runs the harness script with its stderr sent to `/thunderjar/stderr.log`.
  5. Rewrites `run.json` with `startedAt`, `finishedAt` and `exitCode`.
- The wrapper's own exit code is always 0, even when the agent fails. The agent's exit code is only in `run.json`.
- Environment variables are passed in several ways:
  - Names in `env` and `secretEnv` are passed as `-e NAME`. Docker copies the value from Thunderjar's environment, so a secret is never on a command line.
  - The test case's `env` is passed as `-e NAME=value`. These values are not secret.
  - The permutation's `runOptions` go before the image.
- **Timeout.**
  - The timeout does not start at `docker run`. It starts when the start-marker line arrives on the container's output, so slow image start-up does not count.
  - If the marker takes too long, the run is given up as `notStarted`. The limit is 600 s unless `THUNDERJAR_START_TIMEOUT_SECONDS` is set.
  - At the timeout, `docker kill` stops the container, with up to 3 attempts. The container is kept stopped for the collect step.
- `docker run` ends in one of three ways:
  - `exited`.
  - `timedOut`.
  - `notStarted`.
- If `docker run` itself fails, it throws and the run is `crashed`.
- A force quit removes the container, and the run is `abandoned`.

### What is collected

- A `notStarted` run is recorded with `failedToStart` and the reason. It is `crashed`, and nothing is committed.
- Otherwise three files are read out of the stopped container:
  - `/thunderjar/run.json` becomes the `execution`: start and end times, exit code, `timedOut`, `timeoutSeconds`. For a killed run, the end is the kill time and the exit code is `null`. If `run.json` has no valid start, or no valid finish for a run that was not killed, the run is `crashed`.
  - `/thunderjar/result.json` is the harness's result file. It is `null` if the agent wrote none. Later it supplies the reply and the token costs.
  - `/thunderjar/stderr.log` is kept, shortened, as `harnessStderr`.
- The outcome follows from `run.json`:
  - `timedOut` if it was killed.
  - `crashed` if the exit code is non-zero.
  - `completed` otherwise.

### How the postrun image is made

1. **Commit.** `commitContainer` runs `docker commit` on the stopped container, giving the postrun image `run.postrunImage`.
   - This happens for `completed`, `crashed` and `timedOut` runs. The agent's files are kept even when the run failed.
   - The `/thunderjar/` files are committed too, since they are in the container's filesystem.
2. **Entrypoint and command.** The commit uses `--change` to set the entrypoint and command back to the prerun image's. Starting the postrun image therefore does not run the agent again. Measurement containers rely on this.
3. **Environment.** The commit keeps only the prerun image's own variables.
   - Plain `docker commit` would save every variable the container was given, including API keys, into the image config. That config is pushed with the image.
   - Only the variable names are read from the container. Their values never leave Docker.
   - The test case's non-secret `env` is set again afterwards, so the image keeps it.
4. **Secret search.** Next, if the agent was given any variables by name, `searchForSecrets` looks through the postrun image's files for their values. Names and paths found go on the record as `secretsFound`. If the search itself fails, `secretSearchFailed` is set. This happens before any push.
5. **Record and use.** Then the container run record is written.
   - Its `postrunImage` is the stored reference if an image store is configured, and the local name otherwise.
   - The upload is enqueued if an image store is configured.
   - Measurements start from the same image, each in a throwaway container named `<container>-measure-<n>`.
6. **Cleanup.** The run's own container is removed in `finally`.

### Source files

- `src/runNext/runPermutation/runPermutation.ts`: `runContainer`, collect, commit, record.
- `src/execution/runScript.ts`: `timedRun()`.
- `src/docker/docker.ts`: `runContainer`, `commitContainer`.
- `src/execution/containerRun.ts`: `parseExecution`, and the older run, collect and commit steps.
- `src/execution/secretSearch.ts`: `searchForSecrets`.

### Not checked

I read the code but did not run it. I did not read `parseExecution`'s `turns` handling beyond its validation, how `collectReply` and `collectTokenCosts` read the result file, `scrubbedEnvChanges` or `searchForSecrets`. `src/execution/containerRun.ts` has an older version of the same run, collect and commit steps. I did not check whether `runPermutation` still uses it.
