#!/usr/bin/env bash
# DIAGNOSTIC ONLY (test environment): switch off the hot session-list NOTIFY
# triggers to measure how much of the load ceiling comes from Postgres's
# database-wide NOTIFY commit lock. With them disabled, live session-list
# updates in the web UI stop (the API's polling fallback still works), so
# always re-enable after the diagnostic run. Never use outside the test env.
#
#   deploy/notify-triggers.sh status|disable|enable
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../lib/common.sh"
. "$HERE/../lib/kube.sh"
. "$HERE/../lib/sql.sh"
action=${1:?usage: notify-triggers.sh status|disable|enable}
triggers=(
  "sessions sessions_list_update"
  "sessions sessions_list_projection_update"
  "sessions sessions_list_connection_wait_update_v1"
  "session_turns session_turns_list_insert_delete"
  "session_turns session_turns_list_attention_update"
)
case "$action" in
  disable|enable)
    word=$( [ "$action" = disable ] && echo DISABLE || echo ENABLE )
    sql="set lock_timeout = '10s';"
    for t in "${triggers[@]}"; do read -r tbl trg <<<"$t"; sql+=" alter table public.$tbl $word trigger $trg;"; done
    psql_tools -d opengeni -v ON_ERROR_STOP=1 -q -c "begin; $sql commit;"
    log "notify triggers: $action"
    ;;
  status) ;;
  *) echo "unknown action $action" >&2; exit 2 ;;
esac
psql_tools -d opengeni -At -F' ' -c "select c.relname, t.tgname, case t.tgenabled when 'D' then 'DISABLED' else 'enabled' end
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  where t.tgname in ('sessions_list_update','sessions_list_projection_update','sessions_list_connection_wait_update_v1','session_turns_list_insert_delete','session_turns_list_attention_update') order by 1,2"
