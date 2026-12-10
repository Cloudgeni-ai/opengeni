#!/usr/bin/env bash
# Postgres and cluster metrics for one load/chaos run.
#
#   collect.sh snapshot <outdir> <label>       SQL snapshot (before/after a run)
#   collect.sh azure <outdir> <fromISO> <toISO> Azure Monitor metrics for the flexible server
#   collect.sh prom <outdir> <fromEpoch> <toEpoch> pod CPU/memory and app metrics from the in-cluster Prometheus
#   collect.sh accounting <outdir> <runName>    lost / double turns for sessions tagged metadata.loadRun
#   collect.sh waits <outdir>                   append one sample of what active Postgres sessions wait on
#
# Everything is read-only against the test environment. Output: JSON/TSV files in <outdir>.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../lib/common.sh"
. "$HERE/../lib/kube.sh"
. "$HERE/../lib/sql.sh"

cmd=${1:?usage: collect.sh snapshot|azure|prom|accounting <outdir> ...}
outdir=${2:?outdir}
mkdir -p "$outdir"

q() { # q <db> <sql>  → tab-separated rows with a header
  psql_tools -d "$1" -X -q -A -F $'\t' -P footer=off -c "$2"
}

snapshot() {
  local label=${1:?label}
  local f="$outdir/sql-$label"
  mkdir -p "$f"
  for db in opengeni temporal; do
    q "$db" "select now() as at, queryid, calls, round(total_exec_time::numeric,1) total_ms, round(mean_exec_time::numeric,3) mean_ms, rows, shared_blks_hit, shared_blks_read, left(regexp_replace(query, '\s+', ' ', 'g'), 220) query
             from pg_stat_statements s join pg_database d on d.oid = s.dbid where d.datname = current_database()
             order by total_exec_time desc limit 60" > "$f/$db-statements.tsv" 2>/dev/null || echo "pg_stat_statements unavailable in $db" > "$f/$db-statements.tsv"
    # Totals over every statement (rates = after − before over the run).
    q "$db" "select now() as at, sum(calls) calls, sum(rows) rows, round(sum(total_exec_time)::numeric,1) total_ms, count(*) entries
             from pg_stat_statements s join pg_database d on d.oid = s.dbid where d.datname = current_database()" > "$f/$db-statements-total.tsv" 2>/dev/null || true
    # Statements touching the background-job engine's schema (pg-boss: opengeni_jobs; DBOS: opengeni_dbos),
    # with their WAL: the job engine's own Postgres cost (RESULTS-dbos-head-to-head.md).
    [ "$db" = opengeni ] && q "$db" "select now() as at, case when query ~* 'opengeni_dbos' then 'dbos' when query ~* 'opengeni_jobs' then 'pgboss' else 'other' end engine,
             sum(calls) calls, sum(rows) rows, sum(wal_bytes) wal_bytes, sum(wal_records) wal_records, round(sum(total_exec_time)::numeric,1) total_ms, count(*) entries
             from pg_stat_statements s join pg_database d on d.oid = s.dbid where d.datname = current_database() group by 2 order by 2" > "$f/$db-statements-engine.tsv" 2>/dev/null || true
    q "$db" "select relname, n_live_tup, n_dead_tup, n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del, seq_scan, idx_scan, autovacuum_count, autoanalyze_count, vacuum_count,
                    last_autovacuum, pg_total_relation_size(relid) total_bytes
             from pg_stat_user_tables order by n_tup_ins + n_tup_upd + n_tup_del desc limit 60" > "$f/$db-tables.tsv"
  done
  q postgres "select coalesce(datname,'-') datname, coalesce(usename,'-') usename, coalesce(nullif(application_name,''),'-') application_name, state, count(*)
              from pg_stat_activity where backend_type = 'client backend' group by 1,2,3,4 order by 5 desc" > "$f/connections.tsv"
  q postgres "select datname, numbackends, xact_commit, xact_rollback, blks_read, blks_hit, tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted, temp_files, temp_bytes, deadlocks, now() at
              from pg_stat_database where datname in ('opengeni','temporal','temporal_visibility')" > "$f/databases.tsv"
  q postgres "select pg_database_size('opengeni') opengeni_bytes, pg_database_size('temporal') temporal_bytes, pg_database_size('temporal_visibility') visibility_bytes" > "$f/sizes.tsv"
  # Server-wide WAL volume (all databases): rate = after − before over the run.
  q postgres "select now() at, wal_records, wal_fpi, wal_bytes, wal_buffers_full from pg_stat_wal" > "$f/wal.tsv" 2>/dev/null || true
  log "sql snapshot $label → $f"
}

