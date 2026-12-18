---
"opengeni": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/runtime": minor
---

**Breaking, action required for self-hosted deployments that use OpenSandbox.** The OpenSandbox sandbox backend was removed. Opengeni now runs agent sandboxes on Opengeni compute (its own Firecracker microVMs), on Connected Machines, or on the other existing backends. The OpenSandbox code, the chart's OpenSandbox inventory RBAC and alert rules, the OpenSandbox stack wrapper and operator scripts, the observability `--opensandbox` overlay, the Azure Terraform sandbox node pool and the `OPENGENI_OPENSANDBOX_*` settings are gone. Deployments that don't set `OPENGENI_SANDBOX_BACKEND=opensandbox` need no action.

Switch before you upgrade:

1. Set `OPENGENI_SANDBOX_BACKEND` wherever you set it today (Helm `config.OPENGENI_SANDBOX_BACKEND`, your runtime Secret, or an `extraEnv` entry) to `compute` for Opengeni compute, whose hosts need `/dev/kvm` (bare metal, or a cloud VM with nested virtualization). Where KVM isn't available, set `selfhosted` and connect machines under Settings → Workspace → Machines. See [Sandboxes](https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/self-hosting.md#sandboxes).
2. Until you switch, nothing changes: `helm upgrade` stops with this message and the running release keeps working. The same happens for the observability chart with `opengeni.opensandbox.enabled`, a Terraform plan with `sandbox_node_pool.enabled = true`, and a deployment plan contract with `sandbox.backend: opensandbox`. A deployment configured by environment variable refuses to start with the same message.
   - `helm upgrade` reads Secrets you didn't create with the chart (`secret.existingSecret`, a separate migration Secret, or one an `extraEnv` entry references) from the cluster. A render without cluster access (`helm template`, Argo CD) can't see them. There a pre-upgrade hook checks the backend each enabled API, worker and catalog import Job will get, through the same references, and stops before anything changes: the migration Job, or a small `<release>-sandbox-backend-check` Job when the migration Job doesn't run before the upgrade (for example a worker-only release, or migrations disabled or moved to a post-upgrade hook). So you can switch by changing only the Secret: the render doesn't refuse a stale `config` value that a Secret it can't read may override, and the hook reads the live Secret.
   - Set `OPENGENI_SANDBOX_BACKEND` in an `extraEnv` entry as a literal or with `valueFrom` from a ConfigMap or Secret key. A value built with Kubernetes `$(NAME)` expansion or read from a pod field (`fieldRef`, `resourceFieldRef`) can't be checked before the pods start, so the upgrade stops and asks you to change it.
3. Existing chats keep their history.
   - On `compute`, a chat continues on its next turn from its last saved `/workspace`. Files outside `/workspace` and running processes are not kept. To keep the latest changes, let active chats go idle before you upgrade.
   - On `selfhosted`, a chat runs only after someone picks a Connected Machine for it. It then works in that machine's own folder, not the saved OpenSandbox `/workspace`, so copy over any files it still needs.

After the upgrade, remove the leftover OpenSandbox components. The Opengeni upgrade itself removes the chart's `<release>-opensandbox-inventory` Role and RoleBinding. Nothing renews the sandboxes this install left on OpenSandbox any more, so OpenSandbox deletes them by itself within 24 hours; you don't need to delete them.

OpenSandbox itself (its controller and server, CRDs, namespaces and cluster RBAC) belongs to the whole cluster. Remove it only if you run it and nothing else uses it: every Opengeni install and any other app that used this OpenSandbox has switched to another backend or been stopped. An idle install has no sandboxes, so an empty sandbox list alone doesn't prove that. At least 24 hours after the upgrade, run both commands:

```bash
kubectl get deploy,statefulset,daemonset,cronjob -A -o json \
  | jq -r '.items[] | select(.metadata.namespace != "opensandbox-system" and (tostring | test("opensandbox"; "i"))) | "\(.metadata.namespace)/\(.metadata.name)"'
kubectl get batchsandboxes.sandbox.opensandbox.io,pools.sandbox.opensandbox.io,sandboxsnapshots.sandbox.opensandbox.io -A
```

The first lists workloads outside OpenSandbox's own namespace that still mention it, for example an install with `OPENGENI_SANDBOX_BACKEND=opensandbox` or `OPENGENI_OPENSANDBOX_*` settings in its environment. Settings kept only in a Secret don't show up there, so also check the other installs you know of. If either command prints anything, or you aren't sure who else uses OpenSandbox, leave it in place. Otherwise uninstall it and remove what it leaves behind:

```bash
helm uninstall opensandbox -n opensandbox-system   # if you installed it with kubectl apply, delete those objects instead
kubectl delete namespace opensandbox opensandbox-system
kubectl delete crd batchsandboxes.sandbox.opensandbox.io pools.sandbox.opensandbox.io sandboxsnapshots.sandbox.opensandbox.io
kubectl get clusterrole,clusterrolebinding -o name | grep -i opensandbox   # delete any that remain
```

Deleting the namespaces removes the `opensandbox-api-key` and `opensandbox-secure-access` Secrets, the secure-access ConfigMap and the controller metrics Service. Finally:

- remove the `OPENGENI_OPENSANDBOX_*` keys from your runtime Secret;
- drop `--opensandbox` and `values.opensandbox.yaml` from your observability install;
- set `sandbox_node_pool.enabled = false` in the Azure Terraform. The next apply stops managing the pool but doesn't delete it, because another release on the cluster may still run sandboxes there. Once nothing uses it, delete it in Azure: `az aks nodepool delete --resource-group <resource-group> --cluster-name <cluster> --name <pool>` (the pool is named `sandbox` unless you set `sandbox_node_pool.name`).
