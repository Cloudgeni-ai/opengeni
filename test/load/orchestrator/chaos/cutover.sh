#!/usr/bin/env bash
# Cutover rehearsal (docs/deployment.md "Moving an existing release off
# Temporal") under steady load, then rollback and forward again.
#
#   IMAGE_TAG=<tag with the Postgres engine> chaos/cutover.sh [name]
#
# Starts from the current Temporal deployment. Load: BASE 1x closed-loop
# sessions over TENANTS organizations (timers, human-input, cancels and
# once-schedules as in run-level.sh) plus INTERVAL_TASKS scheduled tasks that
# fire every minute. Phases, each a rolling helm upgrade of the same image:
#   0 baseline  image IMAGE_TAG, backend temporal, drain auto
#   a drain     backend temporal, drain true           (doc step 2)
#   b flip      backend postgres, drain true           (doc step 3)
#   c drained   wait until the drain check reads 0     (doc step 4)
#   r rollback  backend temporal, drain auto           (Postgres drains)
#   f forward   backend postgres, drain true, wait for the drain check again
# ROLLBACK=0 runs the short rehearsal: phases 0, a, b, c and end only.
# Records phase times (phases.tsv), the drain check samples (drain.tsv),
# rollout/readiness events, and afterwards per-phase counts from the database:
# turns failed / lost / duplicated, scheduled-task fires per nominal time,
# background-job completions, 5xx seen by the load generator.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
. "$ROOT/lib/common.sh"
. "$ROOT/lib/kube.sh"
. "$ROOT/lib/sql.sh"
: "${IMAGE_TAG:?IMAGE_TAG (an image with the Postgres engine) is required}"
name=${1:-CUT-$(date -u +%H%M)}
out="$HARNESS_STATE_DIR/results/$name"
mkdir -p "$out"
TENANTS=${TENANTS:-40}
INTERVAL_TASKS=${INTERVAL_TASKS:-10}
SETTLE=${SETTLE_SECONDS:-180}          # steady load between phases
DRAIN_TIMEOUT=${DRAIN_TIMEOUT:-1800}   # max wait for the drain check
DURATION=${DURATION:-7200}             # upper bound for the load generator
export TENANTS