# One sample of active client backends by wait event (CPU = not waiting), plus
# commits queued on the database-wide NOTIFY commit lock (pg_database object 0,
# taken at commit by every transaction that called pg_notify). Appends to waits.tsv.
waits() {
  local f="$outdir/waits.tsv"
  [ -f "$f" ] || printf 'at\tusename\twait_type\twait_event\tcount\n' > "$f"
  psql_tools -d postgres -X -q -A -t -F $'\t' -c "
    select to_char(now() at time zone 'utc','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), usename, coalesce(wait_event_type,'CPU'), coalesce(wait_event,'running'), count(*)
      from pg_stat_activity where backend_type = 'client backend' and state = 'active' and pid <> pg_backend_pid() group by 2,3,4
    union all
    select to_char(now() at time zone 'utc','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '*', 'Lock', 'notify_commit_queue', count(*)
      from pg_locks where locktype = 'object' and classid = 'pg_database'::regclass and objid = 0 and not granted" >> "$f"
}

azure() {
  local from=${1:?from} to=${2:?to}
  # Two groups: platform metrics and the database-activity ("enhanced") metrics
  # differ in allowed grains when mixed. Autovacuum metrics only exist at 30-minute
  # grain, so autovacuum comes from the SQL snapshots instead.
  local m1="cpu_percent,memory_percent,iops,read_iops,write_iops,disk_iops_consumed_percentage,disk_queue_depth,active_connections,storage_percent,storage_used,network_bytes_egress,network_bytes_ingress,maximum_used_transactionIDs"
  local m2="tps,xact_commit,numbackends,deadlocks,tup_inserted,tup_updated,tup_deleted"
  arm GET "$PG_PATH/providers/microsoft.insights/metrics?api-version=2018-01-01&metricnames=$m1&timespan=$from/$to&interval=${AZ_INTERVAL:-PT1M}&aggregation=Average,Maximum" > "$outdir/azure-pg-metrics-1.json"
  arm GET "$PG_PATH/providers/microsoft.insights/metrics?api-version=2018-01-01&metricnames=$m2&timespan=$from/$to&interval=${AZ_INTERVAL:-PT1M}&aggregation=Average,Maximum,Total" > "$outdir/azure-pg-metrics-2.json"
  python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2])); a["value"]+=b.get("value",[]); json.dump(a,open(sys.argv[3],"w"))' \
    "$outdir/azure-pg-metrics-1.json" "$outdir/azure-pg-metrics-2.json" "$outdir/azure-pg-metrics.json"
  rm -f "$outdir/azure-pg-metrics-1.json" "$outdir/azure-pg-metrics-2.json"
  python3 - "$outdir/azure-pg-metrics.json" > "$outdir/azure-pg-summary.tsv" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
print("metric\tunit\tavg_of_avg\tmax_of_max\tsum_total\tpoints")
for m in d.get("value", []):
    pts = [p for ts in m.get("timeseries", []) for p in ts.get("data", [])]
    avg = [p["average"] for p in pts if p.get("average") is not None]
    mx = [p["maximum"] for p in pts if p.get("maximum") is not None]
    tot = [p["total"] for p in pts if p.get("total") is not None]
    f = lambda v: f"{v:.2f}" if isinstance(v, float) else str(v)
    print("\t".join([m["name"]["value"], m.get("unit", ""), f(sum(avg) / len(avg)) if avg else "-", f(max(mx)) if mx else "-", f(sum(tot)) if tot else "-", str(len(pts))]))
