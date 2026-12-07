#!/usr/bin/env bash
# Refresh the admin kubeconfig for the test AKS cluster through ARM REST
# (no az CLI needed). Source after common.sh.
arm_token() {
  curl -fsS -X POST "https://login.microsoftonline.com/$ARM_TENANT_ID/oauth2/v2.0/token" \
    --data-urlencode "client_id=$ARM_CLIENT_ID" --data-urlencode "client_secret=$ARM_CLIENT_SECRET" \
    --data-urlencode "scope=https://management.azure.com/.default" --data-urlencode "grant_type=client_credentials" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])'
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
