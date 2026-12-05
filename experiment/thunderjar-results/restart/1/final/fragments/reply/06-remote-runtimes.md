## Remote runtimes: when the containers aren't on your machine

A remote runtime is a `runtime: { command }` in `thunderjar.config.ts`, e.g. `["docker", "--context", "cloud"]`. Thunderjar itself still runs on your machine. It only changes which Docker daemon the commands go to. There is no separate remote mode: `run` sends each Docker command to the runtime.

### Two Docker services

`cli/index.ts` builds `hostDocker` (your `docker`, or `THUNDERJAR_DOCKER`) and `runtimeDocker` (the runtime's command, created with `remote: true`). Without a runtime they are the same service. The difference is the pull policy:

- A local service starts containers with `--pull never`.
- A remote one uses `--pull missing`, so the runtime fetches an image it lacks from the image store.

Only two things always use the host: `checkLogin` and `inRegistry`, which ask whether the registry has an image. Everything else goes to the runtime.

### Why an image store is required

The runtime can't see your local images, so it pulls from a registry. Config loading rejects a `runtime` with no `imageStore`. Your `docker login` must cover the registry, and the runtime must be able to reach it and log in to it too.

`thunderjar doctor` checks this before a long run. It builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime.

### What happens in a run

| Step | Where it happens |
|---|---|
| Resolve, plan, hash | Host. Nothing touches Docker. |
| `beforeExecution` hook | Host process, once. It gets `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` (the run count), so it can start and size the runtime. |
| Prerun images | Host asks the registry (`inRegistry`) and the runtime lists what it has (`imagesIn`). If the runtime has the image, nothing happens. If the registry has it, the runtime pulls it. Otherwise the runtime builds it, with the build context sent from the host and your build secrets and SSH agent, and pushes it. |
| Agent container | `docker run` on the runtime. `env` and `secretEnv` go by name, so values come from your shell and the Docker client sends them. The timeout starts at the start marker, so a slow remote start doesn't cost the agent time. A start-up wait of up to `THUNDERJAR_START_TIMEOUT_SECONDS` (default 600) is allowed. |
| Result files, commit, secret search | Runtime (`docker cp`, `docker commit`, a search container). Files are copied back to the host to be read. |
| Postrun upload | The runtime pushes the postrun image to the image store, in the background. The run's record names the pushed name, because the local name may exist only on a runtime that's gone. |
| Measuring | One container per run on the runtime, from the postrun image. A shell session in it carries every command over one connection. That avoids paying a remote round trip per command. |
| Disk | Before and after the execution, the runtime's Docker disk usage is written to the diagnostic log. Only for a runtime, never for local Docker. |
| Data store | Host writes to it. Run data never lives on the runtime. |
| `afterExecution` hook | Host, once, in `finally`, so it can release the runtime. A failure is reported but doesn't change the result. |

On Ctrl+C the runtime's containers whose names start with the execution's prefix are removed with `docker rm --force`, then `afterExecution` runs.

### After the run

The runtime may be gone, so the record's postrun image is the registry copy.

- `checkout` goes through the configured runtime, with `--pull missing`, so it can reach a postrun image on a remote host. With no runtime it uses the local Docker, also pulling a missing image.
- `remeasure` always uses the local Docker, not the runtime, with `--pull missing`. It pulls the postrun image from the image store when your daemon lacks it.

### Settings that matter

- `runtime.concurrency` sets how many containers run at once, unless `THUNDERJAR_CONCURRENCY` or `--concurrency` is given.
- Upload backlog and concurrency (`THUNDERJAR_UPLOAD_*`) matter more here, because every postrun image crosses the network.
- A runtime that kills a stuck `docker run` leaves its stderr open: output is read for at most 5 seconds more.

**Source files:** `src/services/Docker/Docker.ts`, `src/cli/index.ts`, `src/config/projectConfig.ts`, `src/execution/runtimeHooks.ts`, `src/execution/runtimeProbe.ts`, `src/execution/remeasure.ts`, `src/execution/checkout.ts`, `src/docker/docker.ts`, `src/runNext/ensureImages/ensureImages.ts`, `src/runNext/runManifest/runManifest.ts`, `src/runNext/uploadQueue/uploadQueue.ts`.
