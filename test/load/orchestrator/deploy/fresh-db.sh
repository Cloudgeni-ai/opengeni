#!/usr/bin/env bash
# Start the next run on a fresh application database, keeping the current one.
#
#   deploy/fresh-db.sh <suffix>      # e.g. p3: opengeni → opengeni_p3
#
# Scales the Opengeni workloads to zero, renames `opengeni` (and, with
# TEMPORAL_TOO=1, `temporal` and `temporal_visibility`) to <name>_<suffix>,
# creates an empty `opengeni` with the same encoding and grants, runs the
# database bootstrap and moves tenants.json aside so deploy/tenants.sh seeds new
# tenants. Nothing is dropped: rename back to restore. Then deploy as usual,
# call the API once (configured key membership) and run deploy/tenants.sh.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
suffix=${1:?usage: fresh-db.sh <suffix>}
dbs="opengeni"; [ "${TEMPORAL_TOO:-0}" = 1 ] && dbs="opengeni temporal temporal_visibility"
kubectl -n "$APP_NAMESPACE" scale deploy --all --replicas=0 >/dev/null
kubectl -n "$APP_NAMESPACE" wait --for=delete pod -l app.kubernetes.io/instance=opengeni --timeout=300s >/dev/null 2>&1 || true
ensure_tools_pod >/dev/null
for db in $dbs; do
  psql_tools -d postgres -v ON_ERROR_STOP=1 -q -At \
    -c "select count(pg_terminate_backend(pid)) from pg_stat_activity where datname = '$db' and pid <> pg_backend_pid()" \
    -c "ALTER DATABASE $db RENAME TO ${db}_$suffix" >/dev/null
  log "renamed $db → ${db}_$suffix"
done
[ "${TEMPORAL_TOO:-0}" = 1 ] && : > "$HARNESS_STATE_DIR/temporal-db-replaced"
psql_tools -d postgres -v ON_ERROR_STOP=1 -q \
  -c "CREATE DATABASE opengeni OWNER opengeniadmin ENCODING 'UTF8' LC_COLLATE 'en_US.utf8' LC_CTYPE 'en_US.utf8' TEMPLATE template0" \
  -c "GRANT CONNECT ON DATABASE opengeni TO opengeni_app"
"$HERE/bootstrap-db.sh"
[ -f "$HARNESS_STATE_DIR/tenants.json" ] && mv "$HARNESS_STATE_DIR/tenants.json" "$HARNESS_STATE_DIR/tenants-$suffix.json"
log "fresh opengeni database ready (previous one kept as opengeni_$suffix)"
