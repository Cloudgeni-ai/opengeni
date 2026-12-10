#!/usr/bin/env bash
# Deploy (or upgrade) Opengeni plus the load-test tooling onto the test AKS
# cluster, following the repo's azure-managed stack plan
# (`bun run deployment:stack -- --profile azure-managed`).
#
#   IMAGE_TAG=a62bbfb deploy/deploy.sh                 # Temporal backend (default)
#   IMAGE_TAG=<tag> OPENGENI_ORCHESTRATOR=postgres deploy/deploy.sh
#
# Env:
#   IMAGE_TAG             tag pushed by images/build-and-push.sh (required)
#   OPENGENI_ORCHESTRATOR temporal|postgres (default temporal)
#   OPENGENI_ORCHESTRATOR_DRAIN  auto|true|false (optional, passed through)
#   TEMPORAL_ENABLED      install/keep the official Temporal chart (default: 1
#                         for temporal, 0 for postgres; set 1 for a cutover/drain test)
#   EXTRA_VALUES          extra Helm values files for the opengeni release (space separated)
#   TURN_REPLICAS         worker-turns replicas (default 4)
#   SKIP_PLATFORM=1       skip NATS/Temporal/tooling (app-only upgrade)
#   SANDBOX_BACKEND       none (default) | opensandbox: install OpenSandbox
#                         (deploy/opensandbox.sh) and run real sandboxes on the
#                         AKS sandbox pool with the opengeni-sandbox:<tag> image
# Secrets come from $HARNESS_STATE_DIR/env (ARM_*, PG_ADMIN_PASSWORD,
# PG_APP_PASSWORD, PG_TEMPORAL_PASSWORD, OPENGENI_ACCESS_KEY). Nothing is printed.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
: "${IMAGE_TAG:?IMAGE_TAG is required}"
ORCH="${OPENGENI_ORCHESTRATOR:-temporal}"
if [ "$ORCH" = postgres ]; then TEMPORAL_ENABLED="${TEMPORAL_ENABLED:-0}"; else TEMPORAL_ENABLED="${TEMPORAL_ENABLED:-1}"; fi
TURN_REPLICAS="${TURN_REPLICAS:-4}"
SANDBOX_BACKEND="${SANDBOX_BACKEND:-none}"
GEN="$HARNESS_STATE_DIR/gen-$IMAGE_TAG"
mkdir -p "$GEN"
PGH="$PG_SERVER_NAME.postgres.database.azure.com"
# Chart, values profiles and generators must come from the same commit as the
# images: deploy from a worktree at SOURCE_REF (default: the image tag), not
# from this harness checkout.
SOURCE_REF="${SOURCE_REF:-$IMAGE_TAG}"
SRC="$HARNESS_STATE_DIR/src-$IMAGE_TAG"
if [ ! -d "$SRC" ]; then
  git -C "$REPO_ROOT" worktree add -q --detach "$SRC" "$SOURCE_REF"
  (cd "$SRC" && bun install --frozen-lockfile >/dev/null 2>&1) || log "bun install in $SRC reported an error"
fi
log "deploying chart and generators from $(git -C "$SRC" log --oneline -1)"
cd "$SRC"

log "kubeconfig"
refresh_kubeconfig
for ns in "$APP_NAMESPACE" "$PLATFORM_NAMESPACE" "$LOADTEST_NAMESPACE"; do
  kubectl create namespace "$ns" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl label namespace "$ns" owner=temporal-rewrite requester=bendik --overwrite >/dev/null
done

TF_OUT="$HARNESS_STATE_DIR/terraform/terraform-output.json"
# TF_OUTPUT_CACHED=1: reuse the saved outputs (a driver host without terraform).
if [ "${TF_OUTPUT_CACHED:-0}" = 1 ] && [ -s "$TF_OUT" ]; then
  log "terraform outputs (cached)"
else
  log "terraform outputs"
  "$HARNESS_DIR/azure/tf.sh" output >/dev/null
fi