PY
  log "azure metrics → $outdir/azure-pg-summary.tsv"
}

prom() {
  local from=${1:?from} to=${2:?to}
  local base="/api/v1/namespaces/$LOADTEST_NAMESPACE/services/loadtest-prometheus:9090/proxy/api/v1/query_range"
  local step=15
  declare -A queries=(
    [cpu_cores_by_component]='sum by (component) (label_replace(rate(container_cpu_usage_seconds_total{namespace=~"opengeni|opengeni-platform",pod!="",id=~".*pod[^/]*[.]slice"}[1m]), "component", "$1", "pod", "(.*)-[a-z0-9]+-[a-z0-9]{5}"))'
    [memory_bytes_by_component]='sum by (component) (label_replace(container_memory_working_set_bytes{namespace=~"opengeni|opengeni-platform",pod!="",id=~".*pod[^/]*[.]slice"}, "component", "$1", "pod", "(.*)-[a-z0-9]+-[a-z0-9]{5}"))'
    [node_cpu_cores]='sum by (instance) (rate(container_cpu_usage_seconds_total{id="/"}[1m]))'
    [turns_inflight]='sum(opengeni_turns_inflight)'
    [turn_activities_inflight]='sum(opengeni_turn_worker_activities_inflight)'
    [fake_model_inflight]='sum(fake_model_inflight)'
    [fake_model_repeat_first_requests]='sum(fake_model_repeat_first_requests_total)'
    # Postgres engine hint counters (ba57505 and later; empty before/on Temporal)
    [orchestrator_hints_per_s]='sum(rate(opengeni_orchestrator_hints_total[1m]))'
    [orchestrator_hint_statements_per_s]='sum(rate(opengeni_orchestrator_hint_statements_total[1m]))'
    [orchestrator_events_per_s]='sum by (event) (rate(opengeni_orchestrator_events_total[1m]))'
  )
  for name in "${!queries[@]}"; do
    kubectl get --raw "$base?query=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "${queries[$name]}")&start=$from&end=$to&step=$step" > "$outdir/prom-$name.json" 2>/dev/null || echo '{}' > "$outdir/prom-$name.json"
  done
  python3 - "$outdir" > "$outdir/prom-summary.tsv" <<'PY'
import glob, json, os, sys
print("query\tseries\tavg\tmax\tdelta")
for path in sorted(glob.glob(os.path.join(sys.argv[1], "prom-*.json"))):
    name = os.path.basename(path)[5:-5]
    try:
        res = json.load(open(path))["data"]["result"]
    except Exception:
        continue
    for s in res:
        vals = [float(v[1]) for v in s["values"] if v[1] not in ("NaN", "+Inf")]
        if not vals:
            continue
        label = ",".join(f"{v}" for v in s["metric"].values()) or "all"
        print(f"{name}\t{label}\t{sum(vals)/len(vals):.3f}\t{max(vals):.3f}\t{vals[-1]-vals[0]:.3f}")
PY
  log "prometheus → $outdir/prom-summary.tsv"
  # Postgres orchestrator stage histogram over the whole run (empty on Temporal).
  local inst="/api/v1/namespaces/$LOADTEST_NAMESPACE/services/loadtest-prometheus:9090/proxy/api/v1/query"
  local range=$(( to - from ))
  : > "$outdir/orchestrator-stages.tsv"
  printf 'stage\tquantile\tseconds\n' >> "$outdir/orchestrator-stages.tsv"
  for qn in 0.5 0.95 0.99; do
    local expr="histogram_quantile($qn, sum by (stage, le) (increase(opengeni_orchestrator_stage_seconds_bucket[${range}s])))"
    kubectl get --raw "$inst?query=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$expr")&time=$to" 2>/dev/null \
      | python3 -c 'import sys,json
