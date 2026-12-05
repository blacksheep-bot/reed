#!/usr/bin/env bash
# Clear Claude Code in the given tmux pane and send the priming prompt.
set -euo pipefail
PANE="${1:?pane}"
DELAY="${REED_DELAY:-0.3}"
sleep "$DELAY"
tmux send-keys -t "$PANE" C-u
tmux send-keys -t "$PANE" '/clear' Enter
sleep "$DELAY"
tmux send-keys -t "$PANE" 'reed: session ready. Reply "ack" only. Do nothing else.' Enter
