## Glossary

Terms as this guide uses them, in alphabetical order.

| Term | Meaning |
|---|---|
| **Abandoned** | A run outcome: the run was force quit before it started or while the agent ran. No commit, no image, no measures. |
| **Agent timeout** | The initial prompt's `timeoutSeconds`. It starts once the container prints its start marker. A run killed at it is `timedOut`. |
| **Axis** | One of the five lists in a test case that a permutation picks from: base image, code state, prompt set, harness/model pair, initial prompt. |
| **Base image** | The axis that gives the Dockerfile's `FROM` line and system tools. It may carry `runOptions` for `docker run`. |
| **Code state** | The axis that sets the workspace the agent starts in: a commit, a patch, a subfolder, what is installed. |
| **Container run** | One `docker run` of a prerun image, and the record it leaves in the run data store. |
| **Content hash** | A measurement's hash of its instrument, version, config and bundled files. A change makes old measures stale. |
| **Execution** | One `thunderjar run` of a test case. It has an ID (a ULID) and an execution record. |
| **Force quit** | The one abort signal, raised by Ctrl+C or SIGTERM. There is no graceful wind-down. |
| **Fragment** | The piece of Dockerfile a parameter renders. Fragments are joined in a fixed order into one Dockerfile. |
| **Harness** | The coding agent at a pinned version (for example Claude Code). It writes `/thunderjar/thunderjar-run.sh` and the functions that read its reply and token costs. |
| **Image hash** | The hash of the final Dockerfile text and the `files/` hashes. Permutations with the same one share a prerun image. |
| **Image store** | The registry repository that prerun and postrun images are pushed to, or `null` for the local Docker daemon only. |
| **Initial prompt** | The axis that holds the task's prompt text and the agent timeout. |
| **Instrument** | A built-in check, such as `shell` or `grep`. Its logic runs on the host. |
| **Iteration** | One of a permutation's repeated runs. The count is set by the test case. |
| **Manifest** | The pure output of `plan`: the execution's permutations and runs. |
| **Measure** | The stored raw result of one measurement for one run, with outcome `measured`, `skipped` or `erroredWhileMeasuring`. |
| **Measurement** | A declared check on a task, in `tasks/<task>/measurements/`. It has an instrument, a config and metrics. |
| **Measurement container** | A throwaway container from the postrun image that measurements run commands in. It is never committed. |
| **Metric** | A named number taken from a measurement, with a `stat`, an optional `score` and a `better` direction. |
| **Parameter** | A named, reusable declaration for one axis, in `.thunderjar/parameters/`. |
| **Permutation** | One choice per axis. Its hash is made from the five parameter hashes, the model ID and the model settings. |
| **Postrun image** | The image made by `docker commit` of a finished container. It holds what the agent left. |
| **Preflight** | Checks made before anything is built: build secrets, `docker login`, the run data store. |
| **Prerun image** | The image built from a permutation's Dockerfile, before the agent runs. |
| **Prompt set** | The axis that puts instructions (`AGENTS.md`, `CLAUDE.md`, skills) over the code state. |
| **Resolve** | A parameter's optional host-side function. It runs once before rendering, and its JSON-like result is used by `applyParameter`. |
| **Run** | One iteration of one permutation. Its ID is `<execution>-<hash8>-i<n>`. |
| **Run data store** | Where execution and container-run records live: SQLite or Postgres. |
| **Runtime** | Where containers run: the local Docker daemon, or a remote one reached through `runtime.command`. |
| **Score** | The number or boolean a metric's `score` function, or the instrument's default, gives for one run's measure. |
| **Stale** | A stored measure whose content hash differs from the current measurement. It is left out of aggregation. |
| **Start timeout** | The wait for the start marker (600 s by default). If it passes, the run is `crashed` with `failedToStart`. |
| **Stat** | How a metric combines scores over iterations: `rate`, `count`, `mean`, `median`, `min`, `max` or `sum`. |
| **Task** | The single (not an axis) job a test case gives the agent, with its initial prompts and measurements. |
| **Test case** | The file in `.thunderjar/test-cases/` that lists the axes and the task. One execution runs one. |
| **`timedRun()`** | The short shell script the container runs. It wraps the harness script and writes `run.json`. |
| **Warm-up** | The head start (default 5 s) a permutation's first run gets, so it fills the prompt cache before its siblings start. |
