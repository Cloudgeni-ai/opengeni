#!/usr/bin/env bash
# Wait for a level started by run-level.sh (or a chaos probe) to finish and
# collect its results. Safe to re-run after an interruption.
#
#   ./level-collect.sh <name>
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib/common.sh"
. "$HERE/lib/kube.sh"

name=${1:?usage: level-collect.sh <name>}
out="$HARNESS_STATE_DIR/results/$name"
# shellcheck disable=SC1091
. "$out/run.env"

# Wait for every shard to write its end record (sessions finish their last turn).
deadline=$(( from_epoch + duration + 900 ))
mid_at=$(( from_epoch + duration / 2 ))
while :; do
  if [ ! -d "$out/sql-mid" ] && [ "$(date +%s)" -ge "$mid_at" ] && [ "$(date +%s)" -lt $(( from_epoch + duration )) ]; then
    "$HERE/metrics/collect.sh" snapshot "$out" mid || true # connections under load
  fi
  if [ "$(date +%s)" -lt $(( from_epoch + duration )) ]; then
    "$HERE/metrics/collect.sh" waits "$out" || true # what Postgres sessions wait on, every loop
  fi
  done_count=$(kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c "grep -l '\"k\":\"end\"' /data/$name.*.ndjson 2>/dev/null | wc -l" || echo 0)
  [ "$done_count" -ge "$procs" ] && break
  [ "$(date +%s)" -gt "$deadline" ] && { log "shards did not finish in time; collecting what exists"; break; }
  sleep 20
done
to_iso=$(utc_now); to_epoch=$(date +%s)

for ((i = 0; i < procs; i++)); do
  kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- cat "/data/$name.$i.ndjson" > "$out/loadgen.$i.ndjson"
  kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- cat "/data/$name.$i.log" > "$out/loadgen.$i.log"
done
# Interval tasks (INTERVAL_TASKS) keep firing after the run: pause them through
# the API, then report fire delays from the database.
if grep -q '"interval_task"' "$out"/loadgen.*.ndjson 2>/dev/null; then
  kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c "bun /data/loadgen.ts pause-tasks --tenants /secret/tenants.json /data/$name.0.ndjson" \
    >> "$out/pause-tasks.log" 2>&1 || true
fi
if grep -q '"once_task"\|"interval_task"' "$out"/loadgen.*.ndjson 2>/dev/null; then
  python3 "$HERE/metrics/schedule-fires.py" "$out" > "$out/schedule-fires.md" || log "schedule fire report failed"
fi

"$HERE/metrics/collect.sh" snapshot "$out" after
"$HERE/metrics/collect.sh" accounting "$out" "${run_id:-$name}"
"$HERE/metrics/collect.sh" prom "$out" "$from_epoch" "$to_epoch"
echo "{\"name\":\"$name\",\"multiplier\":$mult,\"sessions\":$sessions,\"turnReplicas\":$turn_replicas,\"from\":\"$from_iso\",\"to\":\"$to_iso\",\"imageTag\":\"$image_tag\",\"orchestrator\":\"$orchestrator\"}" > "$out/level.json"
bun "$HERE/loadgen/loadgen.ts" analyze "$out"/loadgen.*.ndjson > "$out/summary.json"
if [ "${STAGE_SAMPLES:-40}" -gt 0 ] && [ "$orchestrator" = temporal ]; then
  python3 "$HERE/metrics/temporal-stages.py" --samples "${STAGE_SAMPLES:-40}" "$out"/loadgen.*.ndjson > "$out/stages.json" || log "stage breakdown failed"
elif [ "$orchestrator" = postgres ]; then
  python3 "$HERE/metrics/pg-stages.py" "$out"/loadgen.*.ndjson > "$out/stages.json" || log "stage breakdown failed"
fi
# Azure Monitor lags a minute or two behind
wait_until=$(( to_epoch + 120 ))
[ "$(date +%s)" -lt "$wait_until" ] && sleep $(( wait_until - $(date +%s) ))
"$HERE/metrics/collect.sh" azure "$out" "$from_iso" "$to_iso"
python3 "$HERE/metrics/report.py" "$out" > "$out/report.md"
kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c "rm -f /data/$name.*"
log "done: $out/report.md"
cat "$out/report.md"
