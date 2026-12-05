## Remote runtimes: containers that aren't on your machine

The code is `src/cli/index.ts` (the two Docker services), `src/docker/docker.ts` (`DockerRuntime`), `src/docker/shellSession.ts`, `src/execution/{runtimeHooks,runtimeProbe}.ts` and `src/runNext/{ensureImages,runManifest}`. The project's own example is `.thunderjar/fly-client/` with the remote branch of `.thunderjar/thunderjar.config.ts`.

### What makes a runtime remote

Set `runtime.command` in the config, such as `["docker", "--context", "cloud"]`. Thunderjar puts that prefix in front of every `docker` subcommand it sends to the runtime. It has no other idea of "remote": the command could reach a cloud machine over SSH, or a script that starts one first. A runtime needs an `imageStore` (`null` is a config error), because the remote daemon can't see your local images. The command is read from the config at startup, so it applies to every command that uses the runtime.

`src/cli/index.ts` builds two Docker services:

| Service | Reaches | Used for |
|---|---|---|
| `hostDocker` | Your own `docker` (`THUNDERJAR_DOCKER`) | `docker login` check and "is this image in the registry?" |
| `runtimeDocker` | The runtime's command. With no `runtime`, it is the same object as `hostDocker`. | Everything else: build, pull, push, `run`, `cp`, `commit`, measurement containers, cleanup |

### How a run differs

The steps are those in sections 1 to 4. These are the differences.

- **Preflight.** Still on your machine: `docker login` for the registry, build secrets and the run data store. It doesn't contact the runtime. `thunderjar doctor` does: it builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime. Run it first.
- **Hooks.** `beforeExecution` runs before images are made, and `afterExecution` after the run. Each is given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS`, so a hook can start a machine and size it for the run. A hook that fails stops the run.
- **Prerun images.** The host asks the registry whether the image is there. Then the runtime does the work:
  - Already on the runtime: nothing.
  - In the registry: the runtime pulls it.
  - Otherwise: the runtime builds it, from a build context made on your machine and sent to it, and pushes it to the store.
- **Starting a container.** `docker run` is given `--pull missing`, so the runtime fetches an image it lacks. A local daemon never pulls. The start timeout is long (600 s) because a remote runtime can be slow to start.
- **Collecting, committing, secret search.** All run on the runtime. `docker cp` copies the three files back to your machine's temporary folder. The commit and the secret search happen next to the container, so secret values don't travel.
- **Postrun images.** Pushed to the image store from the runtime, not from your machine. The stored image name is the pushed one, because the local name may exist only on a runtime that's gone.
- **Measurements.** Each measurement container starts on the runtime. A `docker exec` can cost several round trips (about 1.8 s on Fly, in the code's comment), so every context call goes through one shell session per container: a single `docker run --interactive` that reads commands from stdin. This is why the measurements of one run share one container and run in sequence.
- **Disk.** Before and after the execution it logs the runtime's Docker disk use, only when the runtime isn't your machine.
- **Run data.** Stays where `runDataStore` says. The records are written from your machine, so a remote run needs a store that machine can reach. Postgres is the usual choice if several machines record.
- **Ctrl+C and cleanup.** Containers are removed by name prefix through the runtime. A container that started too late to be removed with its run (after a start timeout) is removed at the end.

### Example: the Fly setup in this repo

With `THUNDERJAR_REMOTE=1`, the config sets `imageStore` to a ghcr repository, `runDataStore` to Postgres (`THUNDERJAR_RUN_DATA=sqlite` keeps the local SQLite file instead) and `runtime.command` to `bun ./.thunderjar/fly-client/index.ts docker`. Container concurrency and build concurrency are both `FLYIO_INSTANCE_SIZE` (default 16) times `CONCURRENCY_RATIO` (default 2). The config sets no hooks: the client starts the machine itself. The fly client:

- Creates or starts the Fly machine when a `docker` command arrives.
- Forwards each command to the machine's daemon over one shared SSH connection, passing stdin, output and the exit code through.
- Adds `--network host` to `build`.
- Resets a timer when each command ends. A detached `watch` process stops the machine after `FLY_SLEEP_MINUTES` of idle and destroys it after `FLY_DESTROY_MINUTES`. Idle means no running containers and no `docker` command in flight.

Thunderjar knows nothing of Fly. It only runs the command. Setting up a different cloud means a different `command` and, if needed, hooks.
