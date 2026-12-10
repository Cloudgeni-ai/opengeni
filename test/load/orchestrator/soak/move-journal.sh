#!/usr/bin/env bash
# In-cluster journal of per-workspace engine moves, independent of the
# operator's machine: a loop in the loadtest-tools pod polls
# orchestrator_workspace_engines every 5 s and appends every change (new row,
# state/effective/settled change, row deleted) to soak.move_journal, so the
# switch and settle times of a move survive a lost local watcher.
#
#   soak/move-journal.sh start     # (re)start the loop in the tools pod
#   soak/move-journal.sh stop
#   soak/move-journal.sh show [since]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
cmd=${1:-show}
pod=loadtest-tools
ns=$LOADTEST_NAMESPACE
case "$cmd" in
start)
  psql_tools -d "${SOAK_DB:-soak}" -X -q -v ON_ERROR_STOP=1 -c "create table if not exists move_journal (
    at timestamptz not null default now(), workspace_id uuid not null, present boolean not null,
    engine text, state text, effective_at timestamptz, settled_at timestamptz)"
  kubectl -n "$ns" exec -i "$pod" -- bash -c 'cat > /tmp/move-journal.sh' <<'LOOP'
#!/usr/bin/env bash
# Runs in loadtest-tools: snapshot the engine rows, record differences.
prev=""
while :; do
  cur=$(psql -d opengeni -X -At -F'|' -c "select workspace_id, engine, state, coalesce(effective_at::text,''), coalesce(settled_at::text,'') from orchestrator_workspace_engines order by 1" 2>/dev/null) || { sleep 5; continue; }
  if [ "$cur" != "$prev" ]; then
    sql=""
    while IFS='|' read -r ws eng st eff set; do
      [ -n "$ws" ] || continue
      grep -qxF "$ws|$eng|$st|$eff|$set" <<<"$prev" && continue
      sql+="insert into move_journal (workspace_id, present, engine, state, effective_at, settled_at) values ('$ws', true, '$eng', '$st', nullif('$eff','')::timestamptz, nullif('$set','')::timestamptz);"
    done <<<"$cur"
    while IFS='|' read -r ws _; do
      [ -n "$ws" ] || continue
      grep -q "^$ws|" <<<"$cur" || sql+="insert into move_journal (workspace_id, present) values ('$ws', false);"
    done <<<"$prev"
    [ -z "$sql" ] || psql -d "${SOAK_DB:-soak}" -X -q -c "$sql" >/dev/null 2>&1
    prev=$cur
  fi
  sleep 5
done
LOOP
  kubectl -n "$ns" exec "$pod" -- bash -c 'f=/tmp/move-journal.pid; [ -f $f ] && kill "$(cat $f)" 2>/dev/null; chmod +x /tmp/move-journal.sh; nohup /tmp/move-journal.sh >/dev/null 2>&1 & echo $! > $f; echo started $!'
  ;;
stop) kubectl -n "$ns" exec "$pod" -- bash -c 'f=/tmp/move-journal.pid; [ -f $f ] && kill "$(cat $f)" 2>/dev/null && rm -f $f && echo stopped || echo not running' ;;
show)
  since=${2:-1970-01-01}
  psql_tools -d "${SOAK_DB:-soak}" -X -P pager=off -c "select to_char(at, 'MM-DD HH24:MI:SS') at, workspace_id, present, engine, state,
      to_char(effective_at, 'HH24:MI:SS.MS') effective, to_char(settled_at, 'HH24:MI:SS.MS') settled
    from move_journal where at >= '$since' order by at"
  ;;
*) echo "usage: soak/move-journal.sh start|stop|show [since]" >&2; exit 2 ;;
esac
