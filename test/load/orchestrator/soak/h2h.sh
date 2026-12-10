#!/usr/bin/env bash
# Head-to-head run of one Postgres-orchestrator design (RESULTS-dbos-head-to-head.md).
# Run after the cutover rehearsal (chaos/cutover.sh ROLLBACK=0) has moved the
# deployment to postgres, with the same steps for every design:
#   1. Postgres-only deploy (Temporal removed)
#   2. idle cost: nothing but the product's own crons for IDLE_SECONDS (600),
#      SQL snapshots around it → <PREFIX>-idle/idle.tsv
#   3. nodes → NODES (7); soak block: the soak exerciser alone (every workflow
#      type, SOAK_RATE 1, own ledger database) for SOAK_SECONDS (1800) on
#      SOAK_TURNS (6) turn workers, then soak report + per-type job latency;
#      VACUUM ANALYZE
#   4. load levels LEVELS (1 1.5 2 3 5; run-level.sh sizing), no exerciser and
#      its schedules paused (soak/deploy.sh stop); stops after the first
#      saturated level (API errors, message → turn start p95 > SAT_P95_MS
#      (10000), or Postgres not accepting connections)
#   5. chaos CHAOS with the exerciser back at CHAOS_SOAK_RATE (0.25), JOB_BURST
#      for the control-worker kill; soak report for the chaos window
#
#   IMAGE_TAG=1b32dc6 PREFIX=H2H-A SOAK_DB=soak_h2h_a SOAK_RUN=h2h-a soak/h2h.sh
#
# Steps can be skipped: SKIP_DEPLOY, SKIP_IDLE, SKIP_SOAK, SKIP_LEVELS, SKIP_CHAOS.
# WARMUP_SECONDS (default 0): before the levels, run the exerciser at rate 1 on
# SOAK_TURNS turn workers for that long (run label <SOAK_RUN>-warm), stop it and
# let it drain, so a fresh database carries comparable history. The levels
# always start after VACUUM ANALYZE.
# profiles/soak.env pins TURN_REPLICAS=3 (the deploy and idle window keep it);
# the levels size the turn workers per level (run-level.sh default).
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
. "$ROOT/lib/common.sh"; . "$ROOT/lib/kube.sh"; . "$ROOT/lib/sql.sh"
: "${IMAGE_TAG:?}" "${PREFIX:?}" "${SOAK_DB:?}" "${SOAK_RUN:?}"
R="$HARNESS_STATE_DIR/results"
mark() { printf '%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$R/$PREFIX-timeline.tsv"; log "$*"; }
mkdir -p "$R"
if [ "${SKIP_DEPLOY:-0}" != 1 ]; then
  mark "postgres-only deploy $IMAGE_TAG"
  IMAGE_TAG="$IMAGE_TAG" OPENGENI_ORCHESTRATOR=postgres TEMPORAL_ENABLED=0 "$ROOT/deploy/deploy.sh" > "$R/$PREFIX-deploy.log" 2>&1 \
    || { mark "deploy failed"; exit 1; }
  mark "postgres-only window start"
fi
if [ "${SKIP_IDLE:-0}" != 1 ]; then
  out="$R/$PREFIX-idle"; mkdir -p "$out"
  sleep 120 # rollout settles
  "$ROOT/metrics/collect.sh" snapshot "$out" before >/dev/null
  mark "idle window start"
  sleep "${IDLE_SECONDS:-600}"
  "$ROOT/metrics/collect.sh" snapshot "$out" after >/dev/null
  mark "idle window end"
  python3 "$ROOT/metrics/sql-rates.py" "$out" > "$out/idle.tsv"
  kubectl -n "$APP_NAMESPACE" get deploy -o custom-columns=NAME:.metadata.name,REPLICAS:.spec.replicas --no-headers > "$out/replicas.txt"
fi
"$ROOT/azure/scale-nodes.sh" "${NODES:-7}" > "$R/$PREFIX-scale.log" 2>&1 || mark "scale-nodes failed"
turns() { kubectl -n "$APP_NAMESPACE" scale deployment/opengeni-worker-turns --replicas="$1" >/dev/null
          kubectl -n "$APP_NAMESPACE" rollout status deployment/opengeni-worker-turns --timeout=600s >/dev/null; }
soak_window() { # soak_window <label> <from> <to>: soak report + background-job latency for a window
  local out="$R/$PREFIX-$1"; mkdir -p "$out"
  printf 'from=%s\nto=%s\n' "$2" "$3" > "$out/window.env"
  "$HERE/report.sh" "$2" "$3" > "$out/soak-report.md" 2>"$out/soak-report.log" || mark "soak report $1 failed"
  "$ROOT/metrics/jobs.sh" "$out" "$2" "$3" > "$out/jobs.log" 2>&1 || mark "jobs report $1 failed"
}
# Soak block: the exerciser alone (every workflow type) at SOAK_RATE on SOAK_TURNS
# turn workers. Running it under the load levels too made design A's Postgres
# (D4ds_v5) reach 98-99 % memory and CPU at 1x and crash-restart, so the levels
# run without it and it comes back (at CHAOS_SOAK_RATE) for the chaos runs.
if [ "${SKIP_SOAK:-0}" != 1 ]; then
  turns "${SOAK_TURNS:-6}"
  mark "soak block start ($SOAK_DB / $SOAK_RUN, rate ${SOAK_RATE:-1})"
  SOAK_RATE=${SOAK_RATE:-1} "$HERE/deploy.sh" > "$R/$PREFIX-soak-deploy.log" 2>&1 || { mark "soak deploy failed"; exit 1; }
  soak_from=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  out="$R/$PREFIX-soakblock"; mkdir -p "$out"
  "$ROOT/metrics/collect.sh" snapshot "$out" before >/dev/null
  sleep "${SOAK_SECONDS:-1800}"
  "$ROOT/metrics/collect.sh" snapshot "$out" after >/dev/null
  soak_mid=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  "$ROOT/metrics/collect.sh" azure "$out" "$soak_from" "$soak_mid" >/dev/null 2>&1 || true
  "$HERE/deploy.sh" stop > /dev/null 2>&1
  mark "soak block end (exerciser stopped)"
  sleep "${SOAK_SETTLE_SECONDS:-600}" # occurrences in flight finish and are checked
  python3 "$ROOT/metrics/sql-rates.py" "$out" > "$out/sql-rates.tsv"
  soak_window soakblock "$soak_from" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  psql_tools -d opengeni -q -c "VACUUM (ANALYZE)" || mark "VACUUM ANALYZE failed"
  mark "VACUUM ANALYZE"
fi
if [ "${SKIP_LEVELS:-0}" != 1 ]; then
  if [ "${WARMUP_SECONDS:-0}" -gt 0 ]; then
    turns "${SOAK_TURNS:-6}"
    mark "warm-up start (exerciser rate 1, ${WARMUP_SECONDS}s)"
    SOAK_RUN="$SOAK_RUN-warm" SOAK_RATE=1 "$HERE/deploy.sh" > "$R/$PREFIX-warmup-deploy.log" 2>&1 || mark "warm-up deploy failed"
    sleep "$WARMUP_SECONDS"
    "$HERE/deploy.sh" stop > /dev/null 2>&1
    mark "warm-up end (exerciser stopped)"
    sleep "${SOAK_SETTLE_SECONDS:-600}"
  fi
  if [ "${SKIP_SOAK:-0}" = 1 ]; then
    psql_tools -d opengeni -q -c "VACUUM (ANALYZE)" || mark "VACUUM ANALYZE failed"
    mark "VACUUM ANALYZE before levels"
  fi
  for m in ${LEVELS:-1 1.5 2 3 5}; do
    mark "level $PREFIX-${m}x-mt"
    env -u TURN_REPLICAS "$ROOT/run-level.sh" "$PREFIX-${m}x-mt" "$m" 600 > "$R/$PREFIX-${m}x-mt.log" 2>&1 || mark "level ${m}x exited with $?"
    sat=$(python3 - "$R/$PREFIX-${m}x-mt/summary.json" "${SAT_P95_MS:-10000}" <<'EOF'
import json, sys
try:
    s = json.load(open(sys.argv[1]))
except Exception:
    print("no summary"); sys.exit()
why = []
if s.get("apiErrors", 0) > 0: why.append(f"{s['apiErrors']} API errors")
p95 = (s.get("messageToTurnStartMs") or {}).get("p95")
if p95 is not None and p95 > float(sys.argv[2]): why.append(f"message→turn start p95 {p95} ms")
print("; ".join(why))
EOF
)
    psql_tools -d postgres -At -c "select 1" >/dev/null 2>&1 || sat="${sat:+$sat; }Postgres not accepting connections"
    if [ -n "$sat" ]; then mark "saturated at ${m}x: $sat"; break; fi
    sleep 60
  done
fi
if [ "${SKIP_CHAOS:-0}" != 1 ]; then
  turns "${SOAK_TURNS:-6}"
  mark "exerciser for chaos (rate ${CHAOS_SOAK_RATE:-0.25})"
  SOAK_RATE=${CHAOS_SOAK_RATE:-0.25} "$HERE/deploy.sh" > "$R/$PREFIX-soak-deploy-chaos.log" 2>&1 || mark "soak deploy (chaos) failed"
  chaos_from=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  sleep 300
  for s in ${CHAOS:-kill-turn-worker kill-control-worker pg-restart}; do
    mark "chaos $PREFIX-C-$s"
    "$ROOT/chaos/run.sh" "$s" "$PREFIX-C-$s" > "$R/$PREFIX-C-$s.log" 2>&1 || mark "chaos $s exited with $?"
    sleep 60
  done
  "$HERE/deploy.sh" stop > /dev/null 2>&1
  mark "chaos done (exerciser stopped)"
  sleep 600
  soak_window chaos "$chaos_from" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
fi
mark "done"
