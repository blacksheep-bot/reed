## Not supported

- **Codex as a built-in harness.** `src/helpers/harness` has only `claudeCode`, `copilot` and `opencode`. Codex support was dropped (CHANGELOG 28142a6). You can still declare one yourself with `declareHarness`.
- **Runner mode.** The remote-runtime code has no such mode. A remote runtime is only `runtime.command`.
- **`--local`.** The `run` command has no such flag. `imageStore: null` keeps images in the local Docker daemon.