phase() { # phase <id> <label>
  printf '%s\t%s\t%s\n' "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" >> "$out/phases.tsv"
  log "phase $1: $2"
}
deploy_phase() { # deploy_phase <backend> <drain>
  local start=$(date +%s)
  IMAGE_TAG="$IMAGE_TAG" OPENGENI_ORCHESTRATOR="$1" OPENGENI_ORCHESTRATOR_DRAIN="$2" TEMPORAL_ENABLED=1 SKIP_PLATFORM=1 \
    TURN_REPLICAS="$(kubectl -n "$APP_NAMESPACE" get deploy opengeni-worker-turns -o jsonpath='{.spec.replicas}')" \
    "$ROOT/deploy/deploy.sh" > "$out/deploy-$1-$2-$start.log" 2>&1
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$start" "$(date +%s)" >> "$out/rollouts.tsv"
}
drain_check() { # prints one TSV line: at temporal_turns temporal_schedules schedule_handovers session_handovers gauges
  local sqlv gauges
  sqlv=$(psql_tools -d opengeni -At -F$'\t' -c "SELECT
     (SELECT count(*) FROM session_turn_attempts WHERE state IN ('claimed','running') AND temporal_workflow_run_id NOT LIKE 'pg:%'),
     (SELECT count(*) FROM scheduled_tasks t LEFT JOIN scheduled_task_orchestration o ON o.task_id = t.id
        WHERE t.deleted_at IS NULL AND t.schedule->>'type' <> 'manual' AND coalesce(o.backend,'temporal') = 'temporal'),
     (SELECT count(*) FROM scheduled_task_orchestration WHERE handover IS NOT NULL),
     (SELECT count(*) FROM orchestrator_sessions WHERE backend = 'temporal' AND handover_requested_at IS NOT NULL)" 2>/dev/null || echo "err")
  gauges=$(kubectl get --raw "/api/v1/namespaces/$LOADTEST_NAMESPACE/services/loadtest-prometheus:9090/proxy/api/v1/query?query=$(python3 -c 'import urllib.parse;print(urllib.parse.quote("sum by (state, kind) (max by (state, kind) (opengeni_orchestrator_temporal_owned_sessions or opengeni_orchestrator_temporal_owned_work))"))')" 2>/dev/null \
    | python3 "$HERE/gauges.py")
  printf '%s\t%s\t%s\n' "$(utc_now)" "$sqlv" "$gauges"
}
drained() { # true when SQL is all zero and every gauge reads 0 (gauges must exist)
  local line; line=$(drain_check); echo "$line" >> "$out/drain.tsv"
  python3 - "$line" <<'PY'
import sys
f = sys.argv[1].split("\t")
sqlv, gauges = f[1:5], f[5] if len(f) > 5 else "none"
ok = all(v == "0" for v in sqlv) and gauges != "none" and all(float(p.split("=")[1]) == 0 for p in gauges.split(","))
sys.exit(0 if ok else 1)
PY
}
wait_drained() {
  local t0=$(date +%s)
  until drained; do
    [ $(( $(date +%s) - t0 )) -gt "$DRAIN_TIMEOUT" ] && { log "drain check did not reach 0 in ${DRAIN_TIMEOUT}s"; return 1; }
    sleep 30
  done
  log "drain check reads 0 after $(( $(date +%s) - t0 ))s"
}
events() { kubectl get events -A --field-selector type=Warning -o json > "$out/events-$1.json" 2>/dev/null || true; }

# RESUME_FROM=<phase id> continues an interrupted rehearsal (same name) from
# that phase: the load keeps running in the cluster, the run state is in
# state.env. Phase ids in order: 0 a b c r r2 f f2 end.
RESUME_FROM=${RESUME_FROM:-}
ROLLBACK=${ROLLBACK:-1}
order="0 a b c r r2 f f2 end"
run_phase() { # true when phase $1 should run (at or after RESUME_FROM)
  if [ "$ROLLBACK" = 0 ]; then case "$1" in r|r2|f|f2) return 1 ;; esac; fi
  [ -z "$RESUME_FROM" ] && return 0
  local seen=0 p; for p in $order; do [ "$p" = "$RESUME_FROM" ] && seen=1; [ "$p" = "$1" ] && return $(( 1 - seen )); done; return 1
}
if [ -n "$RESUME_FROM" ]; then
  . "$out/state.env"
  log "resuming $name (run $run_id) from phase $RESUME_FROM"
else
  : > "$out/phases.tsv"; : > "$out/rollouts.tsv"; printf 'at\ttemporal_turns\ttemporal_schedules\tschedule_handovers\tsession_handovers\tgauges\n' > "$out/drain.tsv"
  kubectl apply -f "$ROOT/k8s/loadgen.yaml" >/dev/null
  kubectl -n "$LOADTEST_NAMESPACE" wait --for=condition=Ready pod/loadgen --timeout=300s >/dev/null
  kubectl -n "$LOADTEST_NAMESPACE" exec -i loadgen -- sh -c 'cat > /data/loadgen.ts' < "$ROOT/loadgen/loadgen.ts"
  from_iso=$(utc_now); from_epoch=$(date +%s)
  run_id="$name-$from_epoch"
  printf 'from_iso=%s\nfrom_epoch=%s\nrun_id=%s\n' "$from_iso" "$from_epoch" "$run_id" > "$out/state.env"
fi

