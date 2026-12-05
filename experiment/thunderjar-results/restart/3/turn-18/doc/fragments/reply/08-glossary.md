## Glossary

| Term | Meaning |
| --- | --- |
| **Test case** | A file in `.thunderjar/test-cases/` that names a task and the five parameter lists. One runnable experiment. |
| **Task** | The single thing the agent is asked to do. It holds the measurements. Not an axis of the matrix. |
| **Parameter** | A declaration in `.thunderjar/parameters/` that contributes a Dockerfile fragment: base image, code state, prompt set, harness, or initial prompt. |
| **Axis** | One of the five parameter lists. The cross product of the axes gives the permutations. |
| **Harness / model pair** | A coding agent at a pinned version, written `<harness>/<model ID>`. |
| **Permutation** | One combination of the five parameters (and model). Has a permutation hash. |
| **Iteration** | One repeat of a permutation. Each iteration is a run. |
| **Run** | One iteration of one permutation: one container, one container-run record. Its ID is `<execution ID>-<8 chars>-i<n>`. |
| **Execution** | One `thunderjar run` of a test case. Has a ULID execution ID and a record with status `running`, then `complete` or `failed`. |
| **Manifest** | The pure plan of an execution: permutations, runs, images needed. `--dry-run` shows it. |
| **Resolve** | A parameter's optional step that runs once per execution on the host, before rendering. |
| **Permutation hash** | Hash of the five parameter hashes, the model ID and its settings. Identifies a permutation's runs. |
| **Image hash** | Hash of the finished Dockerfile and the `files/` lists. Names the prerun image. Equal hashes share one image. |
| **Prerun image** | The image a run starts from, built from the Dockerfile. One per distinct image hash. |
| **Postrun image** | The image made by `docker commit` from the stopped container: the workspace as the agent left it. |
| **Image store** | The registry (`imageStore`) that prerun and postrun images are pushed to. `null` keeps them in the local daemon. |
| **Run data store** | The SQLite file or Postgres database that holds executions, container runs and summaries. |
| **Container run** | The record of one run's container: execution times, outcome, harness result, secrets found, and later its measures. |
| **Outcome** | `completed`, `crashed`, `timedOut`, or `abandoned`. |
| **Abandoned** | A run stopped by Ctrl+C, before it started or while it ran. Not committed or measured. |
| **Execution summary** | The per-permutation aggregate of measures, saved after each container run and at the end. `show` and `view` read it. |
| **Runtime** | Where containers run: the local Docker daemon, or the `runtime.command` target. |
| **Host** | Your machine, where Thunderjar and the instruments' logic run. |
| **Hook** | The runtime's `beforeExecution` and `afterExecution` commands, run once per execution. |
| **Upload queue** | Pushes committed postrun images to the image store in the background. A backlog over its cap holds back new runs. |
| **Warm-up** | The delay (default 5 s) before a permutation's other iterations start, so the first can fill the prompt cache. |
| **Scheduler** | Starts runs with one worker per concurrency slot. Applies warm-up and backpressure. |
| **`forceQuit`** | The one shared abort signal raised by Ctrl+C or SIGTERM. |
| **Measurement** | A file in a task's `measurements/` folder that scores a run: an instrument, its config and its metrics. |
| **Instrument** | The built-in logic a measurement uses, such as `fileCreated`, `grep` or `bunTestFile`. |
| **Metric** | `{ stat, score?, better? }`: how a measurement's values become one number per permutation. |
| **Stat** | How scores combine: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`. |
| **Default score** | The score an instrument supplies when a metric has no `score`. |
| **Measure** | The stored raw outcome of one measurement on one run: `measured`, `skipped` or `erroredWhileMeasuring`. No score is stored. |
| **Content hash** | Hash of a measurement's instrument, version, config and bundled files. A mismatch makes old measures `stale`. |
| **Measurement container** | A throwaway container from the postrun image that in-container measurements share. Never committed. |
| **Record-only measurement** | A measurement that reads only what was recorded and starts no container, such as `replyMatches`. |
| **Stale / left out** | Reasons an iteration has no value for a metric, kept in the summary rather than counted as zero. |
| **Remeasure** | Retaking a past run's measures from its stored postrun image, without running the agent. |
| **Secret search** | A scan of the committed image's files for the values of the variables given to the agent. |
| **Preflight** | Checks made before a non-dry run: build secrets, registry login, usable run data store. |
