## Roadmap: what is coming

Source: `project-md/roadmap.md`. It is a loose to-do list, not a committed plan. Items carry emoji markers (‼️, 🍳, 😴, 👐, 🪖) that the file doesn't explain, so I haven't tried to read priority from them. Some items may already be built (see the note under measurements).

### The `run` command

- `--max-cost`: stop starting iterations once a cost is spent.
- Rerun only the failed iterations of an execution.
- Show image build status in the progress table (issue 157).
- Graceful abort: on Ctrl+C, still save the images a run already had. Section 7 describes today's behaviour, where runs are abandoned and no image is kept.
- An execution-wide spend cap on token cost.
- Arbitrary runs without a test case file, for example `thunderjar run the-test-case --harness-model="claude-code/haiku,opencode/haiku"`.
- Batch runs: schedule several test cases in one go.
- Remote runs:
  - Pushing often becomes the bottleneck. The idea is a manifest that decides when each run and push happens, so postrun images don't all push at once.
  - Using subscriptions to do runs.
- A network policy for run containers.
- A fake MCP server that records what was called.
- Task `dependsOn` code states: reject test cases that pair it with any other.

### The CLI

- `checkout`: for a run, start its saved postrun image and SSH inside, to investigate.
- `remeasure`: apply current measurements to past postrun images. The roadmap says "planned, not built".
- `restore`: a run's end state as a local branch. The roadmap also asks for a better name.
- Purging prerun and postrun images from the local and container store, and capture refs from local and remote.
- Remove `--local`, and use an environment variable with several configurations instead.
- Browser view: the agent's transcript, code diff and final output.
- Skills: `tj-interpret-results`, `tj-iterate`, `tj-remote-setup`.
- Helpers: `codeStateAtCommit`, `codeStateAtTagOrBranch`, `promptSetAtCommit`, `promptSetAtTagOrBranch`. Also ship `codex`, `copilot` and `opencode` helpers like `claudeCode`, because their reply and token-cost parsing lives in project files now.

### Measurements

The roadmap's section is "Measurement instruments". It lists four ideas:

- **Skill invoked.** Detect whether a skill was invoked. It needs per-harness configuration.
- **Tool call.** The same, for tool calls.
- **Conversation contains.** Search the agent's session logs for certain text.
- **Commits.** A helper that lists the commits so each can be assessed. For a red-green TDD check, commit 1 should be red and touch only the test, and commit 2 green and touch only the code.

The roadmap also wants a guide page on writing measurements (instrument, then metrics, then stat).

Note: section 4 lists `skillInvoked`, `toolCalled` and `commits` as built-in instruments, so those roadmap entries look partly done or out of date. I didn't check the instrument code to settle it.
