#!/usr/bin/env bash
# Phase B: move one soak workspace between orchestrator engines while the
# exerciser keeps running, and record the move in the soak ledger.
#
#   MOVE_CMD='...' ENGINE_SQL='...' soak/move.sh <tenant-name|workspace-id> <postgres|temporal>
#
# The per-workspace engine switch is not in the PR yet (17d7fec), so the switch
# itself is a parameter:
#   MOVE_CMD    shell command run with WS (workspace id) and ENGINE (target)
#               exported, e.g. an admin API call or an ops CLI once the PR has one.
#   ENGINE_SQL  read-only SQL against the app database returning the engine that
#               owns workspace $1 (the same value soak/deploy.sh passes to the
#               exerciser, which records the engine at the start and the end of
#               every occurrence; report with GROUP=move).
# The script records an "engine.move" occurrence: in-flight work in the
# workspace before the switch (running turns, open waits, pending human input,
# active schedules), the time until ENGINE_SQL reports the new engine, and the
# same counts after. Lost or double work caused by the move shows up in the
# ordinary per-type invariants of the occurrences that spanned it
# (soak/report.sh with GROUP=move: start engine > end engine).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
target_ws=${1:?usage: soak/move.sh <tenant-name|workspace-id> <postgres|temporal>}
ENGINE=${2:?target engine: postgres or temporal}
: "${MOVE_CMD:?MOVE_CMD is required: the per-workspace engine switch (not available in the PR yet)}"
: "${ENGINE_SQL:?ENGINE_SQL is required: SQL returning the engine of workspace \$1}"
WS=$(python3 -c 'import json,sys
for t in json.load(open(sys.argv[1])):
    if sys.argv[2] in (t["name"], t["workspaceId"]): print(t["workspaceId"]); break' "$HARNESS_STATE_DIR/tenants.json" "$target_ws")
[ -n "$WS" ] || { echo "unknown tenant $target_ws" >&2; exit 2; }
export WS ENGINE
sqlq() { psql_tools -d opengeni -X -At -v ON_ERROR_STOP=1 -c "set default_transaction_read_only = on; $1" | tail -1; }
engine_now() { sqlq "$(printf '%s' "$ENGINE_SQL" | sed "s/\\\$1/'$WS'/g")"; }
inflight() {
  sqlq "select json_build_object(
    'running_turns', (select count(*) from session_turns t join sessions s on s.id = t.session_id where s.workspace_id = '$WS' and t.status in ('queued','running')),
    'open_waits', (select count(*) from sessions s where s.workspace_id = '$WS' and s.status = 'waiting'),
    'pending_human_input', (select count(*) from session_human_input_requests h join sessions s on s.id = h.session_id where s.workspace_id = '$WS' and h.status = 'pending'),
    'active_schedules', (select count(*) from scheduled_tasks where workspace_id = '$WS' and status = 'active' and deleted_at is null))"
}
from=$(engine_now); before=$(inflight); t0=$(date +%s%3N)
log "move $WS: $from -> $ENGINE; in flight: $before"
bash -c "$MOVE_CMD"
deadline=$(( $(date +%s) + ${MOVE_TIMEOUT:-600} ))
while [ "$(engine_now)" != "$ENGINE" ]; do
  [ "$(date +%s)" -lt "$deadline" ] || { status=failed; break; }
  sleep 2
done
t1=$(date +%s%3N); after=$(inflight); status=${status:-completed}
id="${SOAK_RUN:-soak-a}-move-$WS-$t0"
psql_tools -d soak -X -q -v ON_ERROR_STOP=1 -c "insert into occurrences (id, run, type, ws, cohort, started_at, deadline_at, status, completed_at, latency_ms, engine, metrics, detail)
  values ('$id', '${SOAK_RUN:-soak-a}', 'engine.move', '$WS', '$ENGINE', to_timestamp($t0/1000.0), to_timestamp($t1/1000.0), '$status', now(), $((t1 - t0)), '$ENGINE',
    jsonb_build_object('switchMs', $((t1 - t0))), jsonb_build_object('from', '$from', 'to', '$ENGINE', 'before', '$before'::jsonb, 'after', '$after'::jsonb))"
log "move $WS -> $ENGINE $status in $((t1 - t0)) ms; in flight after: $after"
[ "$status" = completed ]
