## Roadmap: what is planned for `run`, the CLI and measurements

This comes from `project-md/roadmap.md`. It is a planning list, not a record of what is built. Some items may already exist. For example, the Ctrl+C section above shows that part of "graceful run abort" is done, and `remeasure` is described there as existing although the roadmap calls it "planned, not built". The file marks items with emoji (‼️, 🍳, 😴, 👐, 🪖) and does not say what they mean, so they are left out here.

### The `run` command

- **Show image build status in the table.** This is GitHub issue 157.
- **`--max-cost`.** It would stop starting new iterations once a cost has been spent.
- **Rerun only the failed iterations** of an execution.
- **Spend cap.** Stop an execution once it passes a token cost limit. This is listed under general functionality, and is close to `--max-cost`.
- **Graceful abort.** If a run is stopped with Ctrl+C, it should still save the images it already had.
- **Arbitrary test case runs.** For example `thunderjar run the-test-case --harness-model="claude-code/haiku,opencode/haiku"`, which overrides the test case's models from the command line.
- **Remove `--local`.** Use an environment variable with several configurations instead.
- **Network policy** for run containers.
- **MCP calls.** A fake MCP server that records what was called and with what.

### Remote runs

These also affect `run`.

- **Faster pushing.** Pushing postrun images often becomes the bottleneck.
- **A schedule built from the manifest.** The permutation list becomes a manifest that decides when things run, so that not all postrun images push at once.
- **Use subscriptions** to do runs.
- **Batch runs.** Schedule several test cases in one big batch.

### The rest of the CLI

- **`checkout`.** For a given run, take the saved postrun image, run it and SSH inside, to investigate.
- **`remeasure`.** Apply the current measurements to past postrun images. The roadmap says "planned, not built".
- **`restore`.** Give a run's end state as a local branch. It is also "planned, not built", and the file asks for a better name.
- **Purging.** Remove prerun and postrun images from the local and container stores, and capture refs from local and remote.
- **Browser view.** Show the agent's transcript, its code diff and its final output.

### Measurements

- **Instruments.**
  - **Skill invoked.** It detects whether a skill was invoked and needs configuration for each harness.
  - **Tool call.** The same, for tool calls.
  - **Conversation contains.** Search the agent's session logs for certain text.
  - **Commits.** A helper that lists a run's commits so each can be checked. For example, a red-green TDD check could require that commit 1 touched only the test and commit 2 touched only the source file.
- **Docs.** A guide on writing measurements (instrument, then metrics, then stat) is marked as wanted.
- **Related helpers.** `codeStateAtTagOrBranch`, `codeStateAtCommit`, `promptSetAtTagOrBranch` and `promptSetAtCommit`. Also shipping `codex`, `copilot` and `opencode` harness helpers like `claudeCode`, since their reply and token cost parsing now lives in project files.

### Not checked

I read only `project-md/roadmap.md`. I did not check which items already exist in the code. Several of the measurement instruments listed as future work (`skillInvoked`, `toolCalled`, `commits`) are in the built-in list in the measurements section above, so that part of the file is out of date. I did not find a legend for the emoji.
