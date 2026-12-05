## Configuration: `thunderjar.config.ts`, run data, environment variables

`.thunderjar/thunderjar.config.ts` is loaded by `loadProjectConfig` (`src/config/projectConfig.ts`). Its default export is `declareConfig({...})`. Every problem is collected and thrown together as one `ConfigError`.

### What goes in the config

| Field | Required | What it does | Default |
| --- | --- | --- | --- |
| `imageStore` | yes | `{ repository, deleteCommand? }` or `null`. Prerun and postrun images are pushed to the repository, using your `docker login`. `null` keeps images in the local daemon and needs no login. `deleteCommand` is run by `purge image` with the image reference as its last argument, for registries that refuse the standard delete. | none, you must give it |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | none, you must give it |
| `build` | no | `secrets: [{ id, env }]` passed as `docker build --secret`. `ssh: true` passes your SSH agent. `concurrency` is how many prerun images build at once. | no secrets, no SSH, 1 |
| `runtime` | no | `command` is put in front of every `docker` subcommand, e.g. `["docker", "--context", "cloud"]`. `concurrency` is how many containers run at once. `beforeExecution` and `afterExecution` are commands run once per execution. | the local Docker daemon, 1 |

- A `runtime` needs an `imageStore`, because the runtime pulls the images it runs from the store. Without one the config is rejected.
- `runtime.runner` was removed and is rejected. `beforeRun` and `afterRun` are the old names of the two hooks. They still work and give a deprecation warning. Giving both names for one hook is an error.
- `preflight` checks that every `build.secrets` variable is set, so a missing one fails before anything is built.
- Hooks are given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`. `beforeExecution` failing stops the run. `afterExecution` runs however the execution ended, except when `beforeExecution` failed. `--dry-run` runs neither.
- Concurrency is taken from `--concurrency`, then `THUNDERJAR_CONCURRENCY`, then `runtime.concurrency`, then 1.

### Where run data is stored

`openStore` (`src/cli/dataDir.ts`) picks the store, in this order:

1. **`--data-dir <dir>`.** A SQLite file `runs.sqlite` in that folder, resolved against the current directory. The config's `runDataStore` is not read.
2. **`sqliteStore({ path })`.** A SQLite file. A relative path is resolved against the project folder, the one that holds `.thunderjar/`, not against `.thunderjar/` and not against the current directory.
3. **`postgresStore({ urlEnv })`.**
   - The connection URL is read from the variable `urlEnv` names, so no credential is in the config. If it is unset, the command fails and suggests `--data-dir`.
   - Tables are in `schema`, default `thunderjar`.
   - `thunderjar db migrate` creates and updates the tables, using the URL in `adminUrlEnv`, default `THUNDERJAR_DB_URL_ADMIN`. The `urlEnv` URL needs only select, insert and update.

Each execution has one `ExecutionRecord` and each run has one `ContainerRunRecord`, as described in the overview. Besides the store, `run` writes a diagnostic log to `.thunderjar/logs/<time>-<command>.log`. Outside a project there is no log unless `--log-file` is given.

### Environment variables that affect a run

Values are read from the shell that runs Thunderjar. Variables that Thunderjar passes into containers by name are copied by Docker, so a secret is never on a command line.

| Variable | Set by | Effect | Default |
| --- | --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | you | Containers run at once. `--concurrency` wins over it, and it wins over `runtime.concurrency`. Ignored if it is not a whole number of 1 or more. Hooks are also given it, set to the concurrency in use. | the runtime's, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | you | New runs wait while more postrun images than this are waiting to upload. 0 or more. | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | you | Postrun images pushed at once. | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | you | How long a permutation's first run has before its other runs start, for the prompt cache. 0 or more. The test harness sets 0. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | you | How long a container may take to print its start marker before the run is `notStarted`. The agent's own timeout starts after the marker. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | you | How long the search of the postrun image for secret values may take before it is given up. The record then has `secretSearchFailed`. | 120 |
| `THUNDERJAR_DOCKER` | you | The program used as `docker` on the host. Not used for the `runtime.command`. | `docker` |
| `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONTAINERS` | Thunderjar | Given to the `beforeExecution` and `afterExecution` hooks only. | n/a |
| The variable named by `postgresStore`'s `urlEnv` | you | The Postgres URL for the run data store. `THUNDERJAR_DB_URL` in the examples. | none |
| `THUNDERJAR_DB_URL_ADMIN`, or the name in `adminUrlEnv` | you | The URL `db migrate` uses. Not used by `run`. | `THUNDERJAR_DB_URL_ADMIN` |
| Each `build.secrets[].env` | you | The build secret's value. `run` stops if it is unset or empty. | none |
| Each harness's `requiredEnv` | you | Names the harness needs, such as an API key. An entry can be `{ oneOf: [...] }`, where the first one set is passed. `run` stops if none is set. An empty value counts as unset. | none |
| Each test case's `secretEnv` | you | More names passed to the agent's container. `run` stops if one is unset. Their values are searched for in the postrun image. | none |
| The test case's `env` | the config file | Names and values passed to the container. Not secret and not hashed. They stay in the postrun image. | none |
| `THUNDERJAR_LOG_FILE` | you | Same as `--log-file`. An empty value means no file. | `.thunderjar/logs/` |
| `THUNDERJAR_LOG_LEVEL` | you | Same as `--log-level`: `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace`. `--verbose` means `debug`. | `info` |
| `HONEYCOMB_API_KEY` | you | Turns tracing on. Spans go to the Honeycomb dataset `thunderjar`. | tracing off |
| `HONEYCOMB_API_ENDPOINT` | you | Where spans are sent, passed to the Honeycomb sender. | the sender's default |
| `DOCKER_CONFIG`, `HOME` | your system | The folder of Docker's `config.json`, used to check for registry credentials. | `~/.docker` |
| `TMPDIR` | your system | Where build contexts and copied files are put on the host. | `/tmp` |
| `NO_COLOR`, `FORCE_COLOR`, `TERM` | your system | Colour of the displayer's output. `NO_COLOR` wins, then `FORCE_COLOR`, then whether stdout is a terminal that is not `TERM=dumb`. | by terminal |
| `PATH`, and anything else | your system | Passed on to the programs Thunderjar starts: `docker`, the runtime and its hooks. | n/a |

- The test case's `env` and the harness's variables are in the container, not Thunderjar's own settings, so they are listed only for completeness.
- The variables `run` itself does not use are left out: `THUNDERJAR_CAPTURE`, `THUNDERJAR_CAPTURE_STORE` and `THUNDERJAR_CAPTURE_LOG_LEVEL` for `capture`, `SUPABASE_URL` and `SUPABASE_ANON_KEY` for `view`, and `THUNDERJAR_SUBJECT`, which the `bunTestFile` instrument sets inside the measurement container.

### Not checked

I read the code but did not run it. I did not check the `HONEYCOMB_API_ENDPOINT` default inside `honeycombSender`, what `thunderjar doctor` checks, or how `view` and `db` use their variables beyond finding where they are read. A harness may read more variables inside its own container. Those are not Thunderjar settings and are not listed.
