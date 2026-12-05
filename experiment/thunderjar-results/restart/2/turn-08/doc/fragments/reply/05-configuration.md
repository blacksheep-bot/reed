## Configuration: `thunderjar.config.ts`, run data, environment variables

The code is `src/config/projectConfig.ts` (loading and defaults), `src/api/declarations.ts` (`declareConfig` and the types), `src/cli/dataDir.ts` (opening the run data store) and `src/cli/index.ts` (the environment settings).

### What goes in `thunderjar.config.ts`

The file is `.thunderjar/thunderjar.config.ts`. It default-exports `declareConfig({...})`. `runCommand` loads it before anything is built, and reports every problem together.

| Field | Required | What it does | Default |
|---|---|---|---|
| `imageStore` | yes | `{ repository, deleteCommand? }` is a registry repository that prerun and postrun images are pushed to, using your `docker login`. `null` keeps images in the local Docker daemon, with no push and no login. `deleteCommand` is run by `purge image` for registries that refuse the standard delete. | none: must be given, as `null` if unused |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | none: must be given |
| `build` | no | `secrets`: `{ id, env }[]`, each passed as `docker build --secret id=…,env=…` and checked as set before the build. `ssh`: pass your SSH agent to the build. `concurrency`: prerun images built at once. | no secrets, `ssh: false`, `concurrency: 1` |
| `runtime` | no | `command`: the docker CLI prefix, such as `["docker", "--context", "cloud"]`. `concurrency`: containers at once. `beforeExecution` and `afterExecution`: commands run once per execution, given `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` and `THUNDERJAR_EXECUTION_ID`. A runtime needs an `imageStore`. | the local Docker daemon, `concurrency: 1` |

`runtime.beforeRun` and `afterRun` are the old names of the two hooks. They still work and give a deprecation warning. The scaffold from `thunderjar init` has `imageStore: null` and a SQLite store.

### Where run data is stored

`runDataStore` decides. It holds the execution records and the container-run records with their measures (see sections 1 and 3).

| Store | Where | Notes |
|---|---|---|
| `sqliteStore({ path })` | A file. A relative `path` is relative to the folder that holds `.thunderjar/`. | `init` writes `./.thunderjar/.data/runs.sqlite`. |
| `postgresStore({ urlEnv })` | The database whose URL is in the variable `urlEnv` names, such as `THUNDERJAR_DB_URL`. | The config never holds the credential. A run stops with a config error if the variable is unset. Tables are in `schema` (default `thunderjar`). `thunderjar db migrate` creates and updates them, using the URL in `adminUrlEnv` (default `THUNDERJAR_DB_URL_ADMIN`). The runtime URL only needs select, insert and update. |

The `--data-dir <dir>` option overrides the config. It uses `<dir>/runs.sqlite`, a local SQLite file, and the config's `runDataStore` isn't consulted. The folder is relative to the current directory. The store is also checked in preflight, and `thunderjar run` records where it is.

Postrun images are stored separately: in the local Docker, or the `imageStore` repository.

### Environment variables that affect a run

Variables are read from the shell that runs Thunderjar. "Names only" means Thunderjar passes the variable's name to Docker, and Docker reads the value from the host.

**Tuning the run**

| Variable | What | Default |
|---|---|---|
| `THUNDERJAR_CONCURRENCY` | Containers at once. Priority: `--concurrency`, then this, then `runtime.concurrency`. A whole number of at least 1. | the runtime's, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more postrun images than this are waiting to upload. At least 0. | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. At least 1. | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run goes before its other runs start. At least 0. | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print its start marker before the run is `crashed` (`failedToStart`). A positive number. | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | How long the secret search of a postrun image may take. A positive number. | 120 |
| `THUNDERJAR_DOCKER` | The executable used instead of `docker` on the host. Mainly for tests with a fake docker. A `runtime.command` replaces it for runtime commands. | `docker` |

An invalid value in a numeric setting is ignored, and the default is used.

**Credentials and data the config names**

| Variable | When it matters |
|---|---|
| The `urlEnv` variable (`THUNDERJAR_DB_URL` in the examples) | Postgres run data store. Required. |
| The `adminUrlEnv` variable (default `THUNDERJAR_DB_URL_ADMIN`) | Only `thunderjar db migrate`. |
| Each `build.secrets[].env` | Required, checked in preflight. Read by `docker build` as the secret, so it is never in an image layer. |
| A harness's `requiredEnv` | Required. The built-in harnesses need Claude Code: `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` (one of); Copilot: `COPILOT_GITHUB_TOKEN`; OpenCode: `OPENCODE_API_KEY`. With a `provider`, the provider's `apiKeyEnv` is used instead. An empty value counts as unset. Names only. |
| The test case's `secretEnv` | Required. Names only. The values are blanked in the postrun image and searched for in its files. |
| The test case's `env` | Not read from your shell. These are literal `NAME=value` pairs, passed to the container and kept in the postrun image. |
| `DOCKER_CONFIG`, `HOME` | Where your `docker login` credentials are found (`$DOCKER_CONFIG/config.json`, else `~/.docker/config.json`), when an `imageStore` is set. |

A harness `envRef(NAME)` option reads another variable inside the container when the run script runs, so that variable must also be passed, through `requiredEnv` or `secretEnv`.

**Logging, display and tracing**

| Variable | What | Default |
|---|---|---|
| `THUNDERJAR_LOG_FILE` | The diagnostic log path (`--log-file`). Empty means the default. | a new file in `.thunderjar/logs/` |
| `THUNDERJAR_LOG_LEVEL` | `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace` (`--log-level`). `-v` means `debug`. | `info` |
| `NO_COLOR`, `FORCE_COLOR`, `TERM` | Colour in the output. A non-empty `NO_COLOR` turns it off. A non-empty `FORCE_COLOR` other than `0` turns it on. Otherwise it is on for a terminal that isn't `TERM=dumb`. | by terminal |
| `HONEYCOMB_API_KEY` | Turns on tracing, sending spans to the Honeycomb dataset `thunderjar`. Without it, tracing does nothing. | off |
| `HONEYCOMB_API_ENDPOINT` | Where spans are sent. | `https://api.honeycomb.io` |
| `TMPDIR` | Where temporary folders go, such as the `docker cp` copies. | `/tmp` |

**Set by Thunderjar, not by you**

| Variable | Where |
|---|---|
| `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` | Given to `runtime.beforeExecution` and `afterExecution`. |
| `THUNDERJAR_SUBJECT` | Given to a `bunTestFile` measurement: the absolute path of the file under test. |
| `DOCKER_BUILDKIT=1` | Set for `docker build`. |

`THUNDERJAR_CAPTURE`, `THUNDERJAR_CAPTURE_STORE` and `THUNDERJAR_CAPTURE_LOG_LEVEL` belong to `thunderjar capture` and don't affect a run.
