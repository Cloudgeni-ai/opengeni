#!/usr/bin/env bash
# Shared settings for the orchestrator load/chaos harness. Source, don't run.
# Override any of these in the environment before sourcing.
HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$HARNESS_DIR/../../.." && pwd)"
export RESOURCE_GROUP="${RESOURCE_GROUP:-rg-opengeni-pgorch-test}"
export LOCATION="${LOCATION:-northeurope}"
export TF_STATE_ACCOUNT="${TF_STATE_ACCOUNT:-pgorchtesttfstate}"
export NAME_PREFIX="${NAME_PREFIX:-pgorch-test}"
export AKS_NAME="${AKS_NAME:-${NAME_PREFIX}-aks}"
export PG_SERVER_NAME="${PG_SERVER_NAME:-${NAME_PREFIX}-pg}"
export ACR_NAME="${ACR_NAME:-pgorchtestacr}"
export ACR_LOGIN_SERVER="${ACR_LOGIN_SERVER:-${ACR_NAME}.azurecr.io}"
export APP_NAMESPACE="${APP_NAMESPACE:-opengeni}"
export PLATFORM_NAMESPACE="${PLATFORM_NAMESPACE:-opengeni-platform}"
export LOADTEST_NAMESPACE="${LOADTEST_NAMESPACE:-opengeni-loadtest}"
# Private, never committed: kubeconfig, generated values, runtime env, results raw data.
export HARNESS_STATE_DIR="${HARNESS_STATE_DIR:-$HOME/.opengeni-pgorch-harness}"
mkdir -p "$HARNESS_STATE_DIR" && chmod 700 "$HARNESS_STATE_DIR"
export KUBECONFIG="${KUBECONFIG_OVERRIDE:-$HARNESS_STATE_DIR/kubeconfig}"
# Credentials file with ARM_* and generated passwords (see env.example).
if [ -f "$HARNESS_STATE_DIR/env" ]; then set -a; . "$HARNESS_STATE_DIR/env"; set +a; fi

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
utc_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# kubectl apply for the harness manifests: their tooling images live in the
# environment's own ACR (azure/mirror-tool-images.sh), written as __ACR__.
kapply() {
  local f
  for f in "$@"; do sed "s#__ACR__#$ACR_LOGIN_SERVER#g" "$f"; echo '---'; done | kubectl apply -f -
}
