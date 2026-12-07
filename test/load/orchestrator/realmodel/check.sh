#!/usr/bin/env bash
# Real-model smoke check: a few turns on a real Claude model through the
# deployed Opengeni, on whatever orchestrator backend is deployed.
#
#   ANTHROPIC_API_KEY=<key, passed by secret reference> realmodel/check.sh [name] [turns]
#   realmodel/check.sh revoke            # delete the workspace Anthropic connection
#
# - Connects the configured workspace's Anthropic API key (workspace
#   connection, stored encrypted by Opengeni; the key is sent once over a
#   local port-forward and never printed) and adds MODEL as a custom model.
# - Runs one session with TURNS short turns (first message + follow-ups) at
#   EFFORT, capped by usageLimitMicros (USAGE_CAP_MICROS, default $0.50).
# - Records per turn: outcome, message accepted → turn.started, time to first
#   output, turn duration, and the owning engine from the DB; the session's
#   metered usage (micros) is the spend.
# Env: MODEL (claude-haiku-5-5), EFFORT (low), USAGE_CAP_MICROS (500000), LOCAL_PORT (15710).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
. "$ROOT/lib/common.sh"
. "$ROOT/lib/kube.sh"
. "$ROOT/lib/sql.sh"
name=${1:-RM-$(date -u +%H%M)}
TURNS=${2:-3}
MODEL=${MODEL:-claude-haiku-5-5}
EFFORT=${EFFORT:-low}
CAP=${USAGE_CAP_MICROS:-500000}
PORT=${LOCAL_PORT:-15710}
: "${OPENGENI_ACCESS_KEY:?OPENGENI_ACCESS_KEY (from \$HARNESS_STATE_DIR/env) is required}"

svc_port=$(kubectl -n "$APP_NAMESPACE" get svc opengeni-api -o jsonpath="{.spec.ports[0].port}")
kubectl -n "$APP_NAMESPACE" port-forward svc/opengeni-api "$PORT:$svc_port" >/dev/null 2>&1 &
pf=$!
trap 'kill $pf 2>/dev/null || true' EXIT
sleep 3
mode=run; [ "$name" = revoke ] && mode=revoke
export RM_BASE="http://127.0.0.1:$PORT" RM_NAME="$name" RM_TURNS="$TURNS" RM_MODEL="$MODEL" RM_EFFORT="$EFFORT" RM_CAP="$CAP"
export RM_MODE="$mode" RM_STATE="$HARNESS_STATE_DIR/realmodel.json" RM_OUT="$HARNESS_STATE_DIR/results/$name"
[ "$mode" = revoke ] || mkdir -p "$RM_OUT"
python3 "$HERE/check.py"
if [ "$mode" = run ] && [ -f "$RM_OUT/sessions.txt" ]; then
  sid=$(cat "$RM_OUT/sessions.txt")
  psql_tools -d opengeni -At -F $'\t' -c "select t.id, t.status, coalesce(string_agg(case when a.temporal_workflow_run_id like 'pg:%' then 'postgres' else 'temporal' end, '+'), '-')
    from session_turns t left join session_turn_attempts a on a.turn_id = t.id where t.session_id = '$sid' group by t.id, t.status, t.created_at order by t.created_at" \
    > "$RM_OUT/engines.tsv"
  log "turn engines: $(cut -f2,3 "$RM_OUT/engines.tsv" | tr '\t\n' ' ;')"
fi