# Image digests straight from ACR (immutable references for the chart).
acr_digest() {
  local repo=$1 refresh access
  refresh="$("$HARNESS_DIR/azure/acr-token.sh")"
  access="$(curl -fsS -X POST "https://$ACR_LOGIN_SERVER/oauth2/token" --data-urlencode grant_type=refresh_token \
    --data-urlencode "service=$ACR_LOGIN_SERVER" --data-urlencode "scope=repository:$repo:pull" \
    --data-urlencode "refresh_token=$refresh" | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')"
  curl -fsSI -H "Authorization: Bearer $access" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
    "https://$ACR_LOGIN_SERVER/v2/$repo/manifests/$IMAGE_TAG" | tr -d '\r' | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}'
}
export OPENGENI_IMAGE_TAG="$IMAGE_TAG"
export OPENGENI_API_IMAGE_DIGEST="$(acr_digest opengeni-api)"
export OPENGENI_WORKER_IMAGE_DIGEST="$(acr_digest opengeni-worker)"
export OPENGENI_WEB_IMAGE_DIGEST="$(acr_digest opengeni-web)"
export OPENGENI_MIGRATIONS_IMAGE_DIGEST="$OPENGENI_API_IMAGE_DIGEST"
log "images api=$OPENGENI_API_IMAGE_DIGEST worker=$OPENGENI_WORKER_IMAGE_DIGEST"
if [ "$SANDBOX_BACKEND" = opensandbox ]; then
  log "OpenSandbox (repo stack plan)"
  "$HERE/opensandbox.sh"
  set -a; . "$HARNESS_STATE_DIR/env"; set +a
  OPENGENI_OPENSANDBOX_IMAGE="$ACR_LOGIN_SERVER/opengeni-sandbox@$(acr_digest opengeni-sandbox)"
  log "sandbox image $OPENGENI_OPENSANDBOX_IMAGE"
fi

log "runtime artifacts (repo generator)"
OPENGENI_DATABASE_URL="postgres://opengeni_app:$PG_APP_PASSWORD@$PGH:5432/opengeni?sslmode=require" \
OPENGENI_OPENAI_API_KEY="fake-model-no-key" \
  bun run --silent deployment:runtime-artifacts -- --profile azure-managed --terraform-output "$TF_OUT" --out-dir "$GEN" >/dev/null
chmod 600 "$GEN/runtime.env"
# The fake model endpoint goes into the runtime Secret. The orchestrator
# selection goes through the chart's documented values (orchestrator.backend /
# orchestrator.drain → shared ConfigMap, whose checksum rolls every workload),
# so the Secret must not carry it (Secret wins over ConfigMap in this chart).
{
  # The generator writes the profile's sandbox backend (none) into the Secret,
  # which wins over the ConfigMap: replace it when running real sandboxes.
  if [ "$SANDBOX_BACKEND" = opensandbox ]; then grep -v '^OPENGENI_SANDBOX_BACKEND=' "$GEN/runtime.env"; else cat "$GEN/runtime.env"; fi
  echo "OPENGENI_OPENAI_BASE_URL=http://fake-model.$LOADTEST_NAMESPACE.svc.cluster.local:8080/v1"
  # The azure-managed generator leaves the at-rest key unset (optional in
  # configured mode); stored connections (realmodel/check.sh) need it. One
  # stable key per environment, kept in the harness state (mode 600).
  if [ -s "$HARNESS_STATE_DIR/environments-encryption.key" ] && ! grep -q '^OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY=' "$GEN/runtime.env"; then
    echo "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY=$(cat "$HARNESS_STATE_DIR/environments-encryption.key")"
  fi
  if [ "$SANDBOX_BACKEND" = opensandbox ]; then
    echo "OPENGENI_OPENSANDBOX_API_KEY=$OPENGENI_OPENSANDBOX_API_KEY"
    echo "OPENGENI_OPENSANDBOX_IMAGE=$OPENGENI_OPENSANDBOX_IMAGE"
    echo "OPENGENI_SANDBOX_BACKEND=opensandbox"
    echo "OPENGENI_OPENSANDBOX_BASE_URL=http://opensandbox-server.opensandbox-system.svc.cluster.local"
  fi
  true
} | grep -v '^OPENGENI_ORCHESTRATOR' | if [ "$TEMPORAL_ENABLED" = 1 ]; then cat; else grep -v '^OPENGENI_TEMPORAL_'; fi > "$GEN/runtime.final.env"
chmod 600 "$GEN/runtime.final.env"
runtime_before=$(kubectl -n "$APP_NAMESPACE" get secret opengeni-runtime -o jsonpath='{.data}' 2>/dev/null | sha256sum)
kubectl -n "$APP_NAMESPACE" create secret generic opengeni-runtime --from-env-file="$GEN/runtime.final.env" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
runtime_after=$(kubectl -n "$APP_NAMESPACE" get secret opengeni-runtime -o jsonpath='{.data}' | sha256sum)
kubectl -n "$APP_NAMESPACE" create secret generic opengeni-migrations \
  --from-literal=OPENGENI_MIGRATIONS_DATABASE_URL="postgres://opengeniadmin:$PG_ADMIN_PASSWORD@$PGH:5432/opengeni?sslmode=require" \
  --from-literal=OPENGENI_APP_DATABASE_USER=opengeni_app \
  --from-literal=OPENGENI_APP_DATABASE_PASSWORD="$PG_APP_PASSWORD" \
  --from-literal=OPENGENI_TEMPORAL_DATABASE_USER=opengeni_temporal \
  --from-literal=OPENGENI_TEMPORAL_DATABASE_PASSWORD="$PG_TEMPORAL_PASSWORD" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n "$LOADTEST_NAMESPACE" create secret generic loadtest-credentials \
  --from-literal=PGHOST="$PGH" --from-literal=PGUSER=opengeniadmin --from-literal=PGPASSWORD="$PG_ADMIN_PASSWORD" \
  --from-literal=PGDATABASE=opengeni --from-literal=PGSSLMODE=require \
  --from-literal=PG_TEMPORAL_PASSWORD="$PG_TEMPORAL_PASSWORD" \
  --from-literal=OPENGENI_ACCESS_KEY="$OPENGENI_ACCESS_KEY" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null

