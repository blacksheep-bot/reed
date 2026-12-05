## One container run

`runPermutation` (`src/runNext/runPermutation/`) does one run: one container from one prerun image. It never throws. A failure comes back as a `RunRecord` with an outcome of `completed`, `crashed`, `timedOut` or `abandoned`.

### What the container executes

`docker run --name <container> --entrypoint sh <prerun image> -c <timed script>`. The image already holds everything the agent needs. Thunderjar adds only a timing wrapper, from `timedRun()` in `src/execution/runScript.ts`. The wrapper does this:

1. Writes `{"startedAt": …}` to `/thunderjar/run.json`. If the run is later killed, the file still says when it started.
2. Deletes any old `/thunderjar/result.json`, so a result is always this run's.
3. Prints the line `thunderjar: run script started`.
4. Runs `sh /thunderjar/thunderjar-run.sh`, which the harness's fragment wrote. Its stderr goes to `/thunderjar/stderr.log`.
5. Rewrites `run.json` with `startedAt`, `finishedAt` and `exitCode`, so the wrapper itself exits 0.

How the container is started:

| Input | How it is passed |
| --- | --- |
| `runOptions` | Extra `docker run` options from the base image |
| Test case `env` | `-e NAME=value`. These aren't secret |
| Harness `requiredEnv` and test case `secretEnv` | `-e NAME`, by name only. The value comes from Thunderjar's environment and is never logged |

**Timeout.** The initial prompt's `timeoutSeconds` starts counting when Thunderjar sees the start line on stdout, not when the container is created. If it runs past that, it is killed with `docker kill`. If no start line arrives in time, the container is `notStarted`. The run is recorded as `crashed` with the reason, and there is nothing to commit.

### What is collected

After the container stops, three files are read out of it with `docker.readFile`:

| File | Gives |
| --- | --- |
| `run.json` | `execution`: start and finish times, exit code, whether it timed out, the timeout |
| `result.json` | `harnessResult`: the harness's own output. May be missing |
| `stderr.log` | `harnessStderr`, stored truncated |

The harness's functions then work on `harnessResult`:

- `collectReply` gives the `reply`.
- `collectTokenCosts` gives the `tokenCosts`. If it can't parse the result, the costs are `unavailable`.

The outcome comes from `execution`: `timedOut` if it was killed, `crashed` if the exit code isn't 0, otherwise `completed`.

The record also holds the permutation and its hash, the iteration, each parameter's name and hash, the harness version and model ID, and the postrun image reference. For env it keeps the names of the harness and secret variables, and the test case `env` values. It never keeps a secret's value.

### How the postrun image is made

`docker commit` turns the stopped container into `thunderjar-postrun:<execution>-<p>-<i>`. It captures the workspace and every file the agent and the timing wrapper left, including the three files above. The commit has three tweaks:

- **Entrypoint and command** are copied from the prerun image. Starting the postrun image doesn't run the agent again.
- **Environment is scrubbed.** `docker commit` would save every variable the container was given, including API keys, into the image config, and that config is pushed. So the env is reset to the prerun image's own variables. Secret variables the container had are set to blank. The test case's non-secret `env` is set back to its values. Only variable names are read from the container.
- **Secret search.** After the commit, a throwaway container searches the postrun image's files for the values of the secrets the agent was given. It records any matches as `secretsFound` (names and paths only), or `secretSearchFailed` if it couldn't search. This runs before the push.

The commit happens for `completed`, `crashed` and `timedOut` runs. It doesn't happen for `notStarted` or `abandoned` ones. The container is removed at the end in a `finally`.

### After the commit

1. The run is recorded in the run data store.
2. The image is queued for upload, if there is an image store. The upload runs alongside the measuring, because both only read the image.
3. If the agent `completed` and the task has measurements, each measurement runs in a throwaway container named `<container>-measure-<n>`, started from the postrun image. The image stays exactly as the agent left it. The record is saved again with `result` filled in.
4. A measuring failure leaves the run `completed`, with the reason in `error`.

### Ctrl+C

When the force quit fires (the code's `forceQuit` signal), a run changes as follows. How the signal relates to each Ctrl+C press was not checked:

- A run that hasn't started, or whose agent is still running, has its container removed. It is recorded as `abandoned`, with no commit and no image.
- A run that is measuring has its measurement containers removed and its measures are not saved. It stays `completed`, with the reason in `error`.
