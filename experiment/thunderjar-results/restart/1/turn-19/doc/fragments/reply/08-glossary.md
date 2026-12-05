## Glossary

| Term | Meaning |
|---|---|
| **Execution** | One `thunderjar run`. It has a ULID ID and ends `complete` or `failed`. |
| **Test case** | A file in `.thunderjar/test-cases/` that lists values for the parameters, plus iterations, env and measurements. |
| **Parameter** | One axis of the matrix: base image, code state, prompt set, harness model pair, or initial prompt. Each makes a Dockerfile fragment. |
| **Permutation** | One combination of parameter values. |
| **Iteration** | One repeat of a permutation. |
| **Run** | One iteration of one permutation: one agent container and its record. |
| **Manifest** | The plain-data plan of an execution: permutations and runs in order. `--dry-run` prints it. |
| **Harness** | The coding agent at a pinned version. Its fragment writes `/thunderjar/thunderjar-run.sh`. |
| **Harness model pair** | `<harness>/<model ID>`, split at the first `/`. |
| **Code state** | The workspace the agent starts in. |
| **Prompt set** | The instructions put over the code state (AGENTS.md, skills). |
| **Initial prompt** | The first message given to the agent, with its timeout. |
| **Task** | The folder under `.thunderjar/parameters/tasks/` that holds the measurements. |
| **Prerun image** | The image an agent container starts from, built from the joined fragments and shared by hash. |
| **Postrun image** | A commit of the agent's container after it stops: what the agent left behind. |
| **Permutation hash** | SHA-256 of the five parameter hashes, the model ID and model settings. It identifies a run's setup. |
| **Image hash** | SHA-256 of the full prerun Dockerfile and `files/` folders. It names the prerun image. |
| **Image store** | The registry (`imageStore.repository`) that images are pushed to. `null` keeps them in the local daemon. |
| **Run data store** | The SQLite or Postgres database that holds run records and measures. |
| **Runtime** | Where containers run and images build, if not the local Docker. A docker-compatible command with optional hooks. |
| **Host / runtime Docker** | `hostDocker` is this machine's Docker. `runtimeDocker` is the runtime's, or the same service if there's no runtime. |
| **Outcome** | How a run ended: `completed`, `crashed`, `timedOut` or `abandoned`. |
| **Abandoned** | A run stopped by Ctrl+C, either `beforeStart` or while `running`. It has no postrun image. |
| **Measurement** | A check declared in a task's `measurements/` folder: an instrument, its config and metrics. |
| **Instrument** | A built-in function, `evaluate(config, ctx)`, that inspects a run, such as `bunTestFile` or `grep`. |
| **Measurement container** | A throwaway container from a postrun image where instruments do their work. It is never committed. |
| **Measure** | The stored result of one measurement on one run: `measured`, `skipped` or `erroredWhileMeasuring`. |
| **Metric** | A named number computed from stored measures when results are read, with a `stat` and optional `score` and `better`. |
| **Stat** | How a permutation's iteration scores are combined: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`. |
| **Stale** | A measure whose content hash differs from the measurement as declared today. It is left out of metrics. |
| **Content hash** | A measurement's hash over instrument, version, config and bundled files. |
| **Remeasure** | Measuring a past run again, from its stored postrun image, with today's measurements. |
| **Preflight** | Early checks before a real run: build secrets, registry login and the data store. |
| **Scheduler** | Starts runs in manifest order with one worker per concurrency slot. |
| **Cache warm-up** | `cacheWarmupMs`: a permutation's first run goes alone for a while, so the prompt cache is written. |
| **Upload queue** | Pushes postrun images in the background with its own concurrency and backlog cap. |
| **`forceQuit`** | The shared abort signal that Ctrl+C or SIGTERM fires, once. |
| **Hooks** | The runtime's `beforeExecution` and `afterExecution` commands, run once per execution. |
