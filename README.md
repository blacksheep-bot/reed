# blacksheep-bot — `reed`

Claude Code answers in a living `reply.md` and resets to a fresh, primed session after every reply.
Built from the spec "Living Reply Doc: tmux reset wrapper for Claude Code".

## Use
In any project:
```bash
bunx github:blacksheep-bot/reed init   # installs hooks into .claude/ (merges settings.json)
bunx github:blacksheep-bot/reed        # tmux session "reed" running claude here
```
Or, inside this repo: `bin/reed`.
Then `/reed-new <name>`, open `project-md/sessions/<name>/reply.md` in a markdown preview, and prompt away.
`/reed-switch <name>` changes session. `/reed-fork <name> <instructions>` starts a new session from the current one: the agent writes a brand new `reply.md` for your instructions and carries over only the relevant notes, then reed resets into the new session. Its replies are saved in the new session's `replies/`.

## Pieces
- `.claude/settings.json` — UserPromptSubmit, Stop, SessionStart hooks + status line (needs `bun`).
- `src/hooks/*` — hook logic; state in `.reed/state.json` (gitignored), log in `.reed/reed.log`.
- `<session>/replies/` — every agent reply (with its prompt) is saved here by the Stop hook as `<timestamp>.md`, so you can see what is happening.
- `bin/reset.sh` — `C-u`, `/clear`, priming prompt via `tmux send-keys`. Tune delay with `REED_DELAY`.
- `.reed-rc.ts` — `sessionsRoot`.

## Still to verify against a real Claude Code (from the spec)
- Stop/SessionStart fire after a tmux-sent `/clear`; SessionStart `source: clear` context survives into priming.
- UserPromptSubmit sees slash commands (stub files in `.claude/commands/` are the fallback).
- Prompts sent during priming are queued; cache hits after priming (`cache_read_input_tokens`).

## Concept: restart per turn (this branch)
The reset no longer sends `/clear`. `bin/loop.sh` runs Claude Code in a loop; after each reply the Stop hook builds `.reed/system-prompt.md` (instructions plus every fragment) and makes Claude exit, and the loop relaunches it with `--system-prompt-file` and the priming prompt.

- The document is in the system prompt, so there is no 10,000-character hook limit and it can be cached across processes.
- Fragments unchanged for `REED_COLD_AFTER` turns (default 3) go above a `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` line, which Claude Code gives its own cache breakpoint. That part is a cache hit in the next process while it stays byte-identical. It is rebuilt when one of its fragments changes or the part below the line exceeds `REED_HOT_FRACTION` (default 0.5) of the document.
- This replaces Claude Code's default system prompt with reed's own short one (the boundary line only works that way).
- Headless use: `claude -p --system-prompt-file .reed/system-prompt.md "<prompt>"` per turn.
- `REED_CLAUDE_ARGS` passes extra arguments to claude, e.g. `--permission-mode acceptEdits`.
