#!/usr/bin/env bash
# One-screen soak health check: occurrence outcomes per cohort since a time,
# non-completed and double occurrences, stuck-work checker values and
# repairs, pod restarts and the exerciser's latest errors.
#
#   SOAK_RUN=soak-b soak/health.sh [since, default 3 hours ago]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
since=${1:-$(date -u -d '3 hours ago' +%FT%TZ)}
run=${SOAK_RUN:-soak-b}
q() { psql_tools -d soak -X -P pager=off -c "$1"; }
echo "# soak health $run since $since (now $(date -u +%FT%TZ))"
q "select cohort, status, count(*) n, count(*) filter (where double) dbl from occurrences
   where run = '$run' and started_at >= '$since' group by 1, 2 order by 1, 2"
q "select to_char(started_at, 'MM-DD HH24:MI:SS') started, type, cohort, ws, status, double,
     left(detail::text, 160) detail from occurrences
   where run = '$run' and (status not in ('completed', 'running') or double) order by started_at desc limit 20"
q "select to_char(at, 'MM-DD HH24:MI') at,
     (select jsonb_object_agg(k, v) from jsonb_each(data->'stuck_now') x(k, v) where v::text <> '0') stuck_now,
     (select jsonb_object_agg(k, v) from jsonb_each(data->'stuck_found_total') x(k, v) where v::text <> '0') found_total,
     data->'stuck_check_age_s' check_age_s
   from samples where kind = 'prom' order by at desc limit 1"
q "select to_char(at, 'MM-DD HH24:MI') at, data from samples where kind = 'stuck' order by at desc limit 1"
q "select to_char(at, 'MM-DD HH24:MI:SS') at, level, left(msg, 200) msg from soak_log
   where level <> 'info' and at >= '$since' order by at desc limit 10"
kubectl get pods -A --no-headers | awk '$5 != "0" || $4 != "Running" {print}' | grep -v Completed || true
