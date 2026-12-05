#!/usr/bin/env bash
# Run Claude Code in a loop inside the tmux pane. Every reed reset exits Claude;
# this relaunches it with .reed/system-prompt.md (the document) as the system
# prompt and a priming prompt that warms the cache. A normal exit ends the loop.
# Extra arguments for claude go in REED_CLAUDE_ARGS (e.g. "--permission-mode acceptEdits").
cd "${1:-$PWD}"
export REED_LOOP=1
mkdir -p .reed
prime=()
while :; do
  rm -f .reed/restart
  if [ -f .reed/system-prompt.md ]; then
    claude $REED_CLAUDE_ARGS --system-prompt-file .reed/system-prompt.md "${prime[@]}"
  else
    claude $REED_CLAUDE_ARGS "${prime[@]}"
  fi
  [ -f .reed/restart ] || break
  prime=('reed: session ready. Reply "ack" only. Do nothing else.')
done
