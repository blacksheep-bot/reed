## Remote runtimes: containers on another machine

A **runtime** is where containers run. By default it is your local Docker daemon. With a `runtime` in the config, Thunderjar still runs on your machine but sends its Docker commands for images and containers to the runtime.

### How it's wired

`src/cli/index.ts` builds two Docker services. Nothing else builds one.

| Service | Talks to | Used for |
| --- | --- | --- |
| `hostDocker` | `docker` (or `THUNDERJAR_DOCKER`) on your machine | The registry login check, and asking the registry whether an image exists |
| `runtimeDocker` | `runtime.command` put in front of each docker subcommand, e.g. `["docker", "--context", "cloud"]` | Building, pulling, pushing, running, committing, measuring and removing |

With no runtime, `runtimeDocker` is `hostDocker` itself. A remote runtime differs in one way: `docker run` may pull an image it lacks (`--pull missing`), which the local daemon never does (`--pull never`). The runtime's command is read from the config of the project you're in. If the config has no runtime, or doesn't load, the local daemon is used. Thunderjar never opens a connection itself, so SSH, a Docker context or a cloud CLI is whatever your command sets up.

### A run, step by step

1. **Preflight, on the host.** Your docker login for the image store's registry is checked locally. The runtime's own login is not checked, so a missing one shows up later as a pull error.
2. **`beforeExecution`.** Skipped for a dry run. The command runs once, before anything on the runtime. It is given `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` (one container per run). A non-zero exit stops the run.
3. **Prerun images.** The runtime is asked which images it already has, in the prerun repository and in the image store. For each distinct image:
   - already in the runtime: nothing to do.
   - else, if the host finds the image in the registry: the **runtime pulls it**.
   - else it is **built on the runtime**, with your build secrets and SSH agent if configured, then pushed from the runtime to the image store.
   - Your machine only sends the build context.
4. **Runs.** Containers start, are waited on, read from and committed on the runtime. Only small files come back: `run.json`, `result.json` and the stderr tail. The start timeout is 600 s by default (`THUNDERJAR_START_TIMEOUT_SECONDS`), because a remote runtime can be slow to start a container, for example while it pulls an image. The agent's timeout only counts from the container's start line.
5. **Postrun images.** They are pushed from the runtime to the image store, by the upload queue. The record stores the pushed reference, since the local name may exist only on a machine that is gone by then.
6. **Measures.** Measurement containers are started on the runtime from the postrun image. Each call goes through one shell session, so a remote runtime pays one round trip per command. The instruments' logic runs on your machine.
7. **`afterExecution`.** It runs whether the execution succeeded or failed, but not if `beforeExecution` failed. After Ctrl+C it runs once, after the execution's containers are removed.

When the runtime isn't the host, its Docker disk usage (`docker system df`) is written to the diagnostic log before and after the runs. A failure to read it is logged at debug level and ignored.

### What the config requires

A runtime needs an `imageStore`. The runtime gets its images from it and its postrun images go back to it, so the loader rejects a runtime without one. The runtime must be able to reach the registry and be logged in to it. `thunderjar doctor` checks this: it builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime.

### Other commands

- **`checkout`** goes through the configured runtime. It pulls the postrun image from the image store if the runtime doesn't have it, so you can open a run whose machine is gone.
- **`remeasure`** does not use the runtime. It starts its measurement containers on the local Docker daemon, which pulls the postrun image from the image store if it isn't local.
- **Ctrl+C** removes the execution's containers from the runtime by name prefix. Any started too late for that are removed when the execution ends.

**Source files:** `src/cli/index.ts`, `src/docker/docker.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/hooks/hooks.ts`, `src/execution/runtimeHooks.ts`, `src/execution/runtimeProbe.ts`, `src/execution/measurementContext.ts`, `src/execution/remeasure.ts`, `src/cli/commands/{checkout/checkout,doctor/doctor,remeasure/remeasure}.ts`.