qn=sys.argv[1]
try:
    res=json.load(sys.stdin)["data"]["result"]
except Exception:
    res=[]
for r in res:
    print("\t".join([r.get("metric", {}).get("stage", "?"), qn, r["value"][1]]))' "$qn" >> "$outdir/orchestrator-stages.tsv" || true
  done
}

accounting() {
  local run=${1:?run name}
  # Every user message of the run's sessions should produce exactly one turn that
  # reached a terminal state; a turn should have one attempt unless a worker died.
  # A human-input turn that resumes has its trigger re-pointed to the
  # user.humanInputResponse event, so a message without a direct trigger match is
  # matched to the turn of the next turn.queued event (counted separately).
  q opengeni "with s as (select id from sessions where metadata->>'loadRun' = '$run'),
    m as (select e.id, e.session_id, e.sequence from session_events e join s on s.id = e.session_id where e.type = 'user.message'),
    t as (select st.* from session_turns st join s on s.id = st.session_id),
    tm0 as (select m.id, m.session_id, m.sequence, count(t.id) n from m left join t on t.trigger_event_id = m.id group by 1, 2, 3),
    retrig as (select tm0.id, t.id turn_id from tm0
          cross join lateral (select q.turn_id from session_events q where q.session_id = tm0.session_id
                and q.type = 'turn.queued' and q.sequence > tm0.sequence order by q.sequence limit 1) nq
          join t on t.id = nq.turn_id
          join session_events te on te.id = t.trigger_event_id and te.type = 'user.humanInputResponse'
          where tm0.n = 0),
    tm as (select tm0.id, tm0.n + (select count(*) from retrig r where r.id = tm0.id) n from tm0),
    a as (select st.id, count(sa.id) attempts, count(*) filter (where sa.closed_at is null) open_attempts
          from t st left join session_turn_attempts sa on sa.turn_id = st.id group by st.id),
    ev as (select e.turn_id, count(*) filter (where e.type = 'turn.completed') completions,
                  count(*) filter (where e.type = 'agent.message.completed' and e.payload->>'phase' = 'final_answer') final_answers
           from session_events e join s on s.id = e.session_id where e.turn_id is not null group by e.turn_id)
    select (select count(*) from s) sessions,
           (select count(*) from m) user_messages,
           (select count(*) from tm where n = 0) messages_without_turn,
           (select count(*) from retrig) messages_turn_retriggered_by_human_input,
           (select count(*) from tm where n > 1) messages_with_multiple_turns,
           (select count(*) from t) turns,
           (select count(*) from t where status not in ('completed','failed','cancelled','superseded','withdrawn_for_edit')) turns_not_terminal,
           (select string_agg(status || '=' || c, ',') from (select status, count(*) c from t group by 1) x) turn_status,
           (select count(*) from a where attempts > 1) turns_with_retried_attempts,
           (select coalesce(max(attempts),0) from a) max_attempts,
           (select count(*) from a where open_attempts > 0) turns_with_open_attempts,
           (select count(*) from ev where completions > 1) turns_completed_twice,
           (select count(*) from ev where final_answers > 1) turns_with_duplicate_final_answer" > "$outdir/accounting.tsv"
  q opengeni "select st.status, count(*) from session_turns st join sessions s on s.id = st.session_id
              where s.metadata->>'loadRun' = '$run' and st.status not in ('completed','cancelled') group by 1" > "$outdir/accounting-nonterminal.tsv"
  log "accounting $run → $outdir/accounting.tsv"
}

shift 2
case "$cmd" in
  snapshot) snapshot "$@" ;;
  azure) azure "$@" ;;
  prom) prom "$@" ;;
  accounting) accounting "$@" ;;
  waits) waits ;;
  *) echo "unknown command $cmd" >&2; exit 2 ;;
esac
