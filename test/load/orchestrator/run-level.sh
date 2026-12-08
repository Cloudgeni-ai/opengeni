#!/usr/bin/env bash
# Run one load level against the deployed test environment and collect everything.
#
#   ./run-level.sh <name> <multiplier> [duration-seconds]
#
# 1x = BASE_SESSIONS concurrent sessions (90: the higher of the staging and
# production peaks, see README). Each session runs closed-loop turns of about
# TURN_SECONDS with THINK_MS think time, so 1x ≈ 81 running turns and ≈3 turns/s.
# Results: $HARNESS_STATE_DIR/results/<name>/ (raw NDJSON, summary.json,
# SQL snapshots, Azure Monitor and Prometheus summaries, accounting).
#
# Env overrides: BASE_SESSIONS, TURN_SECONDS, THINK_MS, TIMERS, HUMAN, CANCEL,
# SCHEDULES (once-schedules, spread over the organizations), SCHEDULE_WINDOW
# (seconds their runAt times span; default the run), INTERVAL_TASKS (every
# INTERVAL_SECONDS, default 60; paused at the end of the level),
# TURN_REPLICAS (default: sized for the level), SESSIONS_PER_PROC,
# STAGE_SAMPLES (Temporal stage breakdown sample size, 0 to skip),
# TENANTS (N > 0: spread sessions over N organizations created by
# deploy/tenants.sh; 0 = all sessions in the single configured organization).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib/common.sh"
. "$HERE/lib/kube.sh"

name=${1:?usage: run-level.sh <name> <multiplier> [duration-seconds]}
mult=${2:?multiplier}
duration=${3:-600}
BASE_SESSIONS=${BASE_SESSIONS:-90}
TURN_SECONDS=${TURN_SECONDS:-27}
THINK_MS=${THINK_MS:-3000}
sessions=$(python3 -c "import math;print(max(1, math.ceil($BASE_SESSIONS*$mult)))")
# Each session holds one SSE stream; Bun caps concurrent fetches per process
# (BUN_CONFIG_MAX_HTTP_REQUESTS, default 256), so keep shards well below that
# and raise the cap.
SESSIONS_PER_PROC=${SESSIONS_PER_PROC:-150}
procs=$(( (sessions + SESSIONS_PER_PROC - 1) / SESSIONS_PER_PROC ))
# 32 turns per worker pod at most (azure-managed profile); size for ~75% use.
TURN_REPLICAS=${TURN_REPLICAS:-$(python3 -c "import math;print(max(4, math.ceil($sessions*0.9/24)))")}
out="$HARNESS_STATE_DIR/results/$name"
mkdir -p "$out"
detect_deployed

log "level $name: ${mult}x → $sessions sessions, $procs loadgen process(es), worker-turns=$TURN_REPLICAS, ${duration}s"
kubectl -n "$APP_NAMESPACE" scale deployment/opengeni-worker-turns --replicas="$TURN_REPLICAS" >/dev/null
kubectl -n "$APP_NAMESPACE" rollout status deployment/opengeni-worker-turns --timeout=600s >/dev/null

kubectl apply -f "$HERE/k8s/loadgen.yaml" >/dev/null
kubectl -n "$LOADTEST_NAMESPACE" wait --for=condition=Ready pod/loadgen --timeout=300s >/dev/null
kubectl -n "$LOADTEST_NAMESPACE" exec -i loadgen -- sh -c 'cat > /data/loadgen.ts' < "$HERE/loadgen/loadgen.ts"

"$HERE/metrics/collect.sh" snapshot "$out" before
from_iso=$(utc_now); from_epoch=$(date +%s)
run_id="$name-$from_epoch" # unique per run: client idempotency keys and the loadRun tag derive from it

args=(--name "$name" --run-id "$run_id" --sessions "$sessions" --duration "$duration" --ramp "${RAMP:-60}"
  --ttfb-ms 1000 --stream-ms $(( TURN_SECONDS * 1000 - 1000 )) --chunks "$TURN_SECONDS" --think-ms "$THINK_MS"
  --timers "${TIMERS:-0.05}" --human "${HUMAN:-0.02}" --cancel "${CANCEL:-0.03}" --schedules "${SCHEDULES:-10}"
  --schedule-window "${SCHEDULE_WINDOW:-0}" --interval-tasks "${INTERVAL_TASKS:-0}" --interval-seconds "${INTERVAL_SECONDS:-60}"
  --per-workspace "${PER_WORKSPACE:-25}" --seed "${SEED:-42}")
if [ "${TENANTS:-0}" -gt 0 ]; then
  args+=(--tenants /secret/tenants.json --tenant-count "$TENANTS")
fi
for ((i = 0; i < procs; i++)); do
  kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c \
    "BUN_CONFIG_MAX_HTTP_REQUESTS=4096 nohup bun /data/loadgen.ts run ${args[*]} --shard $i/$procs > /data/$name.$i.ndjson 2> /data/$name.$i.log &"
done

# The load runs inside the cluster; the rest is resumable: if this shell dies,
# run ./level-collect.sh <name> to wait for the shards and collect.
cat > "$out/run.env" <<EOF
name=$name
run_id=$run_id
mult=$mult
sessions=$sessions
procs=$procs
duration=$duration
turn_replicas=$TURN_REPLICAS
from_iso=$from_iso
from_epoch=$from_epoch
image_tag=${IMAGE_TAG:-$deployed_tag}
orchestrator=$deployed_orch
drain=$deployed_drain
EOF
exec "$HERE/level-collect.sh" "$name"
