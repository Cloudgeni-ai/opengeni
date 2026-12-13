#!/usr/bin/env bash
# Refresh the admin kubeconfig for the test AKS cluster through ARM REST
# (no az CLI needed). Source after common.sh.
#
# ARM token, first match wins:
# 1. ARM_CLIENT_SECRET set: client credentials (legacy service principal).
# 2. ARM_OIDC_TOKEN_FILE_PATH or AZURE_FEDERATED_TOKEN_FILE set: federated token
#    (Opengeni managed sandboxes, workspace cloud identity).
# 3. Otherwise the managed identity of the VM via IMDS (pgorch-soak-dev has
#    id-pgorch-soak-dev; ARM_CLIENT_ID picks it if several are attached).
arm_token() {
  local fed="${ARM_OIDC_TOKEN_FILE_PATH:-${AZURE_FEDERATED_TOKEN_FILE:-}}"
  local login="${AZURE_AUTHORITY_HOST:-https://login.microsoftonline.com/}"
  if [ -n "${ARM_CLIENT_SECRET:-}" ]; then
    curl -fsS -X POST "${login%/}/$ARM_TENANT_ID/oauth2/v2.0/token" \
      --data-urlencode "client_id=$ARM_CLIENT_ID" --data-urlencode "client_secret=$ARM_CLIENT_SECRET" \
      --data-urlencode "scope=https://management.azure.com/.default" --data-urlencode "grant_type=client_credentials"
  elif [ -n "$fed" ] && [ -r "$fed" ]; then
    curl -fsS -X POST "${login%/}/$ARM_TENANT_ID/oauth2/v2.0/token" \
      --data-urlencode "client_id=$ARM_CLIENT_ID" \
      --data-urlencode "client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer" \
      --data-urlencode "client_assertion=$(cat "$fed")" \
      --data-urlencode "scope=https://management.azure.com/.default" --data-urlencode "grant_type=client_credentials"
  else
    curl -fsS -H Metadata:true \
      "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/${ARM_CLIENT_ID:+&client_id=$ARM_CLIENT_ID}"
  fi | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])'
}
# arm METHOD PATH-under-subscription [json]
arm() {
  local method=$1 path=$2 body=${3:-}
  local url="https://management.azure.com/subscriptions/$ARM_SUBSCRIPTION_ID$path"
  if [ -n "$body" ]; then
    curl -fsS -X "$method" -H "Authorization: Bearer $(arm_token)" -H 'Content-Type: application/json' "$url" -d "$body"
  else
    curl -fsS -X "$method" -H "Authorization: Bearer $(arm_token)" -H 'Content-Length: 0' "$url"
  fi
}
RG_PATH="/resourceGroups/$RESOURCE_GROUP"
AKS_PATH="$RG_PATH/providers/Microsoft.ContainerService/managedClusters/$AKS_NAME"
PG_PATH="$RG_PATH/providers/Microsoft.DBforPostgreSQL/flexibleServers/$PG_SERVER_NAME"
refresh_kubeconfig() {
  umask 077
  arm POST "$AKS_PATH/listClusterAdminCredential?api-version=2024-09-01" '{}' \
    | python3 -c 'import sys,json,base64;sys.stdout.write(base64.b64decode(json.load(sys.stdin)["kubeconfigs"][0]["value"]).decode())' > "$KUBECONFIG"
}

# What is actually deployed (not what the caller's env says): sets
# deployed_orch (temporal|postgres), deployed_drain (auto|true|false) and
# deployed_tag (image tag of worker-control).
detect_deployed() {
  local v
  v=$(helm get values opengeni -n "$APP_NAMESPACE" -a -o json 2>/dev/null | python3 -c 'import json,sys
o=json.load(sys.stdin).get("orchestrator") or {}
print(o.get("backend","temporal"), o.get("drain","auto"))' || echo "temporal auto")
  read -r deployed_orch deployed_drain <<<"$v"
  deployed_tag=$(kubectl -n "$APP_NAMESPACE" get deploy opengeni-worker-control -o jsonpath='{.spec.template.spec.containers[0].image}' | sed -E 's/@.*//; s/.*://')
}

# Roll the fake model only when its code changed (a restart cuts in-flight
# model streams, which the product sees as provider errors and retries).
fake_model_rollout() {
  local sum cur
  sum=$(sha256sum "$HARNESS_DIR/fake-model/server.ts" | cut -c1-16)
  cur=$(kubectl -n "$LOADTEST_NAMESPACE" get deployment fake-model -o jsonpath='{.spec.template.metadata.annotations.loadtest/code-checksum}' 2>/dev/null || true)
  if [ "$sum" != "$cur" ]; then
    kubectl -n "$LOADTEST_NAMESPACE" patch deployment fake-model --type merge \
      -p "{\"spec\":{\"template\":{\"metadata\":{\"annotations\":{\"loadtest/code-checksum\":\"$sum\"}}}}}" >/dev/null
  fi
  kubectl -n "$LOADTEST_NAMESPACE" rollout status deployment/fake-model --timeout=300s >/dev/null
}

# Phase B (per-workspace engine selection, PR head 24e68134+): the engine new
# work of workspace $1 routes to (docs/postgres-orchestrator.md §3.1).
SOAK_DEFAULT_ENGINE_SQL="select coalesce((select case when engine = 'postgres' and effective_at <= now() then 'postgres' else 'temporal' end from orchestrator_workspace_engines where workspace_id = \$1::uuid), 'temporal')"
