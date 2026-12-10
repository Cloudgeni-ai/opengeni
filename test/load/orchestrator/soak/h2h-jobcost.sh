#!/usr/bin/env bash
# Job-engine cost for the head-to-head (RESULTS-dbos-head-to-head.md), same steps per design:
#   1. TURN_REPLICAS (profile: 3) turn workers, nothing else running; idle window
#      IDLE_SECONDS (600) with SQL snapshots → idle.tsv (sql-rates) + idle-engine.tsv
#      (statements and WAL of the job engine's own schema);
#   2. job burst: N (50) knowledge.index + N document.index jobs started through the
#      API by a one-off exerciser pod (`exerciser.ts once <type> <n>`), then wait
#      until the engine has no queued or running job (max 600 s) → burst.tsv,
#      burst-engine.tsv (per job), jobs.tsv (API job start → handler per type).
#
#   ENGINE=pgboss PREFIX=H2H-A soak/h2h-jobcost.sh      # ENGINE: pgboss | dbos
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
. "$ROOT/lib/common.sh"; . "$ROOT/lib/kube.sh"; . "$ROOT/lib/sql.sh"
: "${PREFIX:?}" "${ENGINE:?pgboss|dbos}"
R="$HARNESS_STATE_DIR/results"; out="$R/$PREFIX-jobcost"; mkdir -p "$out"
N=${N:-50}
mark() { printf '%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$R/$PREFIX-timeline.tsv"; log "$*"; }
case "$ENGINE" in
  pgboss) open_sql="select count(*) from opengeni_jobs.job where state in ('created','retry','active')"
          count_sql() { echo "select count(*) from opengeni_jobs.job where created_on >= '$1' and created_on < '$2' and name not like '\_\_pgboss%'"; } ;;
  dbos)   open_sql="select count(*) from opengeni_dbos.workflow_status where status in ('ENQUEUED','PENDING','DELAYED')"
          count_sql() { echo "select count(*) from opengeni_dbos.workflow_status where created_at >= extract(epoch from '$1'::timestamptz)*1000 and created_at < extract(epoch from '$2'::timestamptz)*1000"; } ;;
  *) echo "ENGINE pgboss|dbos" >&2; exit 2 ;;
esac
kubectl -n "$LOADTEST_NAMESPACE" scale deployment/soak-exerciser --replicas=0 >/dev/null 2>&1 || true
kubectl -n "$APP_NAMESPACE" scale deployment/opengeni-worker-turns --replicas="${TURN_REPLICAS:-3}" >/dev/null
kubectl -n "$APP_NAMESPACE" rollout status deployment/opengeni-worker-turns --timeout=600s >/dev/null
sleep 120
"$ROOT/metrics/collect.sh" snapshot "$out" idle-before >/dev/null
mark "jobcost idle window start"
sleep "${IDLE_SECONDS:-600}"
"$ROOT/metrics/collect.sh" snapshot "$out" idle-after >/dev/null
mark "jobcost idle window end"
python3 "$ROOT/metrics/sql-rates.py" "$out" idle-before idle-after > "$out/idle.tsv"
python3 "$ROOT/metrics/engine-rates.py" "$out" idle-before idle-after > "$out/idle-engine.tsv"
kubectl -n "$APP_NAMESPACE" get deploy -o custom-columns=NAME:.metadata.name,REPLICAS:.spec.replicas --no-headers > "$out/replicas.txt"

# Job burst from a one-off pod built from the exerciser deployment (same code, secrets, tenants).
pod=h2h-jobburst
kubectl -n "$LOADTEST_NAMESPACE" delete pod "$pod" --ignore-not-found >/dev/null
kubectl -n "$LOADTEST_NAMESPACE" get deployment/soak-exerciser -o json | python3 -c '
import json, sys
d = json.load(sys.stdin); t = d["spec"]["template"]["spec"]; c = t["containers"][0]
n = sys.argv[1]
c["command"] = ["sh", "-c", f"bun /app/exerciser.ts once knowledge.index {n} & bun /app/exerciser.ts once document.index {n} & wait"]
print(json.dumps({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": "h2h-jobburst"}, "spec": {**t, "restartPolicy": "Never"}}))' "$N" > "$out/jobburst-pod.json"
"$ROOT/metrics/collect.sh" snapshot "$out" burst-before >/dev/null
from=$(date -u +%Y-%m-%dT%H:%M:%SZ)
mark "jobcost burst start ($N knowledge.index + $N document.index)"
kubectl -n "$LOADTEST_NAMESPACE" apply -f "$out/jobburst-pod.json" >/dev/null
kubectl -n "$LOADTEST_NAMESPACE" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$pod" --timeout=300s >/dev/null || mark "jobburst pod did not succeed"
kubectl -n "$LOADTEST_NAMESPACE" logs "$pod" > "$out/jobburst-pod.log" 2>&1 || true
for _ in $(seq 1 60); do
  open=$(psql_tools -d opengeni -At -c "$open_sql" 2>/dev/null || echo "?")
  [ "$open" = 0 ] && break
  sleep 10
done
sleep 30
to=$(date -u +%Y-%m-%dT%H:%M:%SZ)
"$ROOT/metrics/collect.sh" snapshot "$out" burst-after >/dev/null
mark "jobcost burst end (open jobs: $open)"
kubectl -n "$LOADTEST_NAMESPACE" delete pod "$pod" --ignore-not-found >/dev/null
jobs=$(psql_tools -d opengeni -At -c "$(count_sql "$from" "$to")")
printf 'from=%s\nto=%s\njobs=%s\n' "$from" "$to" "$jobs" > "$out/burst-window.env"
python3 "$ROOT/metrics/sql-rates.py" "$out" burst-before burst-after > "$out/burst.tsv"
python3 "$ROOT/metrics/engine-rates.py" "$out" burst-before burst-after "$jobs" > "$out/burst-engine.tsv"
"$ROOT/metrics/jobs.sh" "$out" "$from" "$to" > "$out/jobs.log" 2>&1 || mark "jobcost jobs report failed"
mark "jobcost done"
