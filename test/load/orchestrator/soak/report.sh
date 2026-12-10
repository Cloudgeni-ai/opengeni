#!/usr/bin/env bash
# Soak report from the soak ledger (database "soak"), as Markdown tables:
#   1. per occurrence type (and cohort/engine): started, completed, failed,
#      lost, stuck, still running, double, headline latency p50/p95/p99;
#   2. per metric (dispatch, TTFE, timer lateness, fire delay, cancel-to-stop,
#      ...) p50/p95/p99;
#   3. API latency per operation; 4. DB load rates; 5. stuck-work scan maxima.
#
#   soak/report.sh [since-UTC] [until-UTC]     # default: the whole run
#   SOAK_RUN=soak-a GROUP=cohort soak/report.sh  # GROUP: none|cohort|engine|move (start>end engine)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
since="${1:-1970-01-01}" until="${2:-2999-01-01}" run="${SOAK_RUN:-soak-a}" group="${GROUP:-none}"
case "$group" in none) g="'all'";; cohort) g="cohort";; engine) g="coalesce(engine,'-')";;
  move) g="coalesce(detail->>'engineAtStart', engine, '-') || '>' || coalesce(engine,'-')";; *) echo "GROUP none|cohort|engine|move" >&2; exit 2;; esac
q() { psql_tools -d "${SOAK_DB:-soak}" -X -q --csv -v ON_ERROR_STOP=1 -c "$1"; }
md() { python3 -c '
import csv, sys
rows = list(csv.reader(sys.stdin))
if not rows: sys.exit()
print("| " + " | ".join(rows[0]) + " |"); print("|" + "---|" * len(rows[0]))
for r in rows[1:]: print("| " + " | ".join(x if x != "" else "–" for x in r) + " |")
print()'; }
W="run = '$run' and started_at >= '$since' and started_at < '$until'"
echo "### Occurrences by type ($run, $since → $until, group=$group)"; echo
q "select type, $g as grp, count(*) started,
  count(*) filter (where status='completed') completed, count(*) filter (where status='failed') failed,
  count(*) filter (where status='lost') lost, count(*) filter (where status='stuck') stuck,
  count(*) filter (where status='running') running, count(*) filter (where double) double,
  round(percentile_cont(0.5) within group (order by latency_ms)::numeric) p50_ms,
  round(percentile_cont(0.95) within group (order by latency_ms)::numeric) p95_ms,
  round(percentile_cont(0.99) within group (order by latency_ms)::numeric) p99_ms
  from occurrences where $W group by 1, 2 order by 1, 2" | md
# Effective window (the run's first occurrence when no "since" was given).
wfrom=$(psql_tools -d "${SOAK_DB:-soak}" -At -c "select greatest('$since'::timestamptz, (select min(started_at) from occurrences where run = '$run'))")
wto=$(psql_tools -d "${SOAK_DB:-soak}" -At -c "select least('$until'::timestamptz, now())")
echo "### Load actually offered (app database, all workspaces, 1-minute buckets)"; echo
psql_tools -d opengeni -X -q --csv -v ON_ERROR_STOP=1 -c "set default_transaction_read_only = on;
  with t as (select turn_id, min(occurred_at) filter (where type = 'turn.started') s,
      max(occurred_at) filter (where type in ('turn.completed','turn.failed','turn.cancelled','turn.superseded')) e
    from session_events where occurred_at >= '$wfrom' and occurred_at < '$wto' and turn_id is not null
      and type in ('turn.started','turn.completed','turn.failed','turn.cancelled','turn.superseded') group by turn_id),
  m as (select generate_series(date_trunc('minute', '$wfrom'::timestamptz) + interval '1 minute', '$wto'::timestamptz, interval '1 minute') at),
  c as (select m.at, count(t.turn_id) filter (where t.s <= m.at and coalesce(t.e, 'infinity') > m.at) running,
      count(t.turn_id) filter (where t.s > m.at - interval '1 minute' and t.s <= m.at) started from m left join t on t.s <= m.at and coalesce(t.e, 'infinity') > m.at - interval '1 minute' group by m.at)
  select count(*) minutes, round(avg(running)::numeric,1) running_turns_avg, max(running) running_turns_max,
    round((avg(started)/60)::numeric,3) turn_starts_per_s_avg, round((max(started)/60.0)::numeric,3) turn_starts_per_s_peak_minute,
    sum(started) turns_started from c" | md
echo "### Stage and behaviour metrics (completed occurrences, ms)"; echo
q "select m.key as metric, $g as grp, string_agg(distinct o.type, ',') as types, count(*) n,
  round(percentile_cont(0.5) within group (order by m.value::text::float8)::numeric) p50,
  round(percentile_cont(0.95) within group (order by m.value::text::float8)::numeric) p95,
  round(percentile_cont(0.99) within group (order by m.value::text::float8)::numeric) p99,
  round(max(m.value::text::float8)::numeric) max
  from occurrences o, jsonb_each(o.metrics) m
  where ($W and o.status in ('completed','failed') and jsonb_typeof(m.value) = 'number'
    and m.key in ('apiAcceptMs','apiMs','queuedMs','dispatchMs','startToModelMs','modelLedgerMs','ttfeMs','turnMs',
                  'timerLatenessMs','wakeToTurnMs','fireDelayMs','nominalToTurnStartMs','cancelToStopMs','responseToResumeMs',
                  'expiryLatenessMs','parentWakeMs','childDispatchMs','childTurnMs','continuationDelayMs','contentArchivedMs',
                  'firstByteMs','deletionMs','restoreMs','titleMs','retries','answerApiMs','pauseApiMs')
    or (m.key like 'phase\\_%' and $W and o.status in ('completed','failed') and jsonb_typeof(m.value) = 'number'))
  group by 1, 2 order by 1, 2" | md
echo "### API latency (exerciser client side, ms)"; echo
q "with x as (select s.at, k.key op, (k.value->>'n')::int n, (k.value->>'p50')::float8 p50, (k.value->>'p95')::float8 p95, (k.value->>'p99')::float8 p99
  from samples s, jsonb_each(s.data) k where s.kind = 'api' and s.at >= '$since' and s.at < '$until' and jsonb_typeof(k.value) = 'object')
  select op, sum(n) calls, round((sum(p50*n)/nullif(sum(n),0))::numeric) p50_wavg, round(max(p95)::numeric) p95_max_minute,
  round((percentile_cont(0.5) within group (order by p99))::numeric) p99_median_minute from x group by 1 order by 2 desc" | md
