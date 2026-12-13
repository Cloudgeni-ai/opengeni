#!/usr/bin/env bash
# Print an ACR refresh token (for `docker login --password-stdin` with user
# 00000000-0000-0000-0000-000000000000) from an ARM token (see arm_token in
# lib/kube.sh: managed identity, federated token or legacy client secret).
# Output is a credential: pipe it, never echo it to logs.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
arm_token="$(arm_token)"
curl -fsS -X POST "https://$ACR_LOGIN_SERVER/oauth2/exchange" \
  --data-urlencode "grant_type=access_token" --data-urlencode "service=$ACR_LOGIN_SERVER" \
  --data-urlencode "tenant=$ARM_TENANT_ID" --data-urlencode "access_token=$arm_token" \
  | python3 -c 'import sys,json;sys.stdout.write(json.load(sys.stdin)["refresh_token"])'
