#!/usr/bin/env bash
# Background-job recovery after a worker kill, on either Postgres job engine.
#
#   chaos/job-recovery.sh <outdir> [seconds]    # start just before the kill
#
# Snapshots the jobs running at start (pg-boss: `opengeni_jobs.job` rows in
# state active; DBOS: PENDING runs on the opengeni-* queues with their
# executor) into job-recovery-start.tsv, then polls those jobs every second
# for <seconds> (default 300) into job-recovery-poll.tsv. Afterwards
# `chaos/job-recovery.py <outdir>` reports, from the kill time in
# action.json, which jobs the killed worker held (pg-boss: started again
# after the kill; DBOS: recovered onto another executor) and when each was
# retried and finished.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
. "$ROOT/lib/common.sh"
. "$ROOT/lib/kube.sh"
. "$ROOT/lib/sql.sh"
out=${1:?outdir} seconds=${2:-300}
q() { psql_tools -d opengeni -X -q -A -t -F $'\t' -c "$1"; }
engine=$(q "select case when to_regclass('opengeni_dbos.workflow_status') is not null then 'dbos'
                         when to_regclass('opengeni_jobs.job') is not null then 'pgboss' else 'none' end")
echo "$engine" > "$out/job-recovery-engine.txt"
if [ "$engine" = pgboss ]; then
  q "select (extract(epoch from now())*1000)::bigint, id, coalesce(data->>'workflowType', name), data->>'step', state, retry_count,
            (extract(epoch from started_on)*1000)::bigint from opengeni_jobs.job where state = 'active'" > "$out/job-recovery-start.tsv"
  ids=$(cut -f2 "$out/job-recovery-start.tsv" | sed "s/.*/'&'/" | paste -sd, -)
  poll="select (extract(epoch from now())*1000)::bigint, id, state, retry_count, (extract(epoch from started_on)*1000)::bigint,
               (extract(epoch from completed_on)*1000)::bigint from opengeni_jobs.job where id::text in (${ids:-''})"
else
  q "select (extract(epoch from now())*1000)::bigint, workflow_uuid, attributes->>'workflowType', queue_name, executor_id, coalesce(recovery_attempts,0),
            started_at_epoch_ms from opengeni_dbos.workflow_status where status = 'PENDING' and queue_name like 'opengeni-%'" > "$out/job-recovery-start.tsv"
  ids=$(cut -f2 "$out/job-recovery-start.tsv" | sed "s/.*/'&'/" | paste -sd, -)
  poll="select (extract(epoch from now())*1000)::bigint, w.workflow_uuid, w.status, coalesce(w.recovery_attempts,0), w.executor_id, w.updated_at,
               (select max(o.started_at_epoch_ms) from opengeni_dbos.operation_outputs o where o.workflow_uuid = w.workflow_uuid)
        from opengeni_dbos.workflow_status w where w.workflow_uuid in (${ids:-''})"
fi
: > "$out/job-recovery-poll.tsv"
end=$(( $(date +%s) + seconds ))
while [ "$(date +%s)" -lt "$end" ]; do
  q "$poll" >> "$out/job-recovery-poll.tsv" 2>/dev/null || true
  sleep 1
done