echo "### Postgres load (from 1-minute samples)"; echo
q "with d as (select at, (data->>'xacts')::float8 x, (data->>'statements')::float8 st, (data->>'wal_bytes')::float8 w,
  (data->>'connections')::int c, (data->>'lock_waits')::int lw, (data->>'locks_not_granted')::int lng, (data->>'notify_queue_waits')::int nq
  from samples where kind = 'db' and at >= '$since' and at < '$until' and data ? 'xacts'),
  r as (select at, c, lw, lng, nq, (x - lag(x) over w) / extract(epoch from at - lag(at) over w) xps,
    (st - lag(st) over w) / extract(epoch from at - lag(at) over w) sps, (w - lag(w) over w) / extract(epoch from at - lag(at) over w) wps
    from d window w as (order by at))
  select count(*) samples, round(avg(xps)::numeric,1) xacts_s_avg, round(max(xps)::numeric,1) xacts_s_max,
   round(avg(sps)::numeric,1) stmts_s_avg, round(max(sps)::numeric,1) stmts_s_max,
   round((avg(wps)/1024)::numeric,1) wal_kib_s_avg, round((max(wps)/1024)::numeric,1) wal_kib_s_max,
   round(avg(c)::numeric,1) conns_avg, max(c) conns_max, max(lw) lock_waits_max, max(lng) locks_not_granted_max, max(nq) notify_queue_waits_max
  from r where xps >= 0" | md
echo "### What active connections wait on (1-minute samples; count of samples where seen, max at once)"; echo
q "select k.key as wait, count(*) samples_seen, max(k.value::text::int) max_at_once
  from samples s, jsonb_each(case when jsonb_typeof(s.data->'waits') = 'object' then s.data->'waits' else '{}'::jsonb end) k where s.kind = 'db' and s.at >= '$since' and s.at < '$until' group by 1 order by 2 desc limit 15" | md
