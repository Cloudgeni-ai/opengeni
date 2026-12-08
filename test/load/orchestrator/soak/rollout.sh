#!/usr/bin/env bash
# Phase B: rolling redeploy of every Opengeni deployment while the exerciser
# runs (same image, new pods), recorded as a "deploy.rollout" occurrence in the
# soak ledger. Lost or double work caused by it shows up in the ordinary
# per-type invariants of the occurrences that spanned it.
#
#   SOAK_RUN=soak-b soak/rollout.sh            # api, control and turn workers, web
#   DEPLOYMENTS="opengeni-worker-turns" soak/rollout.sh
#
# A new image tag rolls through deploy/deploy.sh instead (README, "Redeploy").
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
DEPLOYMENTS=${DEPLOYMENTS:-"opengeni-api opengeni-worker-control opengeni-worker-turns opengeni-web"}
ns=${APP_NAMESPACE:-opengeni}
t0=$(date +%s%3N)
images=$(kubectl -n "$ns" get deploy $DEPLOYMENTS -o jsonpath='{range .items[*]}{.metadata.name}={.spec.template.spec.containers[0].image}{"\n"}{end}' | sed 's/@sha256:\(.\{12\}\).*/@sha256:\1/')
log "rolling restart of: $DEPLOYMENTS"
kubectl -n "$ns" rollout restart deploy $DEPLOYMENTS >/dev/null
status=completed
for d in $DEPLOYMENTS; do
  kubectl -n "$ns" rollout status "deploy/$d" --timeout=1200s >/dev/null || status=failed
done
t1=$(date +%s%3N)
restarts=$(kubectl -n "$ns" get pods -o jsonpath='{range .items[*]}{.metadata.name}={.status.containerStatuses[0].restartCount}{" "}{end}')
id="${SOAK_RUN:-soak-a}-rollout-$t0"
psql_tools -d soak -X -q -v ON_ERROR_STOP=1 -c "insert into occurrences (id, run, type, ws, cohort, started_at, deadline_at, status, completed_at, latency_ms, metrics, detail)
  values ('$id', '${SOAK_RUN:-soak-a}', 'deploy.rollout', null, null, to_timestamp($t0/1000.0), to_timestamp($t1/1000.0), '$status', now(), $((t1 - t0)),
    jsonb_build_object('rolloutMs', $((t1 - t0))), jsonb_build_object('deployments', '$DEPLOYMENTS', 'images', \$i\$$images\$i\$, 'restarts', '$restarts'))"
log "rollout $status after $((t1 - t0)) ms"
[ "$status" = completed ]
