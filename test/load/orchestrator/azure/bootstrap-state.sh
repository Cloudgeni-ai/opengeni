#!/usr/bin/env bash
# One-time: Terraform state storage account (inside $RESOURCE_GROUP, tagged)
# plus a blob-data role for the service principal on that account only.
# Idempotent. Never creates or changes the resource group itself.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
SA_PATH="$RG_PATH/providers/Microsoft.Storage/storageAccounts/$TF_STATE_ACCOUNT"
tags='{"owner":"temporal-rewrite","requester":"bendik","purpose":"terraform-state"}'
if ! arm GET "$SA_PATH?api-version=2023-05-01" >/dev/null 2>&1; then
  log "creating storage account $TF_STATE_ACCOUNT"
  arm PUT "$SA_PATH?api-version=2023-05-01" "{\"location\":\"$LOCATION\",\"kind\":\"StorageV2\",\"sku\":{\"name\":\"Standard_LRS\"},\"tags\":$tags,\"properties\":{\"minimumTlsVersion\":\"TLS1_2\",\"allowBlobPublicAccess\":false}}" >/dev/null
  for _ in $(seq 1 60); do
    s=$(arm GET "$SA_PATH?api-version=2023-05-01" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"].get("provisioningState",""))' 2>/dev/null || true)
    [ "$s" = Succeeded ] && break; sleep 5
  done
  echo "$(utc_now) created storage account $TF_STATE_ACCOUNT" >> "$HARNESS_STATE_DIR/cost-events.log"
fi
arm PUT "$SA_PATH/blobServices/default/containers/tfstate?api-version=2023-05-01" '{"properties":{"publicAccess":"None"}}' >/dev/null
oid=$(arm_token | python3 -c 'import sys,json,base64;t=sys.stdin.read().strip().split(".")[1];t+="="*(-len(t)%4);print(json.loads(base64.urlsafe_b64decode(t))["oid"])')
role="ba92f5b4-2d11-453d-a403-e96b0029c9fe" # Storage Blob Data Contributor
ra_name=$(python3 -c 'import uuid,sys;print(uuid.uuid5(uuid.NAMESPACE_URL, sys.argv[1]))' "$SA_PATH/$oid/$role")
arm PUT "$SA_PATH/providers/Microsoft.Authorization/roleAssignments/$ra_name?api-version=2022-04-01" \
  "{\"properties\":{\"roleDefinitionId\":\"/subscriptions/$ARM_SUBSCRIPTION_ID/providers/Microsoft.Authorization/roleDefinitions/$role\",\"principalId\":\"$oid\",\"principalType\":\"ServicePrincipal\"}}" >/dev/null 2>&1 || true
log "state account $TF_STATE_ACCOUNT ready (container tfstate, blob-data role for the service principal)"
