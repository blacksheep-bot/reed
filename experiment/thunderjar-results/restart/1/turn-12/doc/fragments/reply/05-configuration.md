## Configuration: the config file, run data, environment variables

### `.thunderjar/thunderjar.config.ts`

It default-exports `declareConfig({...})` and is loaded by `loadProjectConfig` (`src/config/projectConfig.ts`) during `resolveTestCase`. Any problem fails the run before anything is built. The file is TypeScript, so it can read `Bun.env` itself to pick between setups.

```ts
export default declareConfig({
  imageStore: null,
  runDataStore: sqliteStore({ path: "./.thunderjar/.data/runs.sqlite" }),
});
```

| Field | Required | Meaning | Default |
|---|---|---|---|
| `imageStore` | yes | `{ repository, deleteCommand? }`, or `null`. With a repository, prerun and postrun images are pushed to it, using your `docker login`. `null` keeps images in the local Docker daemon. `repository` is a Docker name without a tag, e.g. `ghcr.io/acme/thunderjar-images`. `deleteCommand` is a command `purge image` runs for a registry that refuses the standard delete. | none |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below. | none |
| `runtime` | no | Where containers run and images build instead of the local daemon: `{ command, concurrency?, beforeExecution?, afterExecution? }`. `command` is a docker-compatible CLI, e.g. `["docker", "--context", "cloud"]`. It needs an `imageStore`, because the runtime pulls images from it. The hooks run once per execution, and get `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` and `THUNDERJAR_EXECUTION_ID`. `beforeRun` and `afterRun` are deprecated names. `runner` is rejected. | local Docker, concurrency 1 |
| `build` | no | `{ secrets?: [{ id, env }], ssh?, concurrency? }`. Each secret is passed as `docker build --secret id=<id>,env=<env>`, so a fragment can use it at build time without it entering a layer. `ssh: true` passes the host's SSH agent. `concurrency` is how many images build at once. | no secrets, no SSH, 1 |

### Where run data is stored

`openStore` (`src/cli/dataDir.ts`) picks the store in this order:

1. **`--data-dir <dir>`**: a SQLite file `runs.sqlite` in that folder, ignoring the config.
2. **`sqliteStore({ path })`**: a file. A relative path is resolved against the project folder, the one holding `.thunderjar/`, not against where you ran the command. The template's path is `./.thunderjar/.data/runs.sqlite`. SQLite creates its own tables.
3. **`postgresStore({ urlEnv })`**: a shared database. The connection URL is read from the variable named by `urlEnv`. If it's unset, the command fails with a message, and suggests `--data-dir`.
   - `schema` defaults to `thunderjar`.
   - `thunderjar db migrate` (alias `db setup`) creates the schema and tables. It uses the URL in `adminUrlEnv`, default `THUNDERJAR_DB_URL_ADMIN`. The `urlEnv` URL then only needs to select, insert and update.

The store opens lazily, so commands that don't touch run data don't need the URL. Postrun images are stored separately, in the Docker daemon, or in the `imageStore`.

Other files go under `.thunderjar/`: the diagnostic log, by default `.thunderjar/logs/<time>-<command>.log`.

### Environment variables that affect a run

Values come from the shell that runs `thunderjar`. An empty value counts as unset for the credential checks.

| Variable | Read by | Effect |
|---|---|---|
| `THUNDERJAR_DOCKER` | start-up | The docker executable for the host. Default `docker`. A config `runtime.command` replaces it for building and running containers. |
| `THUNDERJAR_CONCURRENCY` | start-up | How many containers run at once. A whole number, 1 or more. The `--concurrency` flag wins over it, and it wins over `runtime.concurrency`. Default 1. |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | start-up | How many postrun uploads may be waiting before new runs wait. A whole number, 0 or more. Default 4. |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | start-up | How many postrun images upload at once. 1 or more. Default 2. |
| `THUNDERJAR_CACHE_WARMUP_MS` | start-up | How long a permutation's first run goes alone, so it writes the prompt cache. 0 or more. Default 5000. |
| `THUNDERJAR_LOG_FILE` | `--log-file` | Where the diagnostic log goes. An empty value means the default. |
| `THUNDERJAR_LOG_LEVEL` | `--log-level` | `silent`, `fatal`, `error`, `warn`, `info`, `debug` or `trace`. |
| `HONEYCOMB_API_KEY` | start-up | Turns tracing on, sending spans to the Honeycomb dataset `thunderjar`. Without it, tracing is off. |
| `HONEYCOMB_API_ENDPOINT` | start-up | Replaces `https://api.honeycomb.io`. |
| `NO_COLOR` / `FORCE_COLOR` | displayer | Non-empty `NO_COLOR` turns colour off. Non-empty `FORCE_COLOR` other than `0` turns it on. Otherwise colour is on for a terminal, unless `TERM=dumb`. |
| The variable named by `postgresStore`'s `urlEnv` | store | The Postgres URL. Required when the config uses Postgres and `--data-dir` isn't given. |
| The variable named by `adminUrlEnv` | `db migrate` | Default `THUNDERJAR_DB_URL_ADMIN`. Not read by `run`. |
| Each `build.secrets[].env` | preflight | Must be set, or `run` stops before building. Passed to `docker build` as a secret. |
| Each harness's `requiredEnv` | preflight | Must be set, or `run` stops. A `{ oneOf: [...] }` entry needs any one, and only the first set one reaches the container. Passed by name (`-e NAME`). For example `OPENROUTER_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` for `claudeCode()`. |
| Each test case `secretEnv` name | preflight | Must be set. Passed by name to the agent's container and to measurement containers. |
| A test case's `env` | the test case | Not read from the shell. Its values are written in the test case and passed to the container. |

Notes:
- After a run, the postrun image is searched for the values of the variables the agent was given. Only the names and paths of matches are recorded.
- The `docker` process inherits the environment, so Docker's own variables such as `DOCKER_HOST` or `DOCKER_CONTEXT` presumably apply too. I didn't check this.
- Not covered: `THUNDERJAR_CAPTURE*`, which only affects `thunderjar capture`, `SUPABASE_*` for `view`, and test-only switches such as `THUNDERJAR_DOCKER_TESTS`. This repo's own config also reads `THUNDERJAR_REMOTE`, `THUNDERJAR_RUN_DATA` and `THUNDERJAR_IMAGE_REPOSITORY`. Those belong to that file, not to Thunderjar.
