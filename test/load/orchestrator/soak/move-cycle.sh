#!/usr/bin/env bash
# Phase B: roll a Postgres workspace back to Temporal and forward again under
# load, CYCLES times, each move recorded by soak/move.sh (engine.move
# occurrences; report with GROUP=move).
#
#   SOAK_RUN=soak-b CYCLES=2 HOLD=600 soak/move-cycle.sh <tenant-name|workspace-id>
#
# HOLD is the time (s) the workspace stays on each engine after the move
# settled, so the exerciser starts and finishes work on both sides.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
hold() { local end=$(( $(date +%s) + ${HOLD:-600} )); while [ "$(date +%s)" -lt "$end" ]; do sleep 30; done; }
tenant=${1:?usage: soak/move-cycle.sh <tenant-name|workspace-id>}
for i in $(seq 1 "${CYCLES:-2}"); do
  echo "[$(date -u +%T)] cycle $i/${CYCLES:-2}: $tenant -> temporal"
  "$HERE/move.sh" "$tenant" temporal
  hold
  echo "[$(date -u +%T)] cycle $i/${CYCLES:-2}: $tenant -> postgres"
  "$HERE/move.sh" "$tenant" postgres
  hold
done
