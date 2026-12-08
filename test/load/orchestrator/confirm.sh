#!/usr/bin/env bash
# Short confirmation run of a Postgres-orchestrator image on the test
# environment, after a cutover rehearsal (chaos/cutover.sh, ROLLBACK=0 for the
# short form) has moved the deployment to postgres:
#   1. Postgres-only deploy (doc step 5: Temporal removed, its databases kept)
#   2. load levels LEVELS (default "1 2 3 5"), 600 s each, named <PREFIX>-<n>x-mt
#   3. chaos CHAOS (default "kill-turn-worker pg-restart"), named <PREFIX>-C-<scenario>
#
# WARMUP=<multiplier> first runs that load unmeasured for WARMUP_SECONDS (600)
# and then VACUUM ANALYZE on the application database, so the measured levels
# do not run on a young database (its statistics churn makes everything
# slower; see RESULTS-postgres-comparison.md, phase 3).
#
#   IMAGE_TAG=<tag> PREFIX=P3 ./confirm.sh
#
# Steps can be skipped with SKIP_DEPLOY=1; each level and scenario writes its
# own results directory, so a rerun of one step is just run-level.sh or
# chaos/run.sh with the same name.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${IMAGE_TAG:?IMAGE_TAG is required}"
PREFIX=${PREFIX:-P3}
LEVELS=${LEVELS:-"1 2 3 5"}
CHAOS=${CHAOS:-"kill-turn-worker pg-restart"}
export OPENGENI_ORCHESTRATOR=postgres IMAGE_TAG TENANTS=${TENANTS:-40}
stamp() { date -u +%H:%M:%S; }
if [ "${SKIP_DEPLOY:-0}" != 1 ]; then
  echo "[$(stamp)] postgres-only deploy of $IMAGE_TAG"
  TEMPORAL_ENABLED=0 "$HERE/deploy/deploy.sh" || { echo "[$(stamp)] deploy failed"; exit 1; }
fi
if [ -n "${WARMUP:-}" ]; then
  echo "[$(stamp)] warm-up $PREFIX-warmup at ${WARMUP}x"
  STAGE_SAMPLES=0 "$HERE/run-level.sh" "$PREFIX-warmup" "$WARMUP" "${WARMUP_SECONDS:-600}" > /dev/null 2>&1 || echo "[$(stamp)] warm-up exited with $?"
  sleep 60
  echo "[$(stamp)] VACUUM ANALYZE"
  . "$HERE/lib/common.sh"; . "$HERE/lib/kube.sh"; . "$HERE/lib/sql.sh"
  psql_tools -d opengeni -q -c "VACUUM (ANALYZE)" || echo "[$(stamp)] VACUUM ANALYZE failed"
  echo "[$(stamp)] warm-up done"
fi
for m in $LEVELS; do
  echo "[$(stamp)] level $PREFIX-${m}x-mt"
  "$HERE/run-level.sh" "$PREFIX-${m}x-mt" "$m" 600 || echo "[$(stamp)] level ${m}x exited with $?"
  sleep 60 # let the level's turns settle before the next one
done
for s in $CHAOS; do
  echo "[$(stamp)] chaos $PREFIX-C-$s"
  "$HERE/chaos/run.sh" "$s" "$PREFIX-C-$s" || echo "[$(stamp)] chaos $s exited with $?"
  sleep 30
done
echo "[$(stamp)] all done"
