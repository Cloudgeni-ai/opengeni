#!/usr/bin/env bash
# Chaos scenarios under a probe load. Each run records lost turns, double
# executions and recovery time in $HARNESS_STATE_DIR/results/<name>/chaos.md.
#
#   chaos/run.sh <scenario> [name]
#
# Scenarios:
#   kill-turn-worker     SIGKILL (force delete) one worker-turns pod mid-turn
#   kill-control-worker  SIGKILL one worker-control pod mid-turn
#   pg-restart           restart the Azure Postgres flexible server mid-turn
#   network-drop         drop packets between one worker-turns pod and Postgres for DROP_SECONDS (iptables on its node)
#   rolling-deploy       rollout restart of api, worker-control and worker-turns under load
#   wake-storm           STORM_SESSIONS idle sessions all woken by a message at the same instant
#   timers               TIMER_SESSIONS sessions arm wait_for_input timers and human-input expiries together
#   cancel-cross-node    stop (pause) turns via the API while they run on worker pods on other nodes
#
# Env: PROBE_SESSIONS (60), PROBE_TURN_SECONDS (60), PROBE_SECONDS (240), WARM_SECONDS (75), DROP_SECONDS (60),
#      STORM_SESSIONS (500), TIMER_SESSIONS (300), TENANTS (0; N > 0 spreads probe sessions over
#      N organizations from deploy/tenants.sh). Pod kills: JOB_RECOVERY (1: poll the background jobs
#      running at the kill, chaos/job-recovery.sh, report in job-recovery.md), JOB_RECOVERY_SECONDS (300),
#      JOB_BURST (command run just before the kill to start background jobs), JOB_BURST_LEAD (3).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
. "$ROOT/lib/common.sh"
. "$ROOT/lib/kube.sh"

scenario=${1:?usage: chaos/run.sh <scenario> [name]}
name=${2:-C-$scenario-$(date -u +%H%M)}
out="$HARNESS_STATE_DIR/results/$name"
mkdir -p "$out"
PROBE_SESSIONS=${PROBE_SESSIONS:-60}
PROBE_TURN_SECONDS=${PROBE_TURN_SECONDS:-60}
PROBE_SECONDS=${PROBE_SECONDS:-240}
WARM_SECONDS=${WARM_SECONDS:-75}
ns_app=$APP_NAMESPACE
ns_lt=$LOADTEST_NAMESPACE
now_ms() { date +%s%3N; }

kapply "$ROOT/k8s/loadgen.yaml" >/dev/null
kubectl -n "$ns_lt" wait --for=condition=Ready pod/loadgen --timeout=300s >/dev/null
kubectl -n "$ns_lt" exec -i loadgen -- sh -c 'cat > /data/loadgen.ts' < "$ROOT/loadgen/loadgen.ts"
"$ROOT/metrics/collect.sh" snapshot "$out" before
from_iso=$(utc_now); from_epoch=$(date +%s)
run_id="$name-$from_epoch" # unique per run: client idempotency keys and the loadRun tag derive from it

start_probe() { # start_probe <loadgen subcommand and args...>
  local tenant_args=""
  [ "${TENANTS:-0}" -gt 0 ] && tenant_args="--tenants /secret/tenants.json --tenant-count $TENANTS"
  kubectl -n "$ns_lt" exec loadgen -- sh -c "BUN_CONFIG_MAX_HTTP_REQUESTS=4096 nohup bun /data/loadgen.ts $* $tenant_args > /data/$name.0.ndjson 2> /data/$name.0.log &"
}
probe_args=(--name "$name" --run-id "$run_id" --sessions "$PROBE_SESSIONS" --duration "$PROBE_SECONDS" --ramp 20
  --ttfb-ms 500 --stream-ms $(( PROBE_TURN_SECONDS * 1000 )) --chunks "$PROBE_TURN_SECONDS" --think-ms 2000
  --timers 0 --human 0 --cancel 0 --schedules 0 --per-workspace 25 --turn-timeout "${PROBE_TURN_TIMEOUT:-600}")
