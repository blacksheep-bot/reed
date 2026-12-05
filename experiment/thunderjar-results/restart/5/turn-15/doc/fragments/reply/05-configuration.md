## Configuration: `thunderjar.config.ts`, run data, environment variables

### What goes in `thunderjar.config.ts`

The file is `.thunderjar/thunderjar.config.ts`. It default-exports `declareConfig({...})`. `loadProjectConfig` (`src/config/projectConfig.ts`) loads it, and every problem is reported together as a `ConfigError`.

```ts
export default declareConfig({
  imageStore: { repository: "ghcr.io/acme/thunderjar-images" },
  runDataStore: postgresStore({ urlEnv: "THUNDERJAR_DB_URL" }),
  build: { secrets: [{ id: "npm", env: "NPM_TOKEN" }], ssh: true, concurrency: 2 },
  runtime: { command: ["docker", "--context", "cloud"], concurrency: 4 },
});
```

| Field | Required | What it sets | Default |
| --- | --- | --- | --- |
| `imageStore` | yes | `{ repository, deleteCommand? }`, a registry repository without a tag. Prerun and postrun images are pushed to it, using your `docker login`. `null` keeps images in the local Docker daemon, with no push and no login. `deleteCommand` is run by `purge image` for a registry that refuses the standard delete. It gets the image reference as its last argument | none |
| `runDataStore` | yes | `sqliteStore({ path })` or `postgresStore({ urlEnv, schema?, adminUrlEnv? })`. See below | none |
| `build` | no | What prerun builds get. `secrets`: a list of `{ id, env }`, each passed as `docker build --secret id=<id>,env=<env>`. `ssh: true` passes your SSH agent. `concurrency`: how many images build at once | no secrets, no SSH, 1 |
| `runtime` | no | Where `run` builds and runs, instead of the local daemon. `command` is put in front of each `docker` subcommand, e.g. `["docker", "--context", "cloud"]`. `concurrency` is how many containers run at once. `beforeExecution` and `afterExecution` are commands run once per execution | the local Docker daemon, concurrency 1 |

Rules the loader enforces:

- `repository` must be a valid Docker repository name.
- `concurrency` must be a whole number of 1 or more.
- A secret `id` must be unique. Its `env` must be a valid variable name.
- A `runtime` needs an `imageStore`, because the runtime pulls images from it.
- Give a hook as `beforeExecution` or its old name `beforeRun`, not both. `afterExecution` and `afterRun` work the same way. The old names still load, with a deprecation warning.
- `beforeExecution` runs before anything runs on the runtime. If it exits non-zero, nothing runs. `afterExecution` runs when the execution ends, and not if `beforeExecution` failed. A dry run runs neither. Both get `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` (the number of runs, counting every iteration of every permutation).
- Build secrets are checked before a run starts: an unset or empty variable stops `run`. The secret values are never in an image layer, the run data or a hash.

### Where run data is stored

`openStore` (`src/cli/dataDir.ts`) picks the store, in this order:

1. `--data-dir <dir>`: the SQLite file `runs.sqlite` in that directory, resolved against the current directory. The config is not read.
2. `runDataStore` in the config:
   - **`sqliteStore({ path })`.** A local file, relative to the project folder (the one holding `.thunderjar/`) unless absolute. `thunderjar init` writes `./.thunderjar/.data/runs.sqlite` and gitignores it.
   - **`postgresStore({ urlEnv })`.** A shared database. The connection URL is in the environment variable `urlEnv` names, so no credential is in the config. If it is unset, the command fails and suggests `--data-dir`. Tables are in `schema`, default `thunderjar`. `thunderjar db migrate` creates or updates them, using the URL in `adminUrlEnv`, default `THUNDERJAR_DB_URL_ADMIN`. The `urlEnv` URL only needs to select, insert and update.

The store holds the execution record and one container-run record per run. `run` checks that it is usable before any agent runs.

Other files: the diagnostic log goes to `.thunderjar/logs/<start time>-<command>.log`, unless `--log-file` is given. Outside a project there is no log without `--log-file`.

### Environment variables that affect a run