echo "### Hot tables: growth, dead tuples and autovacuum over the window"; echo
q "with f as (select data from samples where kind = 'tables' and at >= '$since' and at < '$until' order by at limit 1),
  l as (select data from samples where kind = 'tables' and at >= '$since' and at < '$until' order by at desc limit 1),
  a as (select t->>'relname' rel, (t->>'writes')::bigint w, (t->>'autovacuums')::int av, (t->>'autoanalyzes')::int aa, (t->>'bytes')::bigint b from f, jsonb_array_elements(f.data->'tables') t),
  b as (select t->>'relname' rel, (t->>'writes')::bigint w, (t->>'autovacuums')::int av, (t->>'autoanalyzes')::int aa, (t->>'bytes')::bigint b, (t->>'dead')::bigint dead, (t->>'live')::bigint live from l, jsonb_array_elements(l.data->'tables') t)
  select b.rel, b.w - coalesce(a.w, 0) writes, b.live, b.dead, round(100.0 * b.dead / greatest(b.live + b.dead, 1), 1) dead_pct,
    b.av - coalesce(a.av, 0) autovacuums, b.aa - coalesce(a.aa, 0) autoanalyzes, round(b.b / 1048576.0) size_mib, round((b.b - coalesce(a.b, b.b)) / 1048576.0) growth_mib
  from b left join a using (rel) order by 2 desc" | md
echo "### API, worker and Temporal CPU (cores) and memory (MiB) per workload (1-minute samples)"; echo
q "with x as (select s.at, k.key workload, (k.value->>'cpu')::float8 cpu, (k.value->>'memMiB')::float8 mem, (k.value->>'pods')::float8 pods
  from samples s, jsonb_each(s.data) k where s.kind = 'resources' and s.at >= '$since' and s.at < '$until')
  select workload, round(avg(pods)::numeric,1) pods, round(avg(cpu)::numeric,3) cpu_avg,
   round((percentile_cont(0.95) within group (order by cpu))::numeric,3) cpu_p95, round(max(cpu)::numeric,3) cpu_max,
   round(avg(mem)::numeric) mem_avg, round(max(mem)::numeric) mem_max
  from x where workload !~ '^opengeni-loadtest/(loadgen|loadtest-tools)' group by 1 order by 1" | md
if [ "${AZURE:-1}" = 1 ] && [ -n "${PG_PATH:-}" ] && command -v arm >/dev/null 2>&1; then
  echo "### Azure Monitor: flexible server (whole server, includes the soak ledger and Temporal)"; echo
  azfrom=$( [ "$since" = 1970-01-01 ] && psql_tools -d "${SOAK_DB:-soak}" -At -c "select to_char(min(started_at) at time zone 'utc','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from occurrences where run = '$run'" || echo "$since")
  azto=$( [ "$until" = 2999-01-01 ] && date -u +%Y-%m-%dT%H:%M:%SZ || echo "$until")
  tmp=$(mktemp -d); AZ_INTERVAL=${AZ_INTERVAL:-PT5M} "$HERE/../metrics/collect.sh" azure "$tmp" "$azfrom" "$azto" >/dev/null 2>&1 \
    && python3 -c 'import csv,sys
rows=list(csv.reader(open(sys.argv[1]),delimiter="\t"))
print("| "+" | ".join(rows[0])+" |"); print("|"+"---|"*len(rows[0]))
[print("| "+" | ".join(r)+" |") for r in rows[1:]]; print()' "$tmp/azure-pg-summary.tsv" || echo "(Azure Monitor query failed)"
  rm -rf "$tmp"
fi
echo "### Stuck-work scan (max over the window)"; echo
q "select k.key as check, max(k.value::text::int) max_seen, count(*) filter (where k.value::text::int > 0) samples_nonzero, count(*) samples
  from samples s, jsonb_each(s.data) k where s.kind = 'stuck' and s.at >= '$since' and s.at < '$until' and jsonb_typeof(k.value) = 'number' group by 1 order by 1" | md
echo "### Product metrics from Prometheus (stuck-work checker, orchestrator stages, drain; max and last over the window)"; echo
q "with x as (select s.at, n.key metric, l.key labels, l.value::text::float8 v
    from samples s, jsonb_each(s.data) n, jsonb_each(case when jsonb_typeof(n.value) = 'object' then n.value else '{}'::jsonb end) l
    where s.kind = 'prom' and s.at >= '$since' and s.at < '$until')
  select metric, labels, round(max(v)::numeric, 3) max, round((array_agg(v order by at desc))[1]::numeric, 3) last, count(*) samples
  from x group by 1, 2 order by 1, 2" | md
echo "### Lost, stuck and failed occurrences (latest 30)"; echo
q "select id, type, status, started_at, left(detail::text, 160) detail from occurrences where $W and status in ('lost','stuck','failed') order by started_at desc limit 30" | md
