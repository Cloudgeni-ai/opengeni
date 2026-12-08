#!/usr/bin/env bash
# Install OpenSandbox (real sandboxes on the AKS sandbox node pool) exactly as
# the repo's stack plan does for sandbox.backend=opensandbox
# (packages/deployment/src/index.ts, "opensandbox" platform dependency).
# Run from the deployed commit's worktree (deploy.sh cds there). Needs
# OPENGENI_OPENSANDBOX_API_KEY in $HARNESS_STATE_DIR/env (created once here).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
if [ -z "${OPENGENI_OPENSANDBOX_API_KEY:-}" ]; then
  umask 077
  echo "OPENGENI_OPENSANDBOX_API_KEY=$(openssl rand -hex 32)" >> "$HARNESS_STATE_DIR/env"
  set -a; . "$HARNESS_STATE_DIR/env"; set +a
fi
ns=opensandbox-system dp=opensandbox
gen="$HARNESS_STATE_DIR/opensandbox"
mkdir -p "$gen"
[ -f "$gen/opensandbox-0.2.0.tgz" ] || scripts/operator/prepare-opensandbox-chart.sh "$gen" >/dev/null 2>&1
for n in "$ns" "$dp"; do
  kubectl create namespace "$n" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl label namespace "$n" owner=temporal-rewrite requester=bendik --overwrite >/dev/null
done
kubectl -n "$ns" create secret generic opensandbox-api-key --from-literal=api-key="$OPENGENI_OPENSANDBOX_API_KEY" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
scripts/operator/ensure-opensandbox-secure-access-secret.sh "$ns" opensandbox-secure-access >/dev/null
kubectl -n "$ns" create configmap opensandbox-secure-access-runtime-config \
  --from-file=materialize-secure-access-config.py=scripts/operator/opensandbox-materialize-secure-access-config.py \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl apply -f deploy/stacks/opensandbox-batchsandbox-template.azure.yaml >/dev/null
kubectl apply -f deploy/stacks/opensandbox-controller-metrics-service.yaml >/dev/null
helm upgrade --install opensandbox "$gen/opensandbox-0.2.0.tgz" --namespace "$ns" \
  --values deploy/stacks/official-opensandbox.values.yaml \
  --post-renderer scripts/operator/opensandbox-image-post-renderer.sh --wait --timeout 15m >/dev/null
kubectl -n "$ns" rollout status deployment/opensandbox-server --timeout=300s >/dev/null
log "OpenSandbox installed in $ns (sandboxes run in $dp on the sandbox node pool)"
