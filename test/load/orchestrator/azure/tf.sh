#!/usr/bin/env bash
# Terraform wrapper for the disposable orchestrator test environment.
# Uses the repo's own deploy/terraform/azure root unchanged, with state in the
# $TF_STATE_ACCOUNT storage account inside the test resource group
# (azure/bootstrap-state.sh creates it).
#
#   tf.sh plan            # writes .generated/tfplan and runs plan-guard
#   tf.sh apply           # applies the guarded plan only
#   tf.sh output          # terraform output -json > .generated/terraform-output.json
#   tf.sh destroy-plan    # guarded destroy plan (needs --allow-delete review)
#
# TF_TARGET="addr1 addr2" limits plan to those resources (for example to leave
# subscription-policy drift such as AKS Defender settings untouched).
#
# Env: ARM_TENANT_ID ARM_SUBSCRIPTION_ID, optional ARM_CLIENT_ID, and
# PG_ADMIN_PASSWORD. Azure sign-in: ARM_USE_OIDC (Opengeni managed sandboxes),
# else the VM's managed identity (ARM_USE_MSI, set here), or a legacy
# ARM_CLIENT_SECRET if one is set. Nothing secret is printed.
# TF_ROOT (default: this checkout's deploy/terraform/azure; point it at the
# deployed commit's worktree), TFVARS_FILE (default azure/test-env.tfvars.json),
# TF_STATE_KEY (default pgorch-test.tfstate), DEVVM_IP (Postgres firewall).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
if [ -z "${ARM_CLIENT_SECRET:-}" ] && [ -z "${ARM_USE_OIDC:-}" ]; then export ARM_USE_MSI=true; fi
ROOT="${TF_ROOT:-$REPO_ROOT/deploy/terraform/azure}"
TFVARS="${TFVARS_FILE:-azure/test-env.tfvars.json}"
case "$TFVARS" in /*) ;; *) TFVARS="$HARNESS_DIR/$TFVARS";; esac
GEN="$HARNESS_STATE_DIR/terraform"
mkdir -p "$GEN"
chmod 700 "$GEN"

: "${PG_ADMIN_PASSWORD:?PG_ADMIN_PASSWORD is required}"
# Extra Postgres firewall rules beyond the AKS egress IP; the default admits the
# dev VM (image builds, ad-hoc psql). Set PG_FIREWALL_JSON='{}' to drop it.
DEVVM_IP="${DEVVM_IP:-98.71.98.72}"
PG_FIREWALL_JSON="${PG_FIREWALL_JSON:-{\"devvm\":{\"start_ip_address\":\"$DEVVM_IP\",\"end_ip_address\":\"$DEVVM_IP\"}}}"
export PG_FIREWALL_JSON

umask 077
python3 - "$GEN/postgres.auto.tfvars.json" <<PY
import json, os, sys
fw = json.loads(os.environ.get("PG_FIREWALL_JSON") or "{}")
json.dump({"postgres": {
  "mode": "managed",
  "name": "${PG_SERVER_NAME}",
  "version": "17",
  "administrator_login": "opengeniadmin",
  "administrator_password": os.environ["PG_ADMIN_PASSWORD"],
  "allow_azure_services": False,
  "firewall_rules": fw,
}}, open(sys.argv[1], "w"))
PY

tfc() { terraform -chdir="$ROOT" "$@"; }
init() {
  tfc init -input=false -reconfigure \
    -backend-config="resource_group_name=$RESOURCE_GROUP" \
    -backend-config="storage_account_name=$TF_STATE_ACCOUNT" \
    -backend-config="container_name=tfstate" \
    -backend-config="key=${TF_STATE_KEY:-pgorch-test.tfstate}" \
    -backend-config="use_azuread_auth=true" >/dev/null
}
vars=(-var-file="$TFVARS" -var-file="$GEN/postgres.auto.tfvars.json")

case "${1:-}" in
  plan)
    init
    targets=(); for t in ${TF_TARGET:-}; do targets+=(-target="$t"); done
    tfc plan -input=false -out="$GEN/tfplan" "${targets[@]}" "${vars[@]}" >"$GEN/plan.log" 2>&1 || { tail -40 "$GEN/plan.log"; exit 1; }
    tfc show -json "$GEN/tfplan" | python3 "$HERE/plan-guard.py" "$RESOURCE_GROUP"
    ;;
  apply)
    init
    [ -f "$GEN/tfplan" ] || { echo "run tf.sh plan first"; exit 1; }
    tfc show -json "$GEN/tfplan" | python3 "$HERE/plan-guard.py" "$RESOURCE_GROUP" >/dev/null
    tfc apply -input=false "$GEN/tfplan" 2>&1 | tee "$GEN/apply.log" | grep -E 'Creat|Modif|Destr|Error|Apply complete' || true
    rm -f "$GEN/tfplan"
    ;;
  output)
    init
    tfc output -json > "$GEN/terraform-output.json"
    python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print({k: v["value"] for k, v in d.items() if not v.get("sensitive") and isinstance(v["value"], (str, int, bool))})' "$GEN/terraform-output.json"
    ;;
  destroy-plan)
    init
    tfc plan -destroy -input=false -out="$GEN/tfplan" "${vars[@]}" >"$GEN/plan.log" 2>&1 || { tail -40 "$GEN/plan.log"; exit 1; }
    tfc show -json "$GEN/tfplan" | python3 "$HERE/plan-guard.py" "$RESOURCE_GROUP" --allow-delete
    ;;
  destroy-apply)
    init
    tfc show -json "$GEN/tfplan" | python3 "$HERE/plan-guard.py" "$RESOURCE_GROUP" --allow-delete >/dev/null
    tfc apply -input=false "$GEN/tfplan"
    ;;
  *) echo "usage: tf.sh plan|apply|output|destroy-plan|destroy-apply"; exit 2;;
esac