if [ "${SKIP_PLATFORM:-0}" != 1 ]; then
  log "database bootstrap (roles, Temporal databases, extensions)"
  ensure_tools_pod
  "$HERE/bootstrap-db.sh"

  log "tooling: fake model + prometheus"
  kubectl -n "$LOADTEST_NAMESPACE" create configmap fake-model-code --from-file=server.ts="$HARNESS_DIR/fake-model/server.ts" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kapply "$HARNESS_DIR/k8s/fake-model.yaml" "$HARNESS_DIR/k8s/prometheus.yaml" >/dev/null
  fake_model_rollout

  log "NATS (official chart)"
  helm repo add nats https://nats-io.github.io/k8s/helm/charts >/dev/null 2>&1 || true
  helm repo add temporal https://go.temporal.io/helm-charts >/dev/null 2>&1 || true
  helm repo update nats temporal >/dev/null
  helm upgrade --install opengeni-nats nats/nats --version 2.14.0 --namespace "$PLATFORM_NAMESPACE" \
    --values deploy/stacks/official-nats.values.yaml --wait --timeout 10m >/dev/null

  if [ "$TEMPORAL_ENABLED" = 1 ]; then
    log "Temporal (official chart, persistence on the test flexible server like production)"
    TEMPORAL_POSTGRES_HOST="$PGH" TEMPORAL_POSTGRES_USER=opengeni_temporal TEMPORAL_POSTGRES_CREATE_DATABASE=false \
    TEMPORAL_POSTGRES_TLS_ENABLED=true \
      bun run --silent deployment:temporal-values -- --out "$GEN/official-temporal-postgres.values.yaml"
    kubectl -n "$PLATFORM_NAMESPACE" create secret generic opengeni-temporal-postgres --from-literal=password="$PG_TEMPORAL_PASSWORD" \
      --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    helm upgrade --install opengeni-temporal temporal/temporal --version 1.2.0 --namespace "$PLATFORM_NAMESPACE" \
      --values "$GEN/official-temporal-postgres.values.yaml" --values "$HERE/temporal.loadtest.yaml" --wait --timeout 15m >/dev/null
    kubectl -n "$PLATFORM_NAMESPACE" delete job opengeni-temporal-register-default-namespace --ignore-not-found >/dev/null
    kubectl apply -f deploy/stacks/official-temporal-namespace-job.yaml >/dev/null
    kubectl -n "$PLATFORM_NAMESPACE" wait --for=condition=complete job/opengeni-temporal-register-default-namespace --timeout=300s >/dev/null
    # deploy/fresh-db.sh TEMPORAL_TOO=1 replaced the Temporal databases under
    # running servers: their namespace and shard caches still describe the old
    # database, and the app's startup checks fail until they restart.
    if [ -f "$HARNESS_STATE_DIR/temporal-db-replaced" ]; then
      log "Temporal databases were replaced: restarting the Temporal services"
      kubectl -n "$PLATFORM_NAMESPACE" rollout restart deploy -l app.kubernetes.io/name=temporal >/dev/null
      for d in $(kubectl -n "$PLATFORM_NAMESPACE" get deploy -l app.kubernetes.io/name=temporal -o name); do
        kubectl -n "$PLATFORM_NAMESPACE" rollout status "$d" --timeout=600s >/dev/null
      done
      rm -f "$HARNESS_STATE_DIR/temporal-db-replaced"
    fi
  else
    # docs/deployment.md step 5: drop the Temporal host from the app first,
    # then remove the server (after the opengeni upgrade below).
    log "Temporal disabled for this deployment (postgres-only); the server is removed after the app upgrade"
    UNINSTALL_TEMPORAL=1
  fi
  # NetworkPolicies for the platform namespace are applied per the plan; AKS
  # here runs without a policy engine, so they are inert (documented).
  kubectl apply -f deploy/stacks/opengeni-platform-networkpolicies.yaml >/dev/null
