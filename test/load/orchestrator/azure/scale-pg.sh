#!/usr/bin/env bash
# Resize the test PostgreSQL flexible server (REST, inside the test RG only).
# Azure computes shared_buffers once, at provisioning, and keeps it across SKU
# changes, so pass the buffer size you want (8 KiB pages; production uses 25%
# of RAM). It is staged before the resize so the resize restart applies it.
#
#   azure/scale-pg.sh <sku> <tier> [shared_buffers_pages]
#   azure/scale-pg.sh Standard_E8ds_v5 MemoryOptimized 2097152   # 64 GiB, 16 GiB buffers (production shape)
#   azure/scale-pg.sh Standard_D4ds_v5 GeneralPurpose 524288      # back to the suggested size
#
# Logs request/done times to $HARNESS_STATE_DIR/pg-scale.log for the cost log.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../lib/common.sh"
. "$HERE/../lib/kube.sh"
sku=${1:?usage: scale-pg.sh <sku> <tier> [shared_buffers_pages]}
tier=${2:?tier (GeneralPurpose|MemoryOptimized|Burstable)}
buffers=${3:-}
api="api-version=2022-12-01"
if [ -n "$buffers" ]; then
  log "staging shared_buffers=$buffers pages"
  arm PUT "$PG_PATH/configurations/shared_buffers?$api" \
    "{\"properties\":{\"value\":\"$buffers\",\"source\":\"user-override\"}}" >/dev/null
  sleep 20
fi
was=$(arm GET "$PG_PATH?$api" | python3 -c 'import sys,json;print(json.load(sys.stdin)["sku"]["name"])')
requested=$(utc_now)
log "resizing $PG_SERVER_NAME $was → $sku ($tier)"
arm PATCH "$PG_PATH?$api" "{\"sku\":{\"name\":\"$sku\",\"tier\":\"$tier\"}}" >/dev/null
for _ in $(seq 1 180); do
  props=$(arm GET "$PG_PATH?$api")
  state=$(python3 -c 'import sys,json;d=json.loads(sys.argv[1]);print(d["properties"]["state"], d["sku"]["name"])' "$props")
  [ "$state" = "Ready $sku" ] && break
  sleep 10
done
echo "$requested → $(utc_now) postgres $was → $sku state=$state" >> "$HARNESS_STATE_DIR/pg-scale.log"
log "postgres now: $state"
. "$HERE/../lib/sql.sh"
psql_tools -d postgres -At -c "select name, setting from pg_settings where name in ('shared_buffers','max_connections')" >&2 || true