Thunderjar reads these from its own environment, the shell that runs it. "Not checked" means I did not trace its use beyond the line that reads it.

**Thunderjar's settings**

| Variable | Effect | Default |
| --- | --- | --- |
| `THUNDERJAR_CONCURRENCY` | Containers at once. `--concurrency` wins over it. It wins over `runtime.concurrency`. Ignored unless a whole number of 1 or more | the runtime's, or 1 |
| `THUNDERJAR_UPLOAD_BACKLOG_CAP` | New runs wait while more postrun images than this wait to upload. A whole number of 0 or more | 4 |
| `THUNDERJAR_UPLOAD_CONCURRENCY` | Postrun images pushed at once. A whole number of 1 or more | 2 |
| `THUNDERJAR_CACHE_WARMUP_MS` | How long a permutation's first run has before its other iterations start. A whole number of 0 or more. The test harness sets 0 | 5000 |
| `THUNDERJAR_START_TIMEOUT_SECONDS` | How long a container may take to print its start line before it is `notStarted`. It is not the agent's time. It is not counted in `timeoutSeconds` | 600 |
| `THUNDERJAR_SECRET_SEARCH_TIMEOUT_SECONDS` | How long the postrun secret search may take before it is recorded as `secretSearchFailed` | 120 |
| `THUNDERJAR_DOCKER` | The executable used in place of `docker` on the host. Tests point it at a fake. A `runtime.command` replaces it for runtime commands | `docker` |
| `THUNDERJAR_LOG_FILE` | Same as `--log-file`. Empty means no file | `.thunderjar/logs/` |
| `THUNDERJAR_LOG_LEVEL` | Same as `--log-level` | not checked |
| `DOCKER_CONFIG` | Where Thunderjar looks for your `docker login` credentials, in `config.json` | `~/.docker` |
| `TMPDIR` | Where build and probe contexts and `docker cp` scratch folders are made | `/tmp` |
| `NO_COLOR`, `FORCE_COLOR`, `TERM` | Colour in the live output. A non-empty `NO_COLOR` turns it off. A non-empty `FORCE_COLOR` other than `0` turns it on. Otherwise it is on for a terminal unless `TERM=dumb` | by terminal |
| `HONEYCOMB_API_KEY` | Turns on tracing. Spans are sent to the Honeycomb dataset `thunderjar` | tracing off |
| `HONEYCOMB_API_ENDPOINT` | Where spans are sent | not checked |

**Variables whose names the config or a declaration gives**

Each must be set in the shell that runs Thunderjar. An empty value counts as unset.

| Source | Variable | Checked | Passed to |
| --- | --- | --- | --- |
| `postgresStore({ urlEnv })` | the name you give | when the store is opened | Thunderjar only |
| `postgresStore({ adminUrlEnv })` | the name you give, default `THUNDERJAR_DB_URL_ADMIN` | by `db migrate` | Thunderjar only |
| `build.secrets[].env` | the name you give | before any build | `docker build --secret`, as a build secret |
| Harness `requiredEnv` | e.g. `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN`. Claude Code defaults to one of `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. A `oneOf` entry passes the first one that is set | before any build | the agent container, by name. Scrubbed from the postrun image |
| Test case `secretEnv` | the names you give | before any build | the agent container, by name. Scrubbed from the postrun image. Measurement containers get them too |
| Test case `env` | not read from your shell: you give the values | not applicable | the agent container, with values. Recorded, and kept in the postrun image |

Harness `requiredEnv` and `secretEnv` values are searched for in the postrun image's files after the commit.

**Variables Thunderjar sets**

| Variable | Where | Value |
| --- | --- | --- |
| `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY`, `THUNDERJAR_CONTAINERS` | `beforeExecution` and `afterExecution` commands | the execution's ID, concurrency and run count |
| `THUNDERJAR_SUBJECT` | a `bunTestFile` measurement's test | absolute path of the file under test |

Not part of a run: `SUPABASE_URL` and `SUPABASE_ANON_KEY` (read by `view`), and the `THUNDERJAR_CAPTURE*` variables (session capture). `THUNDERJAR_POSTGRES_URL` is only used by Thunderjar's own tests.
