## Remote runtimes: containers on another machine

A remote runtime is set by `runtime.command` in the config, for example `["docker", "--context", "cloud"]`. Thunderjar puts that command in front of every Docker subcommand it runs for the execution. The run steps stay the same. What changes is which machine each step runs on, and how images get there.

```mermaid
flowchart TD
  H["Host: thunderjar process"] -->|"beforeExecution hook"| RT["Runtime: remote Docker daemon"]
  H -->|"asks: is the image in the store?"| REG[("Image store")]
  RT -->|"pull, or build then push"| REG
  H -->|"docker run / cp / commit / kill"| RT
  RT -->|"push postrun image"| REG
  H -->|"records"| DB[("Run data store")]
```

### Two Docker handles

`cli/index.ts` builds two Docker services once. With no `runtime`, both are the local daemon.

- **Host Docker** is your machine's daemon. It is used for two registry questions only: `preflight` checks its `docker login` (`checkLogin`), and `ensureImages` asks whether the image store has a prerun image (`inRegistry`). The probe in `doctor` also builds and pushes on the local daemon.
- **Runtime Docker** is `createDockerService(command, { remote: true })`. Everything else goes through it: build, push, pull, `run`, `kill`, `cp`, `commit`, `rm`, the measurement containers and the secret search.

Thunderjar's own process stays on the host. It reads the container's files with `docker cp` through the runtime, and the run data store is written from the host.

### Where each step happens

1. **Hook.** `beforeExecution` runs on the host, once, with the execution ID, the concurrency and the number of containers. It is the place to start and size a cloud machine. `afterExecution` releases it, however the execution ended.
2. **Prerun images.** `ensureImages` asks the runtime what it already has, then decides for each image:
   - The runtime has it: nothing to do.
   - The image store has it, according to the host: the runtime pulls it.
   - Otherwise: the runtime builds it from the build context, which is sent to the daemon, and pushes it to the image store. The push also tags it with the stored name that its containers start from.
   - Build secrets and `ssh: true` are passed to that remote `docker build`.
3. **Run.** `docker run --pull missing` goes through the runtime. A remote runtime may pull an image it lacks. The local daemon is told `--pull never`, because its images are built there.
4. **Collect and commit.** `docker cp` and `docker commit` also go through the runtime, so the postrun image is on the remote machine.
5. **Upload.** The runtime pushes the postrun image to the image store. The host never holds it. This is why a `runtime` needs an `imageStore`: the store is how images get to and from the runtime.
6. **Measure and secret search.** The measurement container and the secret search start from the postrun image on the runtime. Each measurement call is one command in a single `docker run --interactive` shell session. A new `docker exec` for each call would cost a network round trip each time.

### What differs from a local run

- **The timeout starts at the marker.** The agent's timeout starts when `thunderjar: run script started` arrives. Pulling the image and starting a cloud machine are not counted. If the marker takes longer than 600 s (`THUNDERJAR_START_TIMEOUT_SECONDS`), the run is `notStarted`.
- **Registry login is on the runtime.** The runtime pulls and pushes by itself, so it must be logged in to the image store's registry. Thunderjar sends no credentials to it. `preflight` checks the host's `docker login`, not the runtime's. `thunderjar doctor` builds a tiny probe image on the host, pushes it, and pulls it through the runtime, to find a missing login before a run.
- **Concurrency is the runtime's.** `runtime.concurrency` sets how many containers run at once. `--concurrency` and `THUNDERJAR_CONCURRENCY` override it.
- **Disk is logged.** Before and after the runs, `runManifest` logs `docker system df` for the runtime, to the log file. It does this only when the runtime is not the host's daemon. Nothing else watches the remote disk.
- **Stragglers are cleaned up.** After a run that gave up before its container started, `removeContainersNamed` removes any container of this execution that the runtime created late.
- **Ctrl+C.** The run stops at once and removes the execution's containers on the runtime by name prefix. It then runs `afterExecution`.
- **Slow starts and stuck connections.** `docker kill` is tried up to 3 times. If the runtime can't be reached, the local `docker` process is killed so the run does not hang. A process such as the `ssh` that reaches the runtime can keep the output pipe open after the container ends, and Thunderjar does not wait on it.

### Source files

- `src/cli/index.ts`: builds the two Docker services.
- `src/services/Docker/Docker.ts`: `createDockerService` (with `remote: true`).
- `src/docker/docker.ts`: the Docker calls, `docker kill`, `docker cp`, `docker commit`.
- `src/docker/shellSession.ts`: the measurement shell session.
- `src/runNext/runCommand/runCommand.ts`: `preflight`, `checkLogin`.
- `src/runNext/ensureImages/ensureImages.ts`: `inRegistry` and the pull or build.
- `src/runNext/runManifest/runManifest.ts`: disk logging, late containers.
- `src/execution/runtimeHooks.ts`: `beforeExecution` and `afterExecution`.
- `src/execution/runtimeProbe.ts` and `src/cli/commands/doctor/`: the registry probe.
- `src/cli/HUMANS.md`: the stale `--local` mention.

### Not checked

I read the code and ran none of it, and I did not try a remote daemon. I did not read how `purge` and `remeasure` reach the runtime, or whether other commands use the host handle. `src/cli/HUMANS.md` still says a command given `--local` uses `hostDocker`, but no `--local` option exists in `src`, so I left it out.
