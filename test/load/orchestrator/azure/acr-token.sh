#!/usr/bin/env bash
# Print an ACR refresh token (for `docker login --password-stdin` with user
# 00000000-0000-0000-0000-000000000000) using the ARM_* service principal.
# Output is a credential: pipe it, never echo it to logs.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
arm_token="$(curl -fsS -X POST "https://login.microsoftonline.com/$ARM_TENANT_ID/oauth2/v2.0/token" \
  --data-urlencode "client_id=$ARM_CLIENT_ID" --data-urlencode "client_secret=$ARM_CLIENT_SECRET" \
  --data-urlencode "scope=https://management.azure.com/.default" --data-urlencode "grant_type=client_credentials" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')"
curl -fsS -X POST "https://$ACR_LOGIN_SERVER/oauth2/exchange" \
  --data-urlencode "grant_type=access_token" --data-urlencode "service=$ACR_LOGIN_SERVER" \
  --data-urlencode "tenant=$ARM_TENANT_ID" --data-urlencode "access_token=$arm_token" \
  | python3 -c 'import sys,json;sys.stdout.write(json.load(sys.stdin)["refresh_token"])'
