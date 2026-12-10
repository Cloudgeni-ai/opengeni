#!/usr/bin/env bash
# Phase B: move one soak workspace between orchestrator engines while the
# exerciser keeps running, and record the move in the soak ledger.
#
#   MOVE_CMD='...' ENGINE_SQL='...' soak/move.sh <tenant-name|workspace-id> <postgres|temporal>
#
# Defaults (PR head 24e68134 and later, docs/postgres-orchestrator.md §3.1):
#   MOVE_CMD    soak/engine.sh move "$WS" "$ENGINE" (the PR's operator script,
#               run on the build host); any command using WS and ENGINE works.
#   ENGINE_SQL  the engine new work of workspace $1 routes to, from
#               orchestrator_workspace_engines (postgres once effective_at has
#               passed, else temporal). Pass the same ENGINE_SQL to
#               soak/deploy.sh so the exerciser records the engine at the
#               start and the end of every occurrence (report with GROUP=move).
# The script records an "engine.move" occurrence: in-flight work in the
# workspace before the switch (running turns, open waits, pending human input,
# active schedules), the time until ENGINE_SQL reports the new engine
# (switchMs), the time until the move settles (settleMs: the row is settled
# or, for a move back to Temporal, deleted), and the same counts after. Lost
# or double work caused by the move shows up in the ordinary per-type
# invariants of the occurrences that spanned it (soak/report.sh GROUP=move).
# Resume a watch whose shell died after the move was issued:
#   MOVE_CMD=: MOVE_T0=<epoch ms of the move> MOVE_FROM=<engine> MOVE_BEFORE='<json>' soak/move.sh …
# (a resumed watch records settleMs from MOVE_T0 but no switchMs: the switch
# was not observed).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
target_ws=${1:?usage: soak/move.sh <tenant-name|workspace-id> <postgres|temporal>}
ENGINE=${2:?target engine: postgres or temporal}
MOVE_CMD=${MOVE_CMD:-'"$HERE/engine.sh" move "$WS" "$ENGINE"'}
ENGINE_SQL=${ENGINE_SQL:-$SOAK_DEFAULT_ENGINE_SQL}
export HERE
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
    'open_waits', (select count(*) from sessions s where s.workspace_id = '$WS' and (select e.type from session_events e where e.session_id = s.id
        and e.type in ('session.wait.started','session.wait.finished') order by e.sequence desc limit 1) = 'session.wait.started'),
    'pending_human_input', (select count(*) from session_human_input_requests h join sessions s on s.id = h.session_id where s.workspace_id = '$WS' and h.status = 'pending'),
    'active_schedules', (select count(*) from scheduled_tasks where workspace_id = '$WS' and status = 'active' and deleted_at is null))"
}
from=${MOVE_FROM:-$(engine_now)}; before=${MOVE_BEFORE:-$(inflight)}; t0=${MOVE_T0:-$(date +%s%3N)}
log "move $WS: $from -> $ENGINE; in flight: $before"
bash -c "$MOVE_CMD"
deadline=$(( $(date +%s) + ${MOVE_TIMEOUT:-600} ))
while [ "$(engine_now)" != "$ENGINE" ]; do
  [ "$(date +%s)" -lt "$deadline" ] || { status=failed; break; }
  sleep 2
done
t1=$(date +%s%3N); status=${status:-completed}
# Settled: the row says settled, or a settled move back to Temporal was already deleted.
settle_deadline=$(( $(date +%s) + ${SETTLE_TIMEOUT:-1800} ))
until [ "$(sqlq "select coalesce((select state from orchestrator_workspace_engines where workspace_id = '$WS'), 'settled')")" = settled ]; do
  [ "$(date +%s)" -lt "$settle_deadline" ] || { status=unsettled; break; }
  sleep 5
done
t2=$(date +%s%3N); after=$(inflight)
switch_ms=$((t1 - t0)); [ -z "${MOVE_T0:-}" ] || switch_ms=null
id="${SOAK_RUN:-soak-a}-move-$WS-$t0"
psql_tools -d "${SOAK_DB:-soak}" -X -q -v ON_ERROR_STOP=1 -c "insert into occurrences (id, run, type, ws, cohort, started_at, deadline_at, status, completed_at, latency_ms, engine, metrics, detail)
  values ('$id', '${SOAK_RUN:-soak-a}', 'engine.move', '$WS', '$ENGINE', to_timestamp($t0/1000.0), to_timestamp($t1/1000.0), '$status', now(), $((t2 - t0)), '$ENGINE',
    jsonb_strip_nulls(jsonb_build_object('switchMs', $switch_ms, 'settleMs', $((t2 - t0)))), jsonb_build_object('from', '$from', 'to', '$ENGINE', 'before', '$before'::jsonb, 'after', '$after'::jsonb))"
log "move $WS -> $ENGINE $status: routing switched after $switch_ms ms, settled after $((t2 - t0)) ms; in flight after: $after"
[ "$status" = completed ]
