## Configuration: `thunderjar.config.ts` and run data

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

### Environment variables

Thunderjar reads its environment variables from the shell that runs it, mostly in `src/cli/index.ts`. They tune concurrency, timeouts, logging and tracing, and hold the credentials the config names.
