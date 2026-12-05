## Remote runtimes: containers on another machine

A **runtime** is where containers run. By default it is your local Docker daemon. With a `runtime` in the config, Thunderjar still runs on your machine but sends every Docker command to the runtime. The point is capacity: a laptop can't run dozens of containers at once.

### How it's wired

`src/cli/index.ts` builds two Docker services. Nothing else builds one.

| Service | Talks to | Used for |
| --- | --- | --- |
| `hostDocker` | `docker` (or `THUNDERJAR_DOCKER`) on your machine | Registry login check, and asking the registry whether an image exists |
| `runtimeDocker` | `runtime.command` put in front of each docker subcommand, e.g. `["docker", "--context", "cloud"]` | Everything that touches images and containers |

With no runtime, `runtimeDocker` is `hostDocker` itself. A remote runtime differs in one way: `docker run` may pull an image it lacks, which the local daemon never does. The runtime's command is read from the config of the project you're in. Thunderjar never opens a connection itself, so SSH, a Docker context or a cloud CLI is whatever your command sets up.

### A run, step by step

1. **Preflight, on the host.** Your docker login for the image store's registry is checked locally. The runtime's own login is not checked, so a missing one shows up later as a pull error.
2. **`beforeExecution`.** The hook runs once, before anything on the runtime, so it can start and size the machine. It is told `THUNDERJAR_EXECUTION_ID`, `THUNDERJAR_CONCURRENCY` and `THUNDERJAR_CONTAINERS` (one container per run). A non-zero exit stops the run.
3. **Prerun images.** The runtime is asked which images it already has. For each missing one:
   - the host asks the registry whether the image is there. If so, the **runtime pulls it**.
   - if not, it is **built on the runtime**, with your build secrets and SSH agent, then pushed from the runtime to the image store.
   - Your machine only sends the build context. The image never passes through it.
4. **Runs.** Containers start, are waited on, read from and committed on the runtime. Only small files come back: `run.json`, `result.json` and the stderr tail. The start timeout is 600 s by default because a remote runtime can be slow to start, and the agent's timeout only starts counting once the container prints its start line.
5. **Postrun images.** They are pushed from the runtime to the image store, by the upload queue. The record stores the pushed reference, since the local name may exist only on a machine that is gone by then.
6. **Measures.** Measurement containers are started on the runtime from the postrun image. Each call goes through one shell session, so a remote runtime pays one round trip per command, not one container per command. The instruments' logic still runs on your machine.
7. **`afterExecution`.** It runs whether the execution succeeded or failed, but not if `beforeExecution` failed. After Ctrl+C it also runs, once, after the execution's containers are removed.

During the run, the runtime's Docker disk usage is logged before and after, only when the runtime isn't the host.

### What the config requires

A runtime needs an `imageStore`. The runtime gets its images from it and its postrun images go back to it, so the loader rejects a runtime without one. The runtime must be able to reach the registry and be logged in to it. `thunderjar doctor` checks this: it builds a tiny probe image locally, pushes it to the image store, and pulls it through the runtime.

### Other commands

`remeasure` and `checkout` also go through the runtime. The postrun image is pulled from the image store if the runtime doesn't have it, which is how you can open or re-score a run whose machine is gone. Ctrl+C removes the execution's containers from the runtime by name prefix. Any started too late for that are removed when the execution ends.