if run_phase 0; then
  phase 0 "baseline: deploy $IMAGE_TAG on temporal (drain auto)"
  deploy_phase temporal auto; events 0
  # Steady 1x load for the whole rehearsal; stopped with SIGTERM at the end.
  kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c "BUN_CONFIG_MAX_HTTP_REQUESTS=4096 nohup bun /data/loadgen.ts run --name $name --run-id $run_id \
    --sessions ${BASE_SESSIONS:-90} --duration $DURATION --ramp 60 --ttfb-ms 1000 --stream-ms 26000 --chunks 27 --think-ms 3000 \
    --timers 0.05 --human 0.02 --cancel 0.03 --schedules ${ONCE_TASKS:-0} --schedule-window ${ONCE_WINDOW:-0} \
    --interval-tasks $INTERVAL_TASKS --tenants /secret/tenants.json --tenant-count $TENANTS \
    > /data/$name.0.ndjson 2> /data/$name.0.log &"
  sleep "$SETTLE"
fi
if run_phase a; then
  phase a "drain: backend temporal, drain true"
  deploy_phase temporal true; events a
  sleep "$SETTLE"
fi
if run_phase b; then
  phase b "flip: backend postgres, drain true"
  deploy_phase postgres true; events b
fi
if run_phase c; then
  phase c "wait for the drain check to read 0"
  wait_drained || true
  sleep "$SETTLE"
fi
if run_phase r; then
  phase r "rollback: backend temporal, drain auto"
  deploy_phase temporal auto; events r
fi
if run_phase r2; then
  phase r2 "wait until Postgres owns nothing (drain back)"
  t0=$(date +%s)
  # Postgres owns nothing live: no leased or due Postgres session loop and no
  # open Postgres turn attempt (idle Postgres-owned rows move on their next wake).
  until [ "$(psql_tools -d opengeni -At -c "select (select count(*) from orchestrator_sessions where backend = 'postgres' and (lease_owner is not null or next_wake_at is not null))
      + (select count(*) from session_turn_attempts where state in ('claimed','running') and temporal_workflow_run_id like 'pg:%')" 2>/dev/null || echo 1)" = 0 ]; do
    [ $(( $(date +%s) - t0 )) -gt "$DRAIN_TIMEOUT" ] && { log "Postgres did not drain in ${DRAIN_TIMEOUT}s"; break; }
    sleep 30
  done
  log "Postgres owns nothing live after $(( $(date +%s) - t0 ))s"
  sleep "$SETTLE"
fi
if run_phase f; then
  phase f "forward again: backend postgres, drain true"
  deploy_phase postgres true; events f
fi
if run_phase f2; then
  phase f2 "wait for the drain check to read 0"
  wait_drained || true
  sleep "$SETTLE"
fi
phase end "stop load"
# Match only the bun process (cmdline starts with "bun"), never this shell.
kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c 'for p in $(ls /proc | grep -E "^[0-9]+$"); do [ "$p" = "$$" ] && continue; tr "\0" " " < /proc/$p/cmdline 2>/dev/null | grep -a -q "^bun /data/loadgen.ts run --name '"$name"' " && kill $p; done; true' || true
sleep 60
# Pause the every-minute tasks through the API (owning engine sees it).
kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c "bun /data/loadgen.ts pause-tasks --tenants /secret/tenants.json /data/$name.0.ndjson" >> "$out/pause-tasks.log" 2>&1 || true

cat > "$out/run.env" <<EOF
name=$name
run_id=$run_id
mult=1
sessions=${BASE_SESSIONS:-90}
procs=1
duration=$(( $(date +%s) - from_epoch ))
turn_replicas=$(kubectl -n "$APP_NAMESPACE" get deploy opengeni-worker-turns -o jsonpath='{.spec.replicas}')
from_iso=$from_iso
from_epoch=$from_epoch
image_tag=$IMAGE_TAG
orchestrator=cutover
EOF
STAGE_SAMPLES=0 "$ROOT/level-collect.sh" "$name" > "$out/collect.log" 2>&1 || log "collect reported an error"
python3 "$HERE/cutover-report.py" "$out" > "$out/cutover.md" || log "cutover report failed"
cat "$out/cutover.md"
