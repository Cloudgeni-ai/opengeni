#!/usr/bin/env bash
# Background-job latency on the Postgres engine, per workflow type, for jobs
# created in a window. Works on both job engines and picks the one the
# database has: pg-boss (`opengeni_jobs.job`, one job per step) or DBOS
# Transact (`opengeni_dbos.workflow_status`, one run per job plus
# continuation runs, with its steps in `operation_outputs`).
#
#   metrics/jobs.sh <outdir> <fromISO> <toISO>     → <outdir>/jobs.tsv
#
# start_ms: job start → its first step's handler starts, for workflow starts
#   that were due at once (not delayed): pg-boss first job of a run
#   (started_on − created_on); DBOS first run of a workflow
#   (first operation_outputs.started_at − created_at).
# step_wait_ms (pg-boss only, every step job): due → fetched.
# run_ms: first step start → last step completion of the run.
# retried: runs with a retried or recovered step (pg-boss retry_count > 0;
#   DBOS recovery_attempts > 1).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../lib/common.sh"
. "$HERE/../lib/kube.sh"
. "$HERE/../lib/sql.sh"
out=${1:?outdir} from=${2:?fromISO} to=${3:?toISO}
mkdir -p "$out"
q() { psql_tools -d "${JOBS_DB:-opengeni}" -X -q -A -F $'\t' -P footer=off -v ON_ERROR_STOP=1 -c "$1"; }
pct() { echo "round((percentile_cont($1) within group (order by $2)${3:+ filter (where $3)})::numeric, 0)"; }
engine=$(q "select case when to_regclass('opengeni_dbos.workflow_status') is not null then 'dbos'
                         when to_regclass('opengeni_jobs.job') is not null then 'pgboss' else 'none' end" | tail -1)
case "$engine" in
  pgboss)
    # Every step job of a run carries the run's runId (cron-sent jobs carry
    # none and are a run of one job). A run's first job is its earliest job.
    q "with j as (
         select id, coalesce(data->>'workflowType', name) wt, coalesce(data->>'runId', id::text) rk,
                created_on, start_after, started_on, completed_on, retry_count
         from opengeni_jobs.job where name like 'opengeni-%' and created_on >= '$from' and created_on < '$to'),
       r as (select j.*, row_number() over (partition by rk order by created_on, id) rn,
                case when bool_or(completed_on is null) over (partition by rk) then null
                     else max(completed_on) over (partition by rk) end done,
                max(retry_count) over (partition by rk) retries
             from j),
       f as (select r.*,
                extract(epoch from started_on - greatest(created_on, start_after)) * 1000 start_ms,
                start_after > created_on + interval '1 second' delayed,
                extract(epoch from done - started_on) * 1000 run_ms
             from r where rn = 1)
     select 'pgboss' engine, wt, count(*) runs,
       $(pct 0.5 start_ms "not delayed") start_p50, $(pct 0.95 start_ms "not delayed") start_p95,
       $(pct 0.99 start_ms "not delayed") start_p99,
       count(*) filter (where delayed) delayed_runs,
       (select $(pct 0.5 "extract(epoch from j2.started_on - greatest(j2.created_on, j2.start_after)) * 1000") from j j2 where j2.wt = f.wt and j2.started_on is not null) step_wait_p50,
       (select $(pct 0.95 "extract(epoch from j2.started_on - greatest(j2.created_on, j2.start_after)) * 1000") from j j2 where j2.wt = f.wt and j2.started_on is not null) step_wait_p95,
       $(pct 0.5 run_ms) run_p50, $(pct 0.95 run_ms) run_p95,
       count(*) filter (where retries > 0) retried, count(*) filter (where done is null) unfinished,
       (select count(*) from j j2 where j2.wt = f.wt) step_jobs
     from f group by rollup (wt) order by wt nulls first" > "$out/jobs.tsv"
    ;;
  dbos)
    q "with w as (
         select coalesce(attributes->>'workflowType', '(cron) ' || name) wt, coalesce((attributes->>'start')::boolean, false) is_start, workflow_uuid,
                created_at, coalesce(delay_until_epoch_ms, 0) delay_until, started_at_epoch_ms, status, coalesce(recovery_attempts, 0) recovery_attempts
         from opengeni_dbos.workflow_status
         where queue_name like 'opengeni-%'
           and created_at >= (extract(epoch from '$from'::timestamptz) * 1000)::bigint
           and created_at < (extract(epoch from '$to'::timestamptz) * 1000)::bigint),
       s as (select o.workflow_uuid, min(o.started_at_epoch_ms) first_step, max(o.completed_at_epoch_ms) last_step
             from opengeni_dbos.operation_outputs o join w using (workflow_uuid) group by 1),
       f as (select w.*, s.first_step, s.last_step, (s.first_step - greatest(w.created_at, w.delay_until)) start_ms,
                    (s.last_step - s.first_step) run_ms
             from w left join s using (workflow_uuid))
     select 'dbos' engine, wt, count(*) filter (where is_start) runs,
       $(pct 0.5 start_ms "is_start and delay_until <= created_at + 1000") start_p50,
       $(pct 0.95 start_ms "is_start and delay_until <= created_at + 1000") start_p95,
       $(pct 0.99 start_ms "is_start and delay_until <= created_at + 1000") start_p99,
       count(*) filter (where is_start and delay_until > created_at + 1000) delayed_runs,
       $(pct 0.5 "started_at_epoch_ms - greatest(created_at, delay_until)" "started_at_epoch_ms is not null") dequeue_p50,
       $(pct 0.95 "started_at_epoch_ms - greatest(created_at, delay_until)" "started_at_epoch_ms is not null") dequeue_p95,
       $(pct 0.5 run_ms "is_start") run_p50, $(pct 0.95 run_ms "is_start") run_p95,
       count(*) filter (where recovery_attempts > 1) retried, count(*) filter (where status in ('ENQUEUED','PENDING','DELAYED')) unfinished,
       count(*) all_runs
     from f group by rollup (wt) order by wt nulls first" > "$out/jobs.tsv"
    ;;
  *) echo "no job engine schema" > "$out/jobs.tsv" ;;
esac
log "jobs ($engine) → $out/jobs.tsv"
