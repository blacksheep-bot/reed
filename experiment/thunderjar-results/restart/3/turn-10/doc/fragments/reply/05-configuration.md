## Configuration: the config file, run data, environment variables

### `.thunderjar/thunderjar.config.ts`

`export default declareConfig({...})`. `loadProjectConfig` (`src/config/projectConfig.ts`) loads it and collects every problem into one config error. `thunderjar init` writes a starting file with `imageStore: null` and a SQLite store.

| Field | Required | What it does |
| --- | --- | --- |
| `imageStore` | yes | `{ repository, deleteCommand? }` or `null`. With a repository, prerun and postrun images are pushed there, using your `docker login`. `null` keeps them in the local Docker daemon. `deleteCommand` is run by `purge image` once per image, with the image reference as its last argument, for registries that refuse the standard delete. |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. |
| `build` | no | Passed to prerun builds: `secrets: [{ id, env }]` (`docker build --secret id=…,env=…`), `ssh: true` (`--ssh default`), and `concurrency` (images built at once, default 1). `run` stops before building if a secret's variable is unset or empty. |
| `runtime` | no | Where containers run instead of the local daemon. `command` is put in front of every docker subcommand, e.g. `["docker", "--context", "cloud"]`. Also `concurrency` (default 1), and `beforeExecution` and `afterExecution` commands, run once per execution. |

Rules the loader enforces:

- A `runtime` needs an `imageStore`, because the runtime pulls its images from it. Its registry login is set up on the runtime, not by Thunderjar.
- `beforeExecution` runs before anything on the runtime, and a non-zero exit stops the run. `afterExecution` runs whether the execution succeeded or failed, but not if `beforeExecution` failed. `--dry-run` runs neither.
- `beforeRun` and `afterRun` are the old names of the hooks. They still work, with a deprecation warning. Giving both names of one hook is an error.
- Commands are a non-empty list of non-empty strings. The old `runner` option is an error.
- Concurrency values are whole numbers of 1 or more. A secret ID is letters, digits, `.`, `_`, `-`. A Postgres schema is lower-case letters, digits and `_`.

### Where run data is stored

| Store | Where | Notes |
| --- | --- | --- |
| `sqliteStore({ path })` | A file. A relative path is resolved against the project folder, the one holding `.thunderjar/`. The scaffold uses `./.thunderjar/.data/runs.sqlite`. | One machine. |
| `postgresStore({ urlEnv })` | The database whose URL is in the variable `urlEnv` names, so no credential is in the config. Tables are in `schema`, default `thunderjar`. | Shared between machines, e.g. CI and a laptop. Needs `thunderjar db migrate` first, with the URL in `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). The runtime URL needs only select, insert and update. |

`openStore` (`src/cli/dataDir.ts`) picks the store. `--data-dir <dir>` on `run`, `show`, `executions`, `remeasure`, `purge` and `checkout` overrides the config: it uses `<dir>/runs.sqlite`, whatever the config says. A Postgres store whose URL variable is unset is a config error that says so. `run` also checks the store is usable before starting, unless it's a dry run.

### Environment variables that affect a run

Variables Thunderjar reads in its own process. Those the config names, such as a Postgres URL or a build secret, are listed last.

| Variable | Effect | Default |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | Containers at once. `--concurrency` wins over it, and it wins over the runtime's `concurrency`. Ignored unless a whole number of 1 or more. | the runtime's, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more postrun images than this wait to upload. 0 or more. | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. 1 or more. | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run has before its other iterations start. 0 or more. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print its start line before the run is `crashed` with `failedToStart`. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | How long the secret search of a postrun image may take before it's given up on. | 120 |
| `THUNDERJAR_DOCKER` | The executable used in place of `docker` on the host. A configured `runtime.command` is used instead for the runtime. Meant for tests. | `docker` |
| `THUNDERJAR_LOG_FILE` | Same as `--log-file`: where the diagnostic log goes. Empty means none. | a new file in `.thunderjar/logs/` |
| `THUNDERJAR_LOG_LEVEL` | Same as `--log-level`: `silent`, `fatal`, `error`, `warn`, `info`, `debug`, `trace`. `-v` is `debug`. | `info` |
| `HONEYCOMB_API_KEY` | Turns tracing on: spans go to the Honeycomb dataset `thunderjar`. | off |
| `HONEYCOMB_API_ENDPOINT` | Where the spans are sent. | `https://api.honeycomb.io` |
| `DOCKER_CONFIG` | Folder of the docker config, where the registry login check looks. | `~/.docker` |
| `TMPDIR` | Where temporary build, probe and copy folders are made. | `/tmp` |
| `NO_COLOR`, `FORCE_COLOR` | Turn colour off or on in the output. Only the display changes. | colour on a terminal |

Variables the project names:

| Variable | Named by | Effect |
| --- | --- | --- |
| The `urlEnv` variable, e.g. `THUNDERJAR_DB_URL` | `postgresStore` | The run data store's URL. Needed by every command that reads or writes it. |
| The `adminUrlEnv` variable, default `THUNDERJAR_DB_URL_ADMIN` | `postgresStore` | Used only by `thunderjar db migrate`. |
| A build secret's `env` | `build.secrets` | Read by `docker build` as the secret. `run` stops if it's unset. |
| A harness's `requiredEnv`, and a test case's `secretEnv` | the harness and test case | Must be set in the shell, or `run` stops. Passed to the container by name and scrubbed from the postrun image. |

Set by Thunderjar, not read: `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` are given to the runtime's `beforeExecution` and `afterExecution` commands. `THUNDERJAR_SUBJECT` is given to a `bunTestFile` measurement's test.

The `THUNDERJAR_CAPTURE*` variables belong to `capture`, not to `run`. `SUPABASE_URL` and `SUPABASE_ANON_KEY` are read only by `view`.