action() { # action <json>
  echo "$1" > "$out/action.json"
  log "action: $1"
}
pick_pod() { kubectl -n "$ns_app" get pod -l "app.kubernetes.io/component=$1" --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}'; }

duration=$PROBE_SECONDS
case "$scenario" in
  kill-turn-worker|kill-control-worker)
    comp=worker-turns; [ "$scenario" = kill-control-worker ] && comp=worker-control
    start_probe run "${probe_args[@]}"
    sleep "$WARM_SECONDS"
    # JOB_BURST: a command that starts background jobs just before the kill
    # (for example soak exerciser occurrences), so the killed worker holds some.
    if [ -n "${JOB_BURST:-}" ]; then bash -c "$JOB_BURST" > "$out/job-burst.log" 2>&1 || true; sleep "${JOB_BURST_LEAD:-3}"; fi
    # Postgres engine: which background jobs the killed worker held and when they were retried.
    if [ "${JOB_RECOVERY:-1}" = 1 ]; then
      "$HERE/job-recovery.sh" "$out" "${JOB_RECOVERY_SECONDS:-300}" > "$out/job-recovery.log" 2>&1 &
      job_poller=$!
      sleep 3
    fi
    pod=$(pick_pod "$comp"); node=$(kubectl -n "$ns_app" get pod "$pod" -o jsonpath='{.spec.nodeName}')
    t=$(now_ms)
    kubectl -n "$ns_app" delete pod "$pod" --grace-period=0 --force >/dev/null 2>&1
    action "{\"scenario\":\"$scenario\",\"at\":$t,\"pod\":\"$pod\",\"node\":\"$node\"}"
    ;;
  pg-restart)
    start_probe run "${probe_args[@]}"
    sleep "$WARM_SECONDS"
    t=$(now_ms)
    arm POST "$PG_PATH/restart?api-version=2022-12-01" '{}' >/dev/null
    action "{\"scenario\":\"$scenario\",\"at\":$t}"
    # record when Azure reports the server Ready again
    for _ in $(seq 1 120); do
      sleep 5
      state=$(arm GET "$PG_PATH?api-version=2022-12-01" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"]["state"])')
      [ "$state" = Ready ] && break
    done
    python3 - "$out/action.json" "$(now_ms)" <<'PY'
import json, sys
a = json.load(open(sys.argv[1])); a["serverReadyAt"] = int(sys.argv[2]); json.dump(a, open(sys.argv[1], "w"))
PY
    ;;
  network-drop)
    DROP_SECONDS=${DROP_SECONDS:-60}
    start_probe run "${probe_args[@]}"
    sleep "$WARM_SECONDS"
    pod=$(pick_pod worker-turns); node=$(kubectl -n "$ns_app" get pod "$pod" -o jsonpath='{.spec.nodeName}')
    pod_ip=$(kubectl -n "$ns_app" get pod "$pod" -o jsonpath='{.status.podIP}')
    pg_ip=$(kubectl -n "$ns_lt" exec loadgen -- getent hosts "$PG_SERVER_NAME.postgres.database.azure.com" | awk '{print $1}' | head -1)
    # AKS here runs without a NetworkPolicy engine: drop with iptables on the
    # pod's node (privileged node debug pod), for traffic from the pod to Postgres.
    rule="-s $pod_ip -d $pg_ip -p tcp --dport 5432 -j DROP"
    t=$(now_ms)
    kubectl debug "node/$node" -n "$ns_lt" --profile=sysadmin --image="$ACR_LOGIN_SERVER/loadtest/bun:1.3.5-slim" -- \
      chroot /host sh -c "iptables -I FORWARD $rule; iptables -t raw -I PREROUTING $rule; sleep $DROP_SECONDS; iptables -D FORWARD $rule; iptables -t raw -D PREROUTING $rule" \
      > "$out/debug-pod.txt" 2>&1
    action "{\"scenario\":\"$scenario\",\"at\":$t,\"pod\":\"$pod\",\"node\":\"$node\",\"podIp\":\"$pod_ip\",\"pgIp\":\"$pg_ip\",\"dropSeconds\":$DROP_SECONDS,\"healedAt\":$(( t + DROP_SECONDS * 1000 ))}"
    sleep $(( DROP_SECONDS + 15 ))
    dbg=$(grep -o 'node-debugger-[a-z0-9-]*' "$out/debug-pod.txt" | head -1 || true)
    [ -n "$dbg" ] && kubectl -n "$ns_lt" delete pod "$dbg" --ignore-not-found >/dev/null
    ;;
  rolling-deploy)
    start_probe run "${probe_args[@]}"
    sleep "$WARM_SECONDS"
    t=$(now_ms)
    kubectl -n "$ns_app" rollout restart deployment/opengeni-api deployment/opengeni-worker-control deployment/opengeni-worker-turns >/dev/null
    action "{\"scenario\":\"$scenario\",\"at\":$t}"
    for d in opengeni-api opengeni-worker-control opengeni-worker-turns; do kubectl -n "$ns_app" rollout status "deployment/$d" --timeout=900s >/dev/null; done
    python3 - "$out/action.json" "$(now_ms)" <<'PY'
