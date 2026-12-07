#!/usr/bin/env bash
# Run the chaos scenarios one after another (each under its own probe load)
# and print every chaos.md. Names are <PREFIX>-<scenario>.
#
#   PREFIX=P-C chaos/run-all.sh [scenario ...]
#
# Default order: the pod kills and the network drop first, the Postgres
# restart after them (it disturbs every component), then the rest.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PREFIX=${PREFIX:-C}
scenarios=("$@")
[ ${#scenarios[@]} -eq 0 ] && scenarios=(kill-turn-worker kill-control-worker network-drop pg-restart rolling-deploy cancel-cross-node timers wake-storm)
for s in "${scenarios[@]}"; do
  echo "[$(date -u +%H:%M:%S)] scenario $s → $PREFIX-$s"
  "$HERE/run.sh" "$s" "$PREFIX-$s" || echo "[$(date -u +%H:%M:%S)] scenario $s exited with $?"
  sleep 30 # let the previous probe's turns settle before the next action
done
echo "[$(date -u +%H:%M:%S)] all done"
