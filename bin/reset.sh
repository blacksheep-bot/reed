#!/usr/bin/env bash
# Make Claude Code in the given tmux pane exit. bin/loop.sh then relaunches it
# with the freshly built system prompt and the priming prompt.
set -euo pipefail
PANE="${1:?pane}"
sleep "${REED_DELAY:-0.3}"
tmux send-keys -t "$PANE" C-u
tmux send-keys -t "$PANE" '/exit' Enter
