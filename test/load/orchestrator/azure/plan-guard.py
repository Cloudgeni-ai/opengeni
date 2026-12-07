#!/usr/bin/env python3
"""Refuse a Terraform plan that touches anything outside the test resource group.

Usage: terraform show -json tfplan | plan-guard.py RESOURCE_GROUP [--allow-delete]

Every managed resource change must either carry resource_group_name == RG or an
id/scope/server_id/etc. under /resourceGroups/RG/. Resource groups themselves
may not be created, changed or deleted. Deletes/replacements are refused unless
--allow-delete is passed (used only by the teardown script).
"""
import json
import sys

rg = sys.argv[1].lower()
allow_delete = "--allow-delete" in sys.argv
plan = json.load(sys.stdin)
marker = f"/resourcegroups/{rg}/"
problems = []
summary = []


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from strings(v)


for rc in plan.get("resource_changes", []):
    if rc.get("mode") != "managed":
        continue
    actions = rc["change"]["actions"]
    if actions == ["no-op"] or actions == ["read"]:
        continue
    addr = rc["address"]
    summary.append(f"{'/'.join(actions):>14}  {addr}")
    if rc["type"] == "azurerm_resource_group":
        problems.append(f"{addr}: resource group changes are not allowed")
        continue
    if ("delete" in actions) and not allow_delete:
        problems.append(f"{addr}: delete/replace refused (pass --allow-delete for teardown)")
    after = rc["change"].get("after") or {}
    before = rc["change"].get("before") or {}
    unknown = rc["change"].get("after_unknown") or {}
    state = after or before
    rgn = (state.get("resource_group_name") or "").lower()
    if rgn and rgn != rg:
        problems.append(f"{addr}: resource_group_name={rgn}")
        continue
    if rgn == rg:
        continue
    # Child resources (configs, firewall rules, role assignments, containers):
    # every ARM id they reference must live in the RG.
    ids = [s.lower() for s in strings(state) if s.lower().startswith("/subscriptions/")]
    outside = [i for i in ids if marker not in i + "/"]
    if outside:
        problems.append(f"{addr}: references outside RG: {outside}")
    elif not ids and not unknown:
        problems.append(f"{addr}: could not prove the resource is inside the RG")

print("\n".join(summary) or "(no changes)")
if problems:
    print("\nPLAN REFUSED:", file=sys.stderr)
    for p in problems:
        print("  - " + p, file=sys.stderr)
    sys.exit(2)
print(f"\nplan-guard: all {len(summary)} changes are inside {rg}")
