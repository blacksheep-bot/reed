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

### Environment variables

Thunderjar reads its own `THUNDERJAR_*` variables (concurrency, upload and warm-up limits, timeouts, log settings) in `src/cli/index.ts`. `src/runNext/AGENTS.md` lists the ones that affect a run. The config also names variables that you must set: a Postgres URL, a build secret's variable, a harness's `requiredEnv` and a test case's `secretEnv`.

**Source files:** `src/config/projectConfig.ts`, `src/api/declarations.ts`, `src/cli/dataDir.ts`, `src/cli/index.ts`, `src/cli/commands/db/db.ts`, `src/services/RunDataStore/RunDataStore.ts`, `src/runNext/AGENTS.md`.
