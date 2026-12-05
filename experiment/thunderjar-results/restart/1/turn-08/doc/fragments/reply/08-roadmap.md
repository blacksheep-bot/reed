## Roadmap: what's planned for `run`, the CLI and measurements

From `project-md/roadmap.md`. It's a loose to-do list, and the emoji markers (‼️, 🍳, 😴, 👐, 🪖) aren't explained in it, so I haven't read priority into them. Some items look out of date against the code I read in the sections above. Those are marked.

### `run`

- `--max-cost`: stop starting iterations once a set amount is spent.
- Rerun only the failed iterations of an execution.
- Show image build status in the table (issue #157).
- Arbitrary runs from the command line, e.g. `thunderjar run the-test-case --harness-model="claude-code/haiku,opencode/haiku"`.
- A spend cap for a whole execution, by token cost.
- Graceful abort. After Ctrl+C a run should still save the images it already had. Section "Pressing Ctrl+C" describes today's behaviour: runs that haven't been committed are abandoned and have no image.
- Remote runs:
  - Faster pushing, which is often the bottleneck. The idea is a manifest that decides when each run happens, so not every postrun image pushes at once.
  - Using subscriptions to do runs.
  - Batch runs: several test cases in one go.

### Rest of the CLI

- Remove `--local`, and use an env var with several configurations instead.
- Purging prerun and postrun images from the local and container stores, and capture refs from local and remote.
- `checkout`: start a run's saved postrun image and get inside it. The roadmap lists it without a status, but it exists (see "Remote runtimes").
- `remeasure`: apply current measurements to past postrun images. The roadmap says "planned, not built", but it exists in the code I read (section "Measurements").
- `restore`: a run's end state as a local branch. Planned, and the roadmap wants a better name.

### Measurements

- Instruments planned:
  - Skill invoked, with per-harness configuration.
  - Tool call, the same way.
  - Conversation contains: search the agent's session logs for text.
  - Commits: a helper that lists the commits so each can be checked. The example is a red-green TDD check: commit 1 is red and only touches the test, commit 2 is green and only touches the code.
- Of these, `skillInvoked`, `toolCalled` and `commits` are already in the instrument list I read. Only "conversation contains" has no matching instrument. I didn't check how complete the built ones are.
- Related: a fake MCP server that records the calls made to it, so MCP calls can be measured.
- Docs to write: a guide to writing measurements (instrument, then metrics, then stat).

### Not in the three areas

The roadmap also covers docs (a README and getting started), skills such as `tj-interpret-results`, `tj-iterate` and `tj-remote-setup`, helper functions like `codeStateAtCommit`, real agent tests for Codex, Copilot and OpenCode, a browser view, and a network policy for run containers.
