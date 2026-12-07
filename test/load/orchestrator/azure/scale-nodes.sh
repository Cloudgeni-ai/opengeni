#!/usr/bin/env bash
# Scale the test AKS node pool for a load level (REST, inside the test RG only).
# Terraform keeps node_count=3; a later tf.sh plan shows the drift and returns it to 3.
#
#   azure/scale-nodes.sh <count>
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../lib/common.sh"
. "$HERE/../lib/kube.sh"
count=${1:?usage: scale-nodes.sh <count>}
pool="$AKS_PATH/agentPools/${AKS_POOL:-system}?api-version=2024-09-01"
arm GET "$pool" | python3 -c '
import json, sys
p = json.load(sys.stdin)
props = {k: v for k, v in p["properties"].items() if k not in ("provisioningState", "powerState", "nodeImageVersion", "currentOrchestratorVersion", "eTag")}
props["count"] = int(sys.argv[1])
print(json.dumps({"properties": props}))' "$count" > "$HARNESS_STATE_DIR/agentpool-scale.json"
log "scaling node pool to $count (was $(arm GET "$pool" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"]["count"])'))"
arm PUT "$pool" "$(cat "$HARNESS_STATE_DIR/agentpool-scale.json")" >/dev/null
for _ in $(seq 1 120); do
  state=$(arm GET "$pool" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"]["provisioningState"])')
  [ "$state" = Succeeded ] && break
  sleep 10
done
kubectl get nodes --no-headers | wc -l | xargs -I{} echo "nodes ready in cluster: {}" >&2
echo "$(utc_now) node pool count=$count state=$state" >> "$HARNESS_STATE_DIR/node-scale.log"
