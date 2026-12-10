#!/usr/bin/env bash
# Create (idempotently) N load-test tenants: one organization (managed account)
# with one workspace and one workspace API key each, so load can be spread
# across organizations the way production traffic is. Every message send takes
# an exclusive per-organization lock, so a single-organization run measures that
# lock rather than the orchestrator (see RESULTS-temporal-baseline.md).
#
#   deploy/tenants.sh <count>
#
# Configured-mode deployments have no API to create organizations, so this
# writes test rows directly (admin connection through the loadtest-tools pod):
# managed_accounts (external_source 'opengeni:loadtest'), workspaces and
# api_keys (credential_kind 'workspace'). Tokens are generated here, stored
# only in $HARNESS_STATE_DIR/tenants.json (mode 600) and the Kubernetes Secret
# loadtest-tenants that the loadgen pod mounts; they are never printed.
# Requests still carry the deployment access key for the perimeter; the bearer
# workspace key selects the tenant.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../lib/common.sh"
. "$HERE/../lib/kube.sh"
. "$HERE/../lib/sql.sh"
count=${1:?usage: tenants.sh <count>}
file="$HARNESS_STATE_DIR/tenants.json"
umask 077
[ -f "$file" ] || echo '[]' > "$file"

# Same workspace permissions the configured key's own membership has.
perms=$(psql_tools -d opengeni -At -c "select permissions::text from workspace_memberships where subject_id = 'configured:key' order by created_at limit 1")
if [ -z "$perms" ]; then
  # A fresh database: the first authenticated API call creates the configured
  # key's organization and membership. Make it from the in-cluster loadgen pod.
  kapply "$HERE/../k8s/loadgen.yaml" >/dev/null
  kubectl -n "$LOADTEST_NAMESPACE" wait --for=condition=Ready pod/loadgen --timeout=300s >/dev/null
  kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c \
    'bun -e "const r = await fetch(process.env.OPENGENI_API_URL + \"/v1/access/me\", { headers: { authorization: \"Bearer \" + process.env.OPENGENI_ACCESS_KEY } }); console.log(\"access/me\", r.status)"' >&2 || true
  perms=$(psql_tools -d opengeni -At -c "select permissions::text from workspace_memberships where subject_id = 'configured:key' order by created_at limit 1")
fi
[ -n "$perms" ] || { echo "configured key membership not found; call the API once first" >&2; exit 1; }

python3 - "$file" "$count" > "$HARNESS_STATE_DIR/tenants.todo" <<'PY'
import json, sys
have = {t["name"] for t in json.load(open(sys.argv[1]))}
for i in range(int(sys.argv[2])):
    name = f"lt-tenant-{i:03d}"
    if name not in have:
        print(name)
PY

created=0
while read -r name; do
  [ -n "$name" ] || continue
  token="ogk_$(openssl rand -hex 32)"
  hash=$(printf '%s' "$token" | sha256sum | cut -d' ' -f1)
  ids=$(psql_tools -d opengeni -At -F' ' -v ON_ERROR_STOP=1 <<SQL
begin;
insert into managed_accounts (name, external_source, external_id)
  values ('$name', 'opengeni:loadtest', '$name')
  on conflict (external_source, external_id) do update set updated_at = now()
  returning id \gset acct_
select set_config('opengeni.account_id', :'acct_id', true);
insert into workspaces (account_id, name, external_source, external_id)
  values (:'acct_id', '$name', 'opengeni:loadtest', '$name')
  on conflict (account_id, external_source, external_id) do update set updated_at = now()
  returning id \gset ws_
select set_config('opengeni.workspace_id', :'ws_id', true);
insert into workspace_inference_controls (workspace_id, account_id) values (:'ws_id', :'acct_id') on conflict do nothing;
update api_keys set revoked_at = now() where workspace_id = :'ws_id' and name = 'loadtest' and revoked_at is null;
insert into api_keys (account_id, workspace_id, name, prefix, key_hash, permissions, credential_kind)
  values (:'acct_id', :'ws_id', 'loadtest', '${token:0:14}', '$hash', '$perms'::jsonb, 'workspace');
commit;
select :'acct_id', :'ws_id';
SQL
)
  read -r acct ws <<<"$(echo "$ids" | tail -1)"
  python3 - "$file" "$name" "$acct" "$ws" "$token" <<'PY'
import json, sys
f, name, acct, ws, token = sys.argv[1:]
items = [t for t in json.load(open(f)) if t["name"] != name]
items.append({"name": name, "accountId": acct, "workspaceId": ws, "token": token})
json.dump(sorted(items, key=lambda t: t["name"]), open(f, "w"))
PY
  created=$((created + 1))
done < "$HARNESS_STATE_DIR/tenants.todo"
rm -f "$HARNESS_STATE_DIR/tenants.todo"

kubectl -n "$LOADTEST_NAMESPACE" create secret generic loadtest-tenants --from-file=tenants.json="$file" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
log "tenants: $created created, $(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1]))))' "$file") total (Secret loadtest-tenants)"

# The kubelet refreshes mounted Secrets lazily (up to a minute or more). A run
# started before the loadgen pod sees the new file sends every request with the
# previous database's keys and gets "workspace not found" (404) throughout.
if kubectl -n "$LOADTEST_NAMESPACE" get pod loadgen >/dev/null 2>&1; then
  want=$(sha256sum < "$file" | cut -d' ' -f1)
  for _ in $(seq 1 180); do
    have=$(kubectl -n "$LOADTEST_NAMESPACE" exec loadgen -- sh -c 'sha256sum < /secret/tenants.json 2>/dev/null' 2>/dev/null | cut -d' ' -f1 || true)
    [ "$have" = "$want" ] && break
    sleep 2
  done
  [ "$have" = "$want" ] && log "loadgen pod sees the new tenants" || { echo "loadgen pod still has old tenants.json" >&2; exit 1; }
fi
