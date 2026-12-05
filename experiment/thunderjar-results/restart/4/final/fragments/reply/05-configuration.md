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

### Environment variables

Thunderjar reads its settings from the environment of the shell that runs it. They are read once in `src/cli/index.ts`, and the table in `src/runNext/AGENTS.md` lists them. Examples are `THUNDERJAR_CONCURRENCY`, the upload and warm-up settings, and the logging variables.

### Source files

- `src/config/projectConfig.ts`: `loadProjectConfig`.
- `src/api/declarations.ts`: `declareConfig`, `sqliteStore`, `postgresStore`.
- `src/cli/dataDir.ts`: `openStore`.
- `src/cli/index.ts`: reads the environment variables.
- `src/execution/runtimeHooks.ts`: the runtime hooks.
- `src/config/requiredEnv.ts`: required env vars.
- `src/runNext/AGENTS.md`: the environment variable table.
- `src/services/RunDataStore/RunDataStore.ts` and `migrations.ts`: the store and `db migrate`.

### Not checked

I read the code but did not run it. I did not check what `thunderjar doctor` checks, or how `view` and `db` use their variables.
