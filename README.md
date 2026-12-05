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

## Concept: notes voting (this branch)
After each real turn the Stop hook sends the agent back once to vote on the notes fragments it was given (`fragments/votes.json`, filename → true/false). A notes fragment with `REED_VOTE_THRESHOLD` (default 3) false votes in a row is deleted; a true vote resets its count. Reply fragments are never deleted automatically.

## Concept: prompt history as commits (this branch)
Each session folder is its own git repo. The Stop hook commits every turn; the commit message is the agent's one-line summary, then the user's prompt and the agent's full reply. The agent is told to read `git log` there when it needs to know what was asked before.
