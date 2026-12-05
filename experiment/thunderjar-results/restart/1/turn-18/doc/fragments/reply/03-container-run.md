## One container run in detail

`runPermutation` (`src/runNext/runPermutation/`) starts one container from a permutation's prerun image. This section covers the agent's container, from start to postrun image. Measuring comes after.

### What the container executes

`docker run` starts the container with `--entrypoint sh`, so the image's own entrypoint is ignored. The command is a small timed wrapper (`timedRun` in `src/execution/runScript.ts`).

1. It records the start time in `/thunderjar/run.json`.
2. It deletes any old `/thunderjar/result.json`, so a result is always from this run.
3. It prints a start marker line, `thunderjar: run script started`.
4. It runs `sh /thunderjar/thunderjar-run.sh`, which the harness fragment wrote at build time. Its stderr goes to `/thunderjar/stderr.log`.
5. It rewrites `run.json` with the start time, finish time and exit code.

The wrapper always exits 0, so the agent's real exit code is only in `run.json`.

`docker run` also gets:
- `env` and `secretEnv`, passed by name (`-e NAME`), so Docker copies the value and it is never on a command line.
- The test case's `env`, passed with values (`-e NAME=value`), since it isn't secret.
- The permutation's `runOptions`.

### Timeout and start failures

- The timeout runs from when the start marker arrives on `docker run`'s output, not from `docker run`. A slow container start doesn't use up the agent's time.
- If the timeout passes, the container is stopped with `docker kill` and left in place, like one that finished.
- If the marker never arrives, or `docker run` fails first, the run is `crashed`. It is recorded with `failedToStart` and the reason. There is nothing to commit.

### What is collected

After the container stops, three files are read from it with `docker.readFile`:

| File | Used for |
|---|---|
| `/thunderjar/run.json` | The execution: start, finish, exit code, `timedOut`. If the agent was killed, the file only holds the start. The finish time is then the kill time, and the exit code is null. An invalid file fails the run. |
| `/thunderjar/result.json` | The harness result. It may be missing, and is then null. The reply and token costs are extracted from it using the harness's own functions. |
| `/thunderjar/stderr.log` | The harness's stderr, stored in shortened form. |

The outcome follows from the execution: `timedOut`, then `crashed` for a non-zero exit, otherwise `completed`.

### How the postrun image is made

`docker.commit` turns the stopped container into the image `thunderjar-postrun:<execution>-<permutation>-<iteration>`. It runs for every outcome, including a crash or timeout, but not when the container never started.

- The image holds everything the agent left: `/workspace`, plus `/thunderjar/` with `run.json`, `result.json` and `stderr.log`.
- The entrypoint and cmd are copied from the prerun image.
- **Environment variables are reset.** A plain `docker commit` would save every variable the container was given, API keys included, in the image config, which is later pushed. Instead the image gets the prerun image's own variables. Only variable names are read from the container. The test case's non-secret `env` is set back to its values.

### After the commit

1. If the agent was given env vars, the image's files are searched for their values. Only names and paths of matches are recorded, never values.
2. The run is recorded in the run data store with the execution, harness result, stderr, reply, token costs and any secrets found. The `postrunImage` it holds is the pushed name when there's an image store.
3. The image is queued for upload, and measuring starts at the same time. Both only read the image.

The container is removed in `finally`, so only the postrun image is kept. If Docker fails during any of these steps, the run is `crashed` with the reason in `error`.

**Source files:** `src/runNext/runPermutation/runPermutation.ts`, `src/execution/runScript.ts` (`timedRun`), `src/execution/containerRun.ts` (`parseExecution`), `src/docker/docker.ts` (run, commit).