import json, sys
a = json.load(open(sys.argv[1])); a["rolloutDoneAt"] = int(sys.argv[2]); json.dump(a, open(sys.argv[1], "w"))
PY
    ;;
  wake-storm)
    STORM_SESSIONS=${STORM_SESSIONS:-500}
    duration=120
    start_probe storm --name "$name" --run-id "$run_id" --sessions "$STORM_SESSIONS" --ramp 60 --per-workspace 25 --idle-ms 30000
    action "{\"scenario\":\"$scenario\",\"sessions\":$STORM_SESSIONS}"
    ;;
  timers)
    TIMER_SESSIONS=${TIMER_SESSIONS:-300}
    duration=90
    start_probe run --name "$name" --run-id "$run_id" --sessions "$TIMER_SESSIONS" --duration 90 --ramp 10 --ttfb-ms 200 --stream-ms 500 --chunks 2 --think-ms 1000 \
      --timers 0.7 --human 0.3 --cancel 0 --timer-seconds 60 --schedules 0 --per-workspace 25
    action "{\"scenario\":\"$scenario\",\"sessions\":$TIMER_SESSIONS,\"timerSeconds\":60}"
    ;;
  cancel-cross-node)
    start_probe run --name "$name" --run-id "$run_id" --sessions 40 --duration "$PROBE_SECONDS" --ramp 20 --ttfb-ms 500 --stream-ms 60000 --chunks 60 --think-ms 2000 \
      --timers 0 --human 0 --cancel 1 --schedules 0 --per-workspace 25
    placement=$(kubectl -n "$ns_app" get pod -o json | python3 -c 'import sys,json;print(json.dumps({p["metadata"]["name"]:p["spec"].get("nodeName") for p in json.load(sys.stdin)["items"] if "api" in p["metadata"]["name"] or "worker" in p["metadata"]["name"]}))')
    action "{\"scenario\":\"$scenario\",\"placement\":$placement}"
    ;;
  *) echo "unknown scenario $scenario" >&2; exit 2 ;;
esac

detect_deployed
cat > "$out/run.env" <<EOF
name=$name
run_id=$run_id
mult=0
sessions=${PROBE_SESSIONS}
procs=1
duration=$duration
turn_replicas=$(kubectl -n "$ns_app" get deploy opengeni-worker-turns -o jsonpath='{.spec.replicas}')
from_iso=$from_iso
from_epoch=$from_epoch
image_tag=${IMAGE_TAG:-$deployed_tag}
orchestrator=$deployed_orch
drain=$deployed_drain
EOF
STAGE_SAMPLES=0 "$ROOT/level-collect.sh" "$name" > "$out/collect.log" 2>&1 || log "collect reported an error (see $out/collect.log)"
python3 "$HERE/analyze.py" "$out" > "$out/chaos.md"
if [ -n "${job_poller:-}" ]; then
  wait "$job_poller" || true
  python3 "$HERE/job-recovery.py" "$out" > "$out/job-recovery.md" 2>>"$out/job-recovery.log" && cat "$out/job-recovery.md" >> "$out/chaos.md"
fi
cat "$out/chaos.md"