fi

values=(--values deploy/helm/opengeni/values.azure-managed.example.yaml --values "$GEN/helm-values.generated.yaml" --values "$HERE/values.loadtest.yaml")
if [ "$ORCH" = postgres ] && [ "$TEMPORAL_ENABLED" != 1 ]; then
  # Postgres-only release: the repo's own profile (no Temporal settings).
  values+=(--values deploy/helm/opengeni/values.postgres-orchestrator.multi-node.example.yaml)
fi
# Relative EXTRA_VALUES paths are relative to the harness directory.
for extra in ${EXTRA_VALUES:-}; do case "$extra" in /*) ;; *) extra="$HARNESS_DIR/$extra";; esac; values+=(--values "$extra"); done
if [ "$SANDBOX_BACKEND" = opensandbox ]; then
  values+=(--set-string config.OPENGENI_SANDBOX_BACKEND=opensandbox
    --set-string config.OPENGENI_OPENSANDBOX_BASE_URL=http://opensandbox-server.opensandbox-system.svc.cluster.local)
fi
values+=(--set "worker.turns.replicaCount=$TURN_REPLICAS" --set "orchestrator.backend=$ORCH"
  --set "orchestrator.drain=${OPENGENI_ORCHESTRATOR_DRAIN:-auto}")
existing="$(helm list --namespace "$APP_NAMESPACE" --all --short --filter '^opengeni$')"
if [ -z "$existing" ]; then
  log "opengeni first install (platform phase, no workloads)"
  helm upgrade --install opengeni deploy/helm/opengeni --namespace "$APP_NAMESPACE" "${values[@]}" \
    --set api.enabled=false --set worker.enabled=false --set web.enabled=false --set relay.enabled=false \
    --set artifactMaterializer.enabled=false --set artifactOutboxDispatcher.enabled=false --set terraformMcp.enabled=false \
    --set migrations.enabled=false --wait --timeout 15m >/dev/null
fi
log "opengeni upgrade (migrations hook, then workloads)"
helm upgrade --install opengeni deploy/helm/opengeni --namespace "$APP_NAMESPACE" "${values[@]}" --wait --timeout 20m >/dev/null
kubectl -n "$APP_NAMESPACE" get deploy -o wide
# The chart does not checksum the externally managed runtime Secret: roll the
# workloads when it changed and Helm did not already roll them.
if [ "$runtime_before" != "$runtime_after" ] && [ -n "$existing" ]; then
  log "runtime Secret changed: rolling restart"
  for d in $(kubectl -n "$APP_NAMESPACE" get deploy -o name | grep -E 'opengeni-(api|worker|web)'); do
    kubectl -n "$APP_NAMESPACE" rollout restart "$d" >/dev/null
  done
  for d in $(kubectl -n "$APP_NAMESPACE" get deploy -o name | grep -E 'opengeni-(api|worker|web)'); do
    kubectl -n "$APP_NAMESPACE" rollout status "$d" --timeout=600s >/dev/null
  done
fi
if [ "${UNINSTALL_TEMPORAL:-0}" = 1 ]; then
  log "uninstalling the official Temporal chart (its databases stay for a rollback)"
  helm uninstall opengeni-temporal --namespace "$PLATFORM_NAMESPACE" --ignore-not-found >/dev/null 2>&1 || true
fi
log "deployed IMAGE_TAG=$IMAGE_TAG OPENGENI_ORCHESTRATOR=$ORCH TEMPORAL_ENABLED=$TEMPORAL_ENABLED"
