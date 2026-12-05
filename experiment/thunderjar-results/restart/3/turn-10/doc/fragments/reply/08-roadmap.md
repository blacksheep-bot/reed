## Roadmap: what `project-md/roadmap.md` says is coming

The file is an informal wish list, not a schedule. Its emoji markers (‼️, 🍳, 👐, 😴, 🪖) are not explained in it, so priorities are not given here. Several items describe things the sections above show as already built. Treat the file as partly out of date.

### The `run` command

- `--max-cost`: stop starting iterations once a cost limit is spent.
- Rerun only the failed iterations of an execution.
- Show image build status in the progress table (issue 157).
- Run an arbitrary test case with the harness/model pairs given on the command line, e.g. `--harness-model="claude-code/haiku,opencode/haiku"`.
- A spend cap: stop an execution past a token cost limit.
- Graceful abort: after Ctrl+C, still save the images a run already had. Today a running agent's container is removed with no commit (see the Ctrl+C section).

### The rest of the CLI

- `checkout`: open a run's saved postrun image and SSH inside. Already built, per the sections above.
- `remeasure`: apply current measurements to past postrun images. Listed as "planned, not built", but it exists.
- `restore`: a run's end state as a local branch. Planned, and the file asks for a better name.
- Remove `--local`, and use an env var with several configurations instead.
- Purging: prerun and postrun images from the local and container store, and capture refs locally and remotely.
- Browser view: the agent's transcript, its code diff and its final output.

### Measurements

The file's list of new instruments:

- **Skill invoked**: detect that a skill was used. It needs per-harness configuration.
- **Tool call**: the same.
- **Conversation contains**: search the agent's session logs for given text.
- **Commits**: a helper that lists the commits for easy assessment. Example: a red-green TDD check that commit 1 touched only the test, and commit 2 touched only the code.

The first, second and fourth of these exist as `skillInvoked`, `toolCalled` and `commits`. Only the conversation search has no built-in instrument. `replyMatches` searches the reply, not the session logs.

Related plans:

- Helper functions for code states and prompt sets at a tag, branch or commit.
- Ship `codex`, `copilot` and `opencode` helpers like `claudeCode`. Reply and token-cost parsing for them lives in project files for now.
- MCP calls: a fake MCP server that records what was called.
- Guide on writing measurements: instrument, then metrics, then stat.
