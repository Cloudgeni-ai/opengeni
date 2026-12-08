#!/usr/bin/env bash
# Run the PR's per-workspace engine operator script
# (scripts/operator/orchestrator-workspace-engine.ts, docs/postgres-orchestrator.md
# §3.1) against the test database. It runs on the build host (the dev VM,
# admitted by the Postgres firewall) from the source tree images/build-and-push.sh
# sent there, with `bun install` done once. The admin URL goes over ssh stdin,
# never on a command line.
#
#   soak/engine.sh status [workspaceId|tenant-name]
#   soak/engine.sh move <workspaceId|tenant-name> postgres|temporal
#
# Use soak/move.sh to move a workspace under load and record the move.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
cmd=${1:?usage: soak/engine.sh status [ws] | move <ws> postgres|temporal}
ws=${2:-}
if [ -n "$ws" ]; then
  ws=$(python3 -c 'import json,sys
for t in json.load(open(sys.argv[1])):
    if sys.argv[2] in (t["name"], t["workspaceId"]): print(t["workspaceId"]); break
else: print(sys.argv[2])' "$HARNESS_STATE_DIR/tenants.json" "$ws")
  [[ "$ws" =~ ^[0-9a-f-]{36}$ ]] || { echo "not a workspace id: $ws" >&2; exit 2; }
fi
engine=${3:-}
case "$cmd:$engine" in status:|move:postgres|move:temporal) ;; *) echo "usage: soak/engine.sh status [ws] | move <ws> postgres|temporal" >&2; exit 2;; esac
enc() { python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; }
url="postgres://opengeniadmin:$(enc "$PG_ADMIN_PASSWORD")@$PG_SERVER_NAME.postgres.database.azure.com:5432/opengeni?sslmode=require"
key="${BUILD_SSH_KEY:-$HOME/.ssh/pgorch}"
src_sha=$(ssh -i "$key" -o BatchMode=yes "$BUILD_HOST" "cat $BUILD_WORKTREE/.w4-source-sha 2>/dev/null || true")
detect_deployed
case "$src_sha" in "$deployed_tag"*) ;; *) log "warning: build host source ${src_sha:-unknown} differs from the deployed tag $deployed_tag";; esac
printf '%s' "$url" | ssh -i "$key" -o BatchMode=yes "$BUILD_HOST" \
  "cd $BUILD_WORKTREE && export PATH=\$HOME/.bun/bin:\$PATH OPENGENI_MAINTENANCE_DATABASE_URL=\"\$(cat)\" && bun scripts/operator/orchestrator-workspace-engine.ts $cmd $ws $engine"
