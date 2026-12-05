## Not supported

- **Graceful wind-down or a second Ctrl+C stage:** the first Ctrl+C or SIGTERM quits at once. A second signal changes nothing.
- **Remeasuring on a remote runtime:** `remeasure` uses the local Docker daemon, not `runtime`.
- **The `runner` config option:** it is an error. Use `runtime`.
- **A separate registry service:** registry calls are `DockerService` methods.
- **Planned features:** the roadmap is not covered. The document describes only what exists.
