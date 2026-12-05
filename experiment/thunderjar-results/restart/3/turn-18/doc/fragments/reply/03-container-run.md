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

**Source files:** `src/runNext/runPermutation/runPermutation.ts`, `src/execution/runScript.ts`, `src/execution/containerRun.ts`, `src/docker/docker.ts`, `src/execution/secretSearch.ts`.
