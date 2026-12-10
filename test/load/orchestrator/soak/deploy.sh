#!/usr/bin/env bash
# (Re)deploy the soak exerciser and its ledger database. Idempotent; safe to
# rerun after a product redeploy (occurrences and schedules live in the "soak"
# database, so in-flight hour- and day-long timers are picked up again).
#
#   soak/deploy.sh                      # start or update the exerciser
#   SOAK_RATE=2 soak/deploy.sh          # change the rate multiplier
#   ENGINE_SQL=default SOAK_PG_WORKSPACES=lt-tenant-000,lt-tenant-001 soak/deploy.sh   # Phase B: per-engine records, cohort
#   SOAK_RATE=0 SOAK_SCHEDULES=0 soak/deploy.sh   # idle: only checks (for soak/once.sh smoke runs)
#   soak/deploy.sh stop                 # pause its schedules, scale the exerciser to zero
#
# Env: SOAK_DB (ledger database, default soak; one per comparison keeps it
# clean after a fresh app database), SOAK_RUN (label, default soak-a), SOAK_RATE (default 1), SOAK_SANDBOX
# (default opensandbox), SOAK_PG_WORKSPACES, ENGINE_SQL (Phase B: SQL returning
# the engine of workspace $1; "default" = orchestrator_workspace_engines), PROM_SAMPLES
# (JSON name → PromQL, extra product metrics), STUCK_PROMQL (Phase B: the product's stuck-work
# metric as PromQL), PG_JOBS_SQL. Secrets come from $HARNESS_STATE_DIR/env.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
if [ "${1:-}" = stop ]; then
  # Pause the exerciser's persistent schedules first (they resume when it starts again),
  # so nothing of the soak keeps firing while it is stopped.
  if [ "$(kubectl -n "$LOADTEST_NAMESPACE" get deployment/soak-exerciser -o jsonpath='{.status.readyReplicas}' 2>/dev/null)" -ge 1 ] 2>/dev/null; then
    kubectl -n "$LOADTEST_NAMESPACE" exec deployment/soak-exerciser -- bun /app/exerciser.ts schedules stop || log "soak schedules stop failed"
  fi
  kubectl -n "$LOADTEST_NAMESPACE" scale deployment/soak-exerciser --replicas=0
  exit 0
fi
PGH="$PG_SERVER_NAME.postgres.database.azure.com"
ensure_tools_pod
psql_tools -d postgres -v ON_ERROR_STOP=1 -q -c "select 1" >/dev/null
SOAK_DB=${SOAK_DB:-soak}
psql_tools -d postgres -At -c "select 1 from pg_database where datname = '$SOAK_DB'" | grep -q 1 \
  || psql_tools -d postgres -v ON_ERROR_STOP=1 -q -c "create database $SOAK_DB"
enc() { python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; }
admin="opengeniadmin:$(enc "$PG_ADMIN_PASSWORD")@$PGH:5432"
# The exerciser reads the app and Temporal visibility databases with
# default_transaction_read_only (set by the exerciser itself); it writes only
# to "soak". Admin is used because the app tables are row-level secured for
# the app role.
{
  echo "SOAK_DATABASE_URL=postgres://$admin/$SOAK_DB?sslmode=require"
  echo "APP_DATABASE_URL=postgres://$admin/opengeni?sslmode=require"
  echo "TEMPORAL_VISIBILITY_URL=postgres://$admin/temporal_visibility?sslmode=require"
  [ "${ENGINE_SQL:-}" = default ] && ENGINE_SQL=$SOAK_DEFAULT_ENGINE_SQL
  [ -n "${ENGINE_SQL:-}" ] && echo "ENGINE_SQL=$ENGINE_SQL"
  [ -n "${PROM_SAMPLES:-}" ] && echo "PROM_SAMPLES=$PROM_SAMPLES"
  [ -n "${STUCK_PROMQL:-}" ] && echo "STUCK_PROMQL=$STUCK_PROMQL"
  [ -n "${PG_JOBS_SQL:-}" ] && echo "PG_JOBS_SQL=$PG_JOBS_SQL"
  true
} > "$HARNESS_STATE_DIR/soak.env"
chmod 600 "$HARNESS_STATE_DIR/soak.env"
kubectl -n "$LOADTEST_NAMESPACE" create secret generic soak-credentials --from-env-file="$HARNESS_STATE_DIR/soak.env" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n "$LOADTEST_NAMESPACE" create configmap soak-exerciser-code \
  --from-file=exerciser.ts="$HERE/exerciser.ts" --from-file=schema.sql="$HERE/schema.sql" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
sum=$(cat "$HERE/exerciser.ts" "$HERE/schema.sql" | sha256sum | cut -c1-16)
detect_deployed
sed -e "s#__CODE_SUM__#$sum#" -e "s#__SOAK_RUN__#${SOAK_RUN:-soak-a}#" -e "s#__SOAK_RATE__#${SOAK_RATE:-1}#" \
    -e "s#__SOAK_SANDBOX__#${SOAK_SANDBOX:-opensandbox}#" -e "s#__SOAK_SCHEDULES__#${SOAK_SCHEDULES:-1}#" -e "s#__SOAK_SKIP__#${SOAK_SKIP:-}#" -e "s#__SOAK_PG_WORKSPACES__#${SOAK_PG_WORKSPACES:-}#" \
    -e "s#__ORCH__#$deployed_orch#" "$HARNESS_DIR/k8s/soak-exerciser.yaml" > "$HARNESS_STATE_DIR/soak-exerciser.yaml"
kapply "$HARNESS_STATE_DIR/soak-exerciser.yaml" >/dev/null
kubectl -n "$LOADTEST_NAMESPACE" scale deployment/soak-exerciser --replicas=1 >/dev/null
# The fake model writes its durable ledger to the soak database too.
kubectl -n "$LOADTEST_NAMESPACE" create configmap fake-model-code --from-file=server.ts="$HARNESS_DIR/fake-model/server.ts" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kapply "$HARNESS_DIR/k8s/fake-model.yaml" >/dev/null
# The fake model reads its ledger URL at start: roll it when the ledger database changes.
if [ "$(kubectl -n "$LOADTEST_NAMESPACE" get deployment fake-model -o jsonpath='{.spec.template.metadata.annotations.loadtest/soak-db}')" != "$SOAK_DB" ]; then
  kubectl -n "$LOADTEST_NAMESPACE" patch deployment fake-model --type merge \
    -p "{\"spec\":{\"template\":{\"metadata\":{\"annotations\":{\"loadtest/soak-db\":\"$SOAK_DB\"}}}}}" >/dev/null
fi
fake_model_rollout
kubectl -n "$LOADTEST_NAMESPACE" rollout status deployment/soak-exerciser --timeout=300s >/dev/null
log "soak exerciser running (run=${SOAK_RUN:-soak-a} rate=${SOAK_RATE:-1} engine=$deployed_orch code=$sum)"
