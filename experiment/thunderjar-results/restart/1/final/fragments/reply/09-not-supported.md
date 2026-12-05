## Not supported

- **Custom instruments:** only the built-in ones exist, with no plug-in route.
- **A `runner` in the config:** it is rejected. Use `runtime`.
- **A `runtime` without an `imageStore`:** config loading rejects it.
- **A separate remote mode:** there is none. `run` sends Docker commands to the runtime.
- **A graceful wind-down on Ctrl+C:** the first signal stops everything at once.
- **`--dry-run` with `--build-only`:** this is a `ConfigError`.
- **An `aggregate` field on a measurement:** it is rejected. Use `metrics` with a `stat`.
- **Stored metric scores:** only raw values are stored. Scores are computed when read.
