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

### Environment variables

Thunderjar reads its settings (concurrency, upload limits, Docker command, log, colour, tracing) from the shell's environment when it starts. Credentials the config, harnesses and test case name are checked in preflight. They are found in `src/cli/index.ts`, `src/config/requiredEnv.ts` and `src/cli/dataDir.ts`.

**Source files:** `src/config/projectConfig.ts`, `src/cli/dataDir.ts`, `src/cli/index.ts`, `src/cli/program.ts`, `src/config/requiredEnv.ts`.
