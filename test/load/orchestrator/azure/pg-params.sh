#!/usr/bin/env bash
# Observability server parameters on the test flexible server (all dynamic, no
# restart): statement stats, autovacuum logging, I/O timing, Azure Monitor
# database-activity metrics (tps, tuples, deadlocks). Idempotent.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
for kv in pg_stat_statements.track=top log_autovacuum_min_duration=0 track_io_timing=on metrics.collector_database_activity=on; do
  k="${kv%%=*}" v="${kv#*=}"
  cur="$(arm GET "$PG_PATH/configurations/$k?api-version=2022-12-01" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"]["value"])')"
  if [ "$cur" = "$v" ]; then log "$k=$v (already)"; continue; fi
  log "$k: $cur -> $v"
  arm PUT "$PG_PATH/configurations/$k?api-version=2022-12-01" "{\"properties\":{\"value\":\"$v\",\"source\":\"user-override\"}}" >/dev/null
  for _ in $(seq 1 30); do
    cur="$(arm GET "$PG_PATH/configurations/$k?api-version=2022-12-01" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"]["value"])')"
    [ "$cur" = "$v" ] && break; sleep 10
  done
done
