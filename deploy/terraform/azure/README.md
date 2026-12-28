# Opengeni Azure Reference Deployment

This Terraform root module is the Azure reference substrate for Opengeni. It is intentionally focused on platform primitives and does not store application secrets in source control.

## What It Creates

- Resource group, when `create_resource_group = true`.
- Azure Container Registry.
- AKS cluster with OIDC issuer and workload identity enabled.
- Azure Key Vault with RBAC authorization enabled.
- Azure Database for PostgreSQL Flexible Server when `postgres.mode = "managed"`.
- `pgcrypto`, `pgvector`, `btree_gin`, and `pg_trgm` enablement for managed Postgres through the `azure.extensions` server configuration. `btree_gin` is required by the upstream Temporal PostgreSQL visibility schema; `btree_gin` and `pg_trgm` also back indexed conversation message search.
- Optional PostgreSQL firewall rules through `postgres.allow_azure_services` or `postgres.firewall_rules`.
- Optional private networking (`private_networking`, off by default): a virtual network and subnets or existing ones, AKS nodes in that network, a private AKS API server, and private endpoints with private DNS zones for managed PostgreSQL, the storage account, Key Vault, and the registry. See [Private networking](#private-networking).
- Optional managed PostgreSQL high availability, custom maintenance window, pinned `max_connections`, and CPU/connection saturation alerts (see the Managed PostgreSQL sections below).
- Azure Storage account and private Blob container when `object_storage.mode = "managed"` and `object_storage.api = "azure-blob"`.
- ACR pull role assignment for AKS kubelet identity.
- Optional AKS Microsoft Defender attachment to an existing Log Analytics workspace.
- Optional namespace-scoped AKS Container Insights log collection into the observability Log Analytics workspace, with a mandatory daily ingestion cap.

Connected Machines (`OPENGENI_SANDBOX_BACKEND=selfhosted`) add one more deployed
component, the `opengeni-relay` stream relay. Its image is pushed to the same
Azure Container Registry as the API/worker/web images (no extra registry
resource is required). The relay pairs each channel's producer and consumer in a
per-replica in-memory registry, so its public wss ingress must route both dials
for a channel to the same replica (consistent-hash / session affinity keyed on
the channel) whenever more than one relay replica runs. See `docs/deployment.md`
(Connected Machines) for the full relay/NATS/secret wiring.

## Outbound connection capacity

`aks_outbound_ports_allocated` sets SNAT ports per node on the existing static
egress IP. The default `0` preserves Azure's automatic allocation; an explicit
value must be a multiple of 8. Size it against **all** node-pool ceilings plus
upgrade surge, not the current node count: one IP supplies 64,000 ports, so
4,000 ports per node supports at most 16 nodes including surge. This root does
not add outbound IPs when the budget is exceeded.

When importing a cluster or reconciling an operational repair, pass the live
explicit allocation so Terraform does not reset it to automatic. Monitor Azure
`UsedSnatPorts`, `AllocatedSnatPorts` and failed `SnatConnectionCount`, together
with actual application journeys. Change the cluster through AKS rather than
editing its managed load balancer directly; network changes can affect flows.
See [Microsoft's allocation guidance](https://learn.microsoft.com/en-us/azure/aks/configure-load-balancer-standard#configure-the-allocated-outbound-ports).

## Phases

Use `deployment_phase = "bootstrap"` to create cloud substrate before runtime dependencies are known. Bootstrap mode does not require Temporal, object storage, or external Postgres endpoints unless those resources are being created by Terraform.

Use `deployment_phase = "complete"` when rendering or applying a fully configured deployment. Complete mode requires all external runtime endpoints, except `temporal.mode = "officialChart"` uses the stack-wrapper managed upstream Temporal service endpoint.

## Existing Services

Use existing customer infrastructure by setting:

```hcl
postgres = {
  mode          = "external"
  existing_host = "customer-postgres.postgres.database.azure.com"
}

temporal = {
  mode          = "external"
  existing_host = "customer-temporal.example.com:7233"
  namespace     = "default"
  task_queue    = "opengeni-runs-ts"
}

object_storage = {
  mode = "external"
  api  = "azure-blob"
}
```

External mode means Terraform does not create that dependency. The Helm values or secret manager integration must still provide the runtime values expected by Opengeni, such as `OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING` for Azure Blob.

## AKS Capacity and staged rollout

The `aks` object is the one authoritative model for the system pool. It owns
node count, VM size, autoscaling, bounds, pod density, OS disk settings, and
rotation name. Fixed pools keep an explicit `node_count`; autoscaled pools keep
`node_count` as a validation anchor but omit it from the AzureRM resource
configuration. AzureRM 4.72.0 then retains the provider-reported live count
instead of attempting an unsupported `node_count` update on an existing
autoscaled pool.

A fixed pool is still configured directly:

```hcl
aks = {
  node_count = 5
}
```

An already-existing fixed pool must not jump directly to an unbounded or
rotation-sensitive configuration. Use the `bounds` phase, explicitly attest
that the refreshed pool is still fixed, preserve every rotation-sensitive
field, and bind `node_count` to the exact live count. The live count must fit
inside the requested bounds, so enabling autoscaling cannot immediately create
nodes beyond the reviewed maximum. Terraform then omits `node_count` from the
desired autoscaled resource and lets Azure own the converging live count.

```hcl
aks_existing_pool = true

aks = {
  node_count           = 6
  vm_size              = "Standard_D4ds_v4"
  auto_scaling_enabled = true
  min_count            = 3
  max_count            = 6
  max_pods             = 30
  os_disk_size_gb      = 128
  os_disk_type         = "Managed"
  temporary_name_for_rotation = null
}

aks_rollout = {
  phase = "bounds"
  expected_existing = {
    auto_scaling_enabled        = false
    vm_size                     = "Standard_D4ds_v4"
    max_pods                    = 30
    os_disk_size_gb             = 128
    os_disk_type                = "Managed"
    temporary_name_for_rotation = null
  }
}
```

Review the saved plan and require an in-place update limited to autoscaling and
its bounds. After apply, refresh provider state and verify the live count is
inside the bounds before any later bounds or rotation change.

For the observed staging pool, phase 1 must change only autoscaling bounds. The
SKU, pod density, managed-disk type, and rotation name below are the existing
live settings and are repeated to make accidental rotation visible in the
plan. The staging composition must set `aks_existing_pool = true`; omitting
`aks_rollout` then fails closed instead of silently selecting the new-cluster
`direct` phase. Do not add the later replacement SKU or temporary pool in this
phase.

```hcl
aks_existing_pool = true

aks = {
  node_count           = 3
  vm_size              = "Standard_D4ds_v4"
  auto_scaling_enabled = true
  min_count            = 3
  max_count            = 3
  max_pods             = 30
  os_disk_size_gb      = 128
  os_disk_type         = "Managed"
  temporary_name_for_rotation = null
}

aks_rollout = {
  phase = "bounds"
  expected_existing = {
    auto_scaling_enabled = true
    vm_size      = "Standard_D4ds_v4"
    max_pods     = 30
    os_disk_size_gb = 128
    os_disk_type = "Managed"
    temporary_name_for_rotation = null
  }
}
```

`aks_rollout.phase = "bounds"` reads the existing `system` pool through the
AzureRM node-pool data source and requires both the expected snapshot and direct
`aks` rotation-sensitive fields to match that refreshed live state. Autoscaling
must remain enabled and rotation settings must remain null. The official staging
apply owner must
first confirm authoritative state ownership, resolve the pool's health, clean
up or reschedule the observed workload so three nodes can fit, and take a
rollback point. After the bounds-only apply, wait for the autoscaler and refresh
state until the live/provider count is 3. Recheck provisioning state, regional
quota, Azure CNI/IP capacity, PDB and drain behavior, and the four bound RWO
disks before considering any replacement.

Only a separately reviewed follow-up may use the rotation phase. Its saved plan
would carry the refreshed count and quota evidence explicitly:

```hcl
aks = {
  node_count                  = 3
  vm_size                     = "Standard_E4as_v6"
  auto_scaling_enabled        = true
  min_count                   = 3
  max_count                   = 3
  max_pods                    = 60
  os_disk_size_gb             = 128
  os_disk_type                = "Managed"
  temporary_name_for_rotation = "systemtemp"
}

aks_rollout = {
  phase = "rotation"
  rotation_preflight = {
    observed_node_count    = 3
    regional_vcpu_used     = 66
    regional_vcpu_limit    = 80
    rotation_vcpu_per_node = 4
  }
}
```

The module rejects rotation unless the caller's observed count exactly matches
the refreshed live/provider node-pool count, that live count is within the
requested bounds, and the temporary-pool peak—calculated from the live count—fits
the supplied regional quota headroom. For the example, the modeled peak is
78/80 vCPU. The follow-up still
requires an operator-reviewed read-only plan, RWO drain/reattach and rollback
evidence, and a fresh quota/SKU/preflight check. These settings are operational
guardrails, not a cost-savings claim; actual savings require authoritative
billing evidence.

### Retired OpenSandbox user pool

OpenSandbox was removed from Opengeni, so this module no longer creates the
dedicated `sandbox_node_pool`. The variable is kept so existing tfvars still
load, and a plan fails while `sandbox_node_pool.enabled = true`, before
anything changes. After switching Opengeni to another sandbox backend and
removing the OpenSandbox components (see the release notes), set it to
`false` or remove it. The next apply only stops managing the pool (a `removed`
block with `destroy = false`); it never deletes it, because another release on
the cluster may still run sandboxes there. Delete the pool in Azure once
nothing uses it.

## Container Logs (Container Insights)

Kubernetes keeps container stdout/stderr only for the lifetime of each pod.
`aks_container_insights` retains it in the observability Log Analytics
workspace, so it requires `observability.enabled = true`:

```hcl
aks_container_insights = {
  enabled                  = true
  namespaces               = ["opengeni", "opengeni-platform"]
  workspace_daily_quota_gb = 5
}
```

When enabled, Terraform:

- Enables the AKS monitoring addon (`oms_agent`) with managed-identity
  ingestion (`msi_auth_for_monitoring_enabled = true`).
- Creates one data collection rule, `MSCI-<location>-<cluster>`, and associates
  it to the cluster as `ContainerInsightsExtension`, the exact name Container
  Insights looks up.
- Collects only the listed namespaces (`namespaceFilteringMode = "Include"`).
  The default streams are the logs-and-events preset: `ContainerLogV2`,
  `KubeEvents`, and `KubePodInventory`. `data_collection_interval` (default
  `5m`) governs inventory sampling, not log latency.
- Sets `daily_quota_gb` on the workspace. The cap is required: a log loop must
  not produce an unbounded bill. When it is reached, the workspace stops
  ingesting until its daily reset, including Application Insights data that
  shares the workspace, so set it well above normal ingestion.
- Creates the `<name_prefix>-logs-daily-cap` scheduled query alert. It reads
  `_LogOperation`, which is not subject to the cap, and notifies the
  observability action group when ingestion stops for the day. It evaluates
  every 15 minutes over a one-hour window, so a late-arriving `OverQuota`
  record is still counted, and mutes repeat notifications for six hours.
- Creates the `<name_prefix>-logs-collection-stopped` scheduled query alert.
  It fires when no `ContainerLogV2` line from the listed namespaces arrived in
  the last 30 minutes (a deleted association, an agent that cannot
  authenticate, or the addon removed out of band) and resolves when collection
  resumes. List at least one namespace that always logs.
- Optionally applies `container_log_transform_kql`, an ingestion-time
  [transformation](https://learn.microsoft.com/azure/azure-monitor/containers/container-insights-transformations)
  that runs only on `ContainerLogV2`, in its own data flow into the standard
  table. Use it to redact values that must not be retained, such as request
  query strings in ingress access logs. It must start with `source` and may use
  only the KQL that transformations support; Azure validates it when the rule
  is created or updated.

Retention is the workspace's 30 days. Query retained pod output with KQL, for
example:

```kusto
ContainerLogV2
| where PodNamespace == "opengeni" and PodName startswith "opengeni-api-"
| where TimeGenerated > ago(1h)
| project TimeGenerated, PodName, ContainerName, LogSource, LogMessage
```

The addon runs a DaemonSet and one ReplicaSet in `kube-system` with CPU and
memory requests on every node. Check node request headroom before enabling it
on a saturated pool. Disabling the object removes the addon, the rule, the
association, and the cap; data already ingested remains until retention
expires.

## Managed PostgreSQL Capacity

Keep non-secret production capacity separate from the credential-bearing `postgres`
object. This lets private deployment automation pin the live capacity without
copying or rewriting the administrator password:

```hcl
managed_postgres_capacity = {
  sku_name          = "GP_Standard_D4ds_v5"
  storage_mb        = 131072
  storage_tier      = "P10"
  auto_grow_enabled = true
}
```

When set, this policy is authoritative for managed PostgreSQL compute and
storage. When omitted, the existing `postgres.sku_name` and
`postgres.storage_mb` behavior is unchanged and provider defaults apply to
storage tier and autogrow.

`max_connections` is optional. Azure computes the default from the memory of
the SKU the server was created with and does not change it when compute is
scaled later, so a server created small keeps a small connection limit after a
scale-up. When set, Terraform manages the static `max_connections` parameter.
The azurerm provider restarts the server whenever it first adopts or changes
that value, so change it only inside a planned maintenance step. When the
server has read replicas, raise the replica's `max_connections` (and compute)
first: Azure requires replicas to be at least as large as the primary for
`max_connections`, `max_worker_processes`, and related parameters.

## Managed PostgreSQL Availability

`managed_postgres_availability` adds a high-availability standby and a custom
planned-maintenance window without touching the credential-bearing `postgres`
object:

```hcl
managed_postgres_availability = {
  high_availability = {
    mode = "ZoneRedundant" # or "SameZone"
  }
  maintenance_window = {
    day_of_week  = 3 # 0 = Sunday, UTC
    start_hour   = 2
    start_minute = 0
  }
  update_timeout = "120m" # Terraform update timeout for the server
}
```

Null (the default) keeps high availability disabled and lets Azure choose the
maintenance window. Enabling HA on an existing server is an online operation,
but it provisions and seeds a standby, so do it while write activity is low.
Zone-redundant HA needs a General Purpose or Memory Optimized SKU in a region
with availability zones.

Seeding the standby can outlast the provider's 60-minute update timeout. Set
`update_timeout` (a whole number of minutes or hours) so Terraform keeps
polling instead of failing the apply while Azure is still working, and give the
automation that runs the apply a longer bound than this value. Azure changes a
custom maintenance window only from the next monthly cycle; a maintenance that
was already notified keeps its scheduled time.

With HA enabled, Azure fails over to the standby for planned maintenance and
for unplanned outages, which swaps the primary and standby zones. The server
resource therefore ignores later changes to `zone` and
`high_availability[0].standby_availability_zone`, so a plan never tries to fail
back or rejects a zone Azure moved. Use a planned failover when the primary
should return to a preferred zone. For the same reason
`standby_availability_zone` is used only when HA is first enabled; to move the
standby later, use a planned failover or disable and re-enable HA.

## Managed PostgreSQL Alerts

`managed_postgres_alerts` creates Azure Monitor metric alerts on the managed
server and routes them to the `observability` action group, so it requires
`postgres.mode = "managed"` and `observability.enabled = true`:

```hcl
managed_postgres_alerts = {
  max_connections     = 429 # the server's effective max_connections
  cpu_percent         = 80
  connections_percent = 80
  severity            = 2
}
```

- CPU: average `cpu_percent` above `cpu_percent` for 15 minutes.
- Connections: maximum `active_connections` above
  `floor(max_connections * connections_percent / 100)` over 5 minutes. Azure
  exposes connections only as an absolute count, so `max_connections` must
  match the live parameter. It defaults to
  `managed_postgres_capacity.max_connections` when that is pinned.

## Private networking

`private_networking` is off by default. With it off, the module plans exactly
what it planned before the mode existed: every new argument evaluates to null
and every new resource has an empty count, so an existing deployment sees no
change. With it on, the module can:

- create a virtual network with a node subnet and a private endpoint subnet,
  or use an existing network and subnets by resource ID;
- place the AKS node pools in the node subnet and, optionally, make the AKS
  API server private;
- add a private endpoint, with its private DNS zone, for managed PostgreSQL,
  the storage account, Key Vault, and the container registry;
- disable the public endpoint of each of those four services, one by one.

Outbound traffic is not part of this mode. The nodes still reach the internet
through the cluster's public load balancer and its static egress IP
(`outbound_type = "loadBalancer"`). Routing egress through Azure Firewall or
another network virtual appliance is not modelled by this module.

Status: this mode is covered by `terraform validate` and by plan and apply
tests against a mocked provider. It has not been applied to a real Azure
subscription from this repository. Prove it in a non-production subscription
before relying on it.

A complete example with three variants (new network, existing hub-and-spoke
network, endpoints only for an existing deployment) is in
[`private-networking.tfvars.example`](private-networking.tfvars.example).

### New deployment

```hcl
private_networking = {
  enabled = true

  aks = {
    nodes_in_virtual_network = true
    private_cluster_enabled  = true
    service_cidr             = "172.20.0.0/16"
    dns_service_ip           = "172.20.0.10"
  }

  postgres       = { public_network_access_enabled = false }
  object_storage = { public_network_access_enabled = false }
  key_vault      = { public_network_access_enabled = false }
  registry       = { public_network_access_enabled = false }
}

storage_data_plane_available = false # Terraform runs outside the network
```

This creates `<name_prefix>-vnet` (`10.60.0.0/16`) with
`<name_prefix>-aks-nodes` (`10.60.0.0/20`) and
`<name_prefix>-private-endpoints` (`10.60.16.0/24`), four private DNS zones
linked to that network, and four private endpoints named
`<name_prefix>-<service>-pe`. Override names and ranges under
`virtual_network` and `subnets`.

Two things are deliberately explicit:

- `aks.nodes_in_virtual_network` has no default. `true` is right for a new
  cluster and replaces an existing one; `false` leaves the cluster's network
  alone and only adds the endpoints.
- Each service keeps its public endpoint until its
  `public_network_access_enabled` is `false`. Enabling the mode adds a private
  path; it does not close the public one. The `private_networking` output
  reports which public endpoints are still open.
- A public endpoint can only be closed when the cluster reaches the private
  endpoints: `aks.nodes_in_virtual_network = true`, or an existing network
  that the operator confirms the cluster routes to (see "Existing
  deployments").
- With the nodes in the virtual network, a public endpoint can only be
  closed when the cluster also resolves that service's private zone: the
  module creates and links the zone, links an existing zone
  (`private_dns_zones.link_existing_to_virtual_network = true`), or you
  confirm that the nodes already resolve the existing zones with
  `private_dns_zones.resolution_confirmed = true` (see "Existing network and
  hub-and-spoke DNS"). On an existing network a module link counts only when
  the network uses Azure-provided DNS and the cluster is new; an existing
  cluster always needs the confirmation.

Size the node subnet for Azure CNI: every node reserves `max_pods + 1`
addresses, for the system pool and the optional sandbox pool together, plus
upgrade surge. All pools of the cluster join the same node subnet. Azure's
default Kubernetes service range is `10.0.0.0/16` with DNS at `10.0.0.10`; set
`aks.service_cidr` and `aks.dns_service_ip` when that range is used by the
virtual network or by any network connected to it.

### Existing network and hub-and-spoke DNS

```hcl
private_networking = {
  enabled = true

  virtual_network = {
    create      = false
    existing_id = "/subscriptions/<subscription>/resourceGroups/<rg>/providers/Microsoft.Network/virtualNetworks/<network>"
  }
  subnets = {
    aks_nodes         = { existing_id = "<network id>/subnets/<node subnet>" }
    private_endpoints = { existing_id = "<network id>/subnets/<endpoint subnet>" }
  }
  private_dns_zones = {
    create = false
    existing_ids = {
      postgres  = "<zone resource ID for privatelink.postgres.database.azure.com>"
      blob      = "<zone resource ID for privatelink.blob.core.windows.net>"
      key_vault = "<zone resource ID for privatelink.vaultcore.azure.net>"
      registry  = "<zone resource ID for privatelink.azurecr.io>"
    }
  }
  aks = { nodes_in_virtual_network = true }
}
```

- The network and its subnets are either all created by the module or all
  existing. The existing network must be in `location`, because private
  endpoints live in the region of their subnet.
- An existing zone ID always wins. `private_dns_zones.create` only decides
  what happens to a zone you did not pass: `true` creates it, `false` makes it
  an error. So created and existing zones can be mixed.
- A zone the module creates is linked to the virtual network. An existing zone
  is linked only when `link_existing_to_virtual_network = true`, because in a
  hub-and-spoke layout the hub normally owns the links and the resolver. The
  link is created in the zone's own resource group, and only for a zone in the
  subscription Terraform runs in; a zone of another subscription can be used
  for the endpoint records but must be linked from its own subscription.
- Closing a public endpoint whose existing zone the module does not link
  needs `private_dns_zones.resolution_confirmed = true`: your statement that
  the AKS nodes already resolve that zone, usually through the hub's links and
  a resolver the spoke's DNS settings point to. Check from a pod that each
  service name resolves to a private address before closing.
- A zone link answers only queries that reach Azure DNS, so a link on a spoke
  whose custom DNS servers resolve elsewhere does not make the nodes resolve
  the zone. When a closed service relies on a link the module makes to an
  existing network, and `resolution_confirmed` is not set, the module reads
  the network at plan time and refuses to close the service if the network
  has custom DNS servers or is in another subscription. Configure your custom
  DNS servers to forward each closed service's public DNS zone (for
  PostgreSQL, `postgres.database.azure.com`; also `blob.core.windows.net`,
  `vault.azure.net` and `azurecr.io`) to an Azure resolver that can see the
  linked private DNS zone (`168.63.129.16` or a DNS private resolver in a
  linked network). Forwarding only the `privatelink` zone is not enough:
  clients ask for the public name, and the private alias is reached only
  through Azure's answer. Check from a pod, then set
  `private_dns_zones.resolution_confirmed = true`.
- On an existing cluster (`aks_existing_pool = true`) the module does not
  trust the network's current DNS setting: running nodes keep the DNS servers
  they had when they started until they restart, so a network switched to
  Azure DNS can still have nodes asking the old servers. Closing a service
  that relies on a module link to an existing network then always needs
  `private_dns_zones.resolution_confirmed = true`. Restart or reimage the
  nodes if the network's DNS servers changed since they started, check from a
  pod, then set it.
- Created zones use the Azure public cloud names. For a sovereign cloud, pass
  the zones with that cloud's names through `existing_ids`.
- The identity that runs Terraform needs permission to join both subnets and
  `Private DNS Zone Contributor` on each existing zone, because each private
  endpoint registers its records through a DNS zone group. A setup where Azure
  Policy creates the zone groups is not supported: Terraform would see the
  policy's group as drift.
- With `create_aks_network_role_assignment = true` (the default) the module
  grants the cluster identity `Network Contributor` on the node subnet. With
  `false`, grant it yourself.
- The module creates no network security group, route table, or firewall.
  Attach your own to existing subnets. Outbound traffic from the nodes still
  leaves through the cluster load balancer and its static public IP
  (`outbound_type = "loadBalancer"`); routing egress through Azure Firewall is
  not modelled.

### PostgreSQL: a private endpoint, not a delegated subnet

Azure offers two private models for PostgreSQL Flexible Server. The module
uses a private endpoint and never sets `delegated_subnet_id`:

- Virtual network integration (a delegated subnet) is chosen when the server
  is created and cannot be changed afterwards. In the AzureRM provider,
  changing `delegated_subnet_id` replaces the server, which destroys the
  databases. A server created with integration also cannot have private
  endpoints.
- A private endpoint attaches to a server that uses the public-access
  networking model, which is what this module has always created. It can be
  added to and removed from a running server, and
  `public_network_access_enabled` is then an in-place update.

So an existing managed server moves to private access without replacement, and
no setting of `private_networking` can plan a replacement of the server. If
you need a server with virtual network integration, create it yourself and use
`postgres.mode = "external"` with `postgres.existing_host`.

Firewall rules only govern the public endpoint. Once
`postgres.public_network_access_enabled = false`, the module stops managing
`allow-aks-egress`, `allow-azure-services`, and the custom rules, and it
rejects `postgres.allow_azure_services` and `postgres.firewall_rules` in the
same configuration. The `postgres_host` output does not change: the same
server name resolves to the private address inside the linked network.

### What closing each public endpoint means

| Service | Consequence of `public_network_access_enabled = false` |
| --- | --- |
| PostgreSQL | Only clients that reach the private endpoint can connect. Firewall rules are removed. |
| Storage account | Every client of a signed Blob URL needs a private route to the endpoint and DNS that resolves the account to it. That is not only browsers uploading and downloading files: Modal and other remote sandbox backends download file resources and fetch workspace archives through signed URLs, and Connected Machines download files the same way. All of those break when storage is closed. Closing storage is safe only with a sandbox backend inside the network and no Connected Machines outside it. Terraform itself reads the account's data endpoints unless `storage_data_plane_available = false`. |
| Key Vault | Secrets can only be written and read from inside the network, including by operators and by an External Secrets Operator in the cluster. |
| Container registry | Images can only be pushed and pulled over the private endpoint. A build pipeline on public runners can no longer push. |

A registry private endpoint needs the Premium SKU, so the module changes the
registry from Standard to Premium when `registry.private_endpoint` is true (the
default once the mode is on). That is an in-place SKU change with a higher
price. Set `registry = { private_endpoint = false }` to keep Standard and a
public registry.

### Private AKS API server

`aks.private_cluster_enabled = true` gives the API server a private address
only. `kubectl`, Helm, and deployment automation then have to run from the
virtual network or a network connected to it.

- `aks.private_dns_zone = "System"` (the default) lets AKS create and link its
  own private zone for the API server name.
- `aks.private_dns_zone = "None"` creates no zone. It requires
  `aks.public_fqdn_enabled = true`, which publishes a public DNS name that
  resolves to the private address. Use it when central DNS cannot host the
  AKS zone.
- A custom zone ID is not supported, because the cluster uses a
  system-assigned identity.
- `System` is refused on an existing network with custom DNS servers. AKS
  then has to link its zone to that network, which needs `Network
  Contributor` on the whole network before the cluster is created, and this
  module grants the cluster identity only its node subnet, after creation. Use
  `None` with the public FQDN there. To check, the module reads the existing
  network's DNS servers when it plans a new private cluster with `System`, so
  that network must be in the subscription Terraform runs in.

### Existing deployments

Read this before turning the mode on for a deployment that already runs.

- **The cluster.** Azure cannot move a cluster to another virtual network or
  switch an existing cluster between a public and a private API server. In the
  provider, changing the node subnet, `private_cluster_enabled`, the AKS
  private DNS zone, the service range, or the cluster DNS address plans a
  replacement of the cluster. With `aks_existing_pool = true`, whether the
  mode is on or off, the module compares the node subnet, the private API
  server flag, and any `aks.service_cidr` and `aks.dns_service_ip` you set with
  the refreshed live cluster, and fails the plan on a mismatch instead of
  proposing that replacement. A service address the live lookup does not
  report counts as a mismatch; leave both unset to keep the live values. That
  check also catches turning the mode off for a cluster built in a virtual
  network. The live lookup does not report the AKS private DNS zone mode, so
  for an existing cluster the module does not send it and Terraform keeps the
  mode in state; a request for a different mode than the one in state fails the
  plan. Without `aks_existing_pool`, the replacement shows in the plan as
  `must be replaced`: do not apply it. The way to a private cluster is a new
  cluster and a migration.
- **Endpoints only.** `aks = { nodes_in_virtual_network = false }` changes
  nothing on the cluster. The module then creates or uses a network for the
  private endpoints, but connecting the cluster's own network to it (peering,
  or passing the cluster's network as the existing network) and making the
  private zones resolvable from the cluster are your job. This route has not
  been exercised from this repository.
- **Closing a public endpoint with the cluster outside the network.** The
  module cannot see whether the cluster reaches the endpoint network, so it
  refuses to close any public endpoint in this shape unless you say so. A
  network the module creates is never connected to the cluster, so closing is
  refused there outright. With an existing network
  (`virtual_network.create = false`) that the cluster already routes to and
  resolves the private zones from, set
  `aks = { nodes_in_virtual_network = false, cluster_reaches_existing_network = true }`.
  Check from a pod first: if the statement is wrong, closing PostgreSQL drops
  its firewall rules and the API and workers lose the database, and closing
  the registry stops image pulls.
- **Order.** First add the private endpoints and leave the public endpoints
  open. Check from a pod that each service name resolves to a private
  address. Only then set `public_network_access_enabled = false`, one service
  at a time.
- **In place.** The server, the storage account, the Key Vault, and the
  registry are never replaced by this mode. Adding endpoints, closing public
  endpoints, and the registry SKU change are in-place updates.

### Validation

Inconsistent input fails in variable validation, before any provider call.
Among others, the module rejects:

- private settings (existing IDs, a private API server, a closed public
  endpoint) while `enabled = false`;
- `enabled = true` without an explicit `aks.nodes_in_virtual_network`;
- a closed public endpoint while the nodes are outside the virtual network,
  unless the network is existing and `aks.cluster_reaches_existing_network`
  is `true`, and that flag in any other shape;
- a closed public endpoint with the nodes in the virtual network whose
  existing private zone the module does not link, unless
  `private_dns_zones.resolution_confirmed` is `true`;
- at plan time, a closed public endpoint whose zone the module links to an
  existing network with custom DNS servers (or one it cannot read, in another
  subscription), unless `private_dns_zones.resolution_confirmed` is `true`;
- a closed public endpoint whose zone the module links to an existing network
  on an existing cluster (`aks_existing_pool = true`), whatever the network's
  current DNS setting, unless `private_dns_zones.resolution_confirmed` is
  `true`;
- a network that is both created and existing, existing subnets inside a
  created network, a subnet that is not part of the given network, missing
  subnets, and one subnet shared by nodes and endpoints;
- IDs that are not virtual network, subnet, or private DNS zone resource IDs,
  and a zone passed to the wrong service;
- `private_dns_zones.create = false` without a zone for every enabled
  endpoint;
- a closed public endpoint without a private endpoint, or on a service the
  module does not create (`postgres.mode = "external"`, external object
  storage);
- a closed PostgreSQL endpoint together with firewall rules;
- a private API server without nodes in the virtual network, a custom API
  server zone, `private_dns_zone = "None"` without the public FQDN, and a
  service range without a DNS address inside it.

### Output

`private_networking` is null while the mode is off. Otherwise it reports the
virtual network and subnet IDs, the private DNS zone and private endpoint IDs
per service, whether each public endpoint is still open, the registry SKU, and
the private API server name.

## Old file versions

Versioning is on, so a file that Opengeni deletes or replaces leaves its old
version behind. By default those versions stay until someone removes them: they
make recovery possible, but they also keep deleted content and cost storage.
`object_storage.old_version_retention_days` (7 to 365 days) removes them after a
recovery window. It never touches current files, and needs managed storage with
`versioning_enabled = true`.

```hcl
object_storage = {
  mode                       = "managed"
  old_version_retention_days = 14
}
```

Choose a window at least as long as the oldest database copy you may restore,
because a restored database names files that existed then. The plan refuses a
window shorter than the managed database's own backup retention. It can't see
an external database, long-term backups or on-demand backups, or copies the
[backup runner](../../../docs/backups.md) keeps, so check those yourself. Allow
extra days for the recovery itself.

Azure measures a version's age from when it was written, not from when it was
deleted, so a rule set to the whole window could remove an old file a day after
its deletion. This module therefore sets two things:

- a management policy that moves old versions into soft delete once they are a
  day old, and
- blob soft delete equal to the window, in place of `delete_retention_days`.
  Container soft delete keeps `delete_retention_days`.

A deleted or replaced file stays recoverable for at least the window, usually a
day or two longer, because Azure runs the policy about once a day. Versions
that already exist when you turn this on get the full window too, so storage
use falls only after it. Soft-deleted data is billed like other data.

The window may not be shorter than `delete_retention_days`. A storage account
holds a single management policy: if yours already has one, import it as
`azurerm_storage_management_policy.old_versions[0]` and add its rules to this
module, or the apply fails.

A version keeps the soft-delete expiry it got when it was removed. To lengthen
the window, raise it first, and raise database retention only once the added
days have passed.

Clearing the setting removes the policy and returns soft delete to
`delete_retention_days`. Deleting a policy doesn't stop a run that has already
started, and what that run removes then gets only the shorter time. To keep the
full window, first disable the policy's `expire-old-versions` rule in the Azure
portal or CLI and wait 24 hours, which is how long Azure may take to stop a run.
Then clear the setting and apply. Don't apply in between: that enables the rule
again.

Clearing the setting also removes any rules you added to that policy, so
recreate those separately afterwards. Going back to an older module version acts
like clearing it, even if your inputs still set it, and removal starts again when
you upgrade. Disable the rule and wait in the same way before you go back.

Content that must be gone within a promised time, such as after an account
deletion, needs a window that fits the promise. See
[recovering a file](../../../docs/backups.md#old-file-versions) and
[removing old copies now](../../../docs/backups.md#remove-old-copies-now).

## Resource Records

Before applying this module, decide where the operator will keep exact resource
names, cleanup notes, and generated access material. Keep those records outside
the repository along with Terraform state, plans, kubeconfigs, and filled
tfvars.

## Safe Defaults

- Default region is `westeurope`. If Azure PostgreSQL is offer-restricted there for the active subscription, set `postgres.location` to an allowed region such as `northeurope` while keeping the rest of the stack in the primary region.
- Default AKS node count is 2.
- AKS node-pool upgrades default to Azure's standard `10%` max surge and can be overridden through the `aks` object.
- `aks.scale_down_utilization_threshold` (greater than 0 and at most 1; needs `aks.auto_scaling_enabled`) sets the cluster autoscaler's scale-down threshold. The setting is cluster-wide, so it applies to every autoscaled pool, Azure's default is 0.5: a node whose requested CPU and memory are both below half its allocatable becomes a scale-down candidate. Unset leaves the autoscaler profile unmanaged.
- `aks.node_os_maintenance_window` sets a weekly window for node OS image upgrades (`day_of_week`, `start_time` as `HH:MM`, `duration_hours` from 4 to 24, optional whole-number `interval_weeks`, `utc_offset` and `start_date`). Unset means no window is configured, and Terraform removes a window created outside it; to keep one, set it here to the live values.
- `aks.network_policy` is unset by default, which means **the cluster has no network policy engine and ignores every Kubernetes `NetworkPolicy`**. Set it to `calico` (or `azure` for Azure Network Policy Manager, which Azure retires for Linux nodes on 30 September 2028) to install one. Decide before creating the cluster when you can:
  - On a new cluster the engine is installed at creation.
  - On an existing cluster Terraform updates in place, and AKS installs the engine by reimaging every node pool at the same time (every pool together, the way a node image upgrade rolls each pool). Plan it as maintenance. Until the variable is set nothing changes on an existing cluster.
  - Do not switch an installed engine to the other one: the provider plans that as `must be replaced` for the whole cluster. Unsetting the variable later leaves the installed engine in place.
  - Azure CNI Powered by Cilium needs a different data plane, which this module does not manage.
- If `aks.microsoft_defender_log_analytics_workspace_id` is set, Terraform enables the AKS Microsoft Defender block. The workspace ID field is ignored after creation because Azure may normalize resource ID casing in plan output.
- Key Vault purge protection defaults to enabled for production-like usage. Disable it only for short-lived evaluation resources that must be deleted immediately.
- ACR pull role assignment defaults to enabled. Set `create_acr_pull_role_assignment = false` if the current Azure identity cannot create role assignments; in that case an operator with RBAC permissions must grant AKS `AcrPull` before private images can run.
- Deployment automation identities that call `az aks get-credentials --admin`
  must be supplied through `aks_admin_principal_ids` so Terraform grants the
  Azure Kubernetes Service Cluster Admin Role on the created AKS cluster. Do not
  patch this permission manually and then claim the environment is reproducible;
  if the private ops workflow cannot load AKS credentials from its configured
  Azure OIDC identity, the deployment is not ready.
- Deployment automation identities that create or update public app DNS records
  must be supplied through `dns_zone_contributor_assignments` so Terraform
  grants DNS Zone Contributor on the exact Azure DNS zone. Do not manually patch
  DNS RBAC after a failed deploy and then claim the environment is reproducible;
  if the private ops workflow cannot set the configured app A record, the
  deployment is not ready.
- Object storage defaults to managed Azure Blob for Azure reference deployments with private container access, nested public blob access disabled, blob versioning enabled, and seven-day blob/container delete retention. Old versions are kept until you set a [recovery window](#old-file-versions). The sensitive connection string is exposed only as a sensitive Terraform output and should be written to Key Vault or a Kubernetes Secret, not source control.
- Temporal can be `external` for Temporal Cloud/customer endpoints or `officialChart` for the stack-wrapper managed upstream Temporal chart. The chart still needs durable Postgres persistence prepared outside the Opengeni app chart.
- With `orchestrator = { backend = "postgres" }`, Temporal can also be `none`: Terraform emits no Temporal host, namespace or task-queue outputs and no Temporal Helm values, and `helm_set_values` carries `orchestrator.backend`. The defaults keep the Temporal orchestrator and today's plan and outputs. See the Postgres orchestrator section in `docs/deployment.md` for cutover and rollback.
- For temporary AKS/Flexible Server smoke tests, `postgres.allow_azure_services = true` can unblock Azure-internal access. Prefer [private networking](#private-networking) or tightly scoped `postgres.firewall_rules` for long-lived deployments.
- If a failed Azure PostgreSQL create reserves a server name without leaving an importable resource, set `postgres.name` to a new cleanup-friendly name and rerun the private-state plan. Terraform ignores later `zone` changes on the managed server (Azure assigns a zone at create time and HA failover can move it), so `postgres.zone` only affects server creation.

If Terraform cannot create role assignments, ask an operator with sufficient Azure RBAC permissions to run:

```bash
az role assignment create \
  --assignee "$(terraform output -raw aks_kubelet_object_id)" \
  --role AcrPull \
  --scope "$(az acr show --name "$(terraform output -raw acr_login_server | cut -d. -f1)" --query id -o tsv)"
```

Until that is done, use a temporary Kubernetes image pull secret only for private evaluation.

For deployment automation identity access, prefer setting
`aks_admin_principal_ids` and reapplying Terraform. A direct `az role
assignment create --role "Azure Kubernetes Service Cluster Admin Role"` command
is break-glass only and must be followed by codifying the principal ID in the
private tfvars/state before readiness can be claimed.

For workflow-managed DNS records, prefer setting
`dns_zone_contributor_assignments` and reapplying Terraform. A direct `az role
assignment create --role "DNS Zone Contributor"` command is break-glass only and
must be followed by codifying the DNS zone and principal ID in the private
tfvars/state before readiness can be claimed.

## Example

```bash
terraform init
terraform plan \
  -var 'deployment_phase=complete' \
  -var 'name_prefix=opengeni-dev' \
  -var 'resource_group_name=rg-opengeni-dev' \
  -var 'postgres={"mode":"external","existing_host":"existing.postgres.database.azure.com"}' \
  -var 'temporal={"mode":"officialChart","namespace":"default","task_queue":"opengeni-runs-ts"}' \
  -var 'object_storage={"mode":"managed","api":"azure-blob","bucket":"opengeni-files"}'
```

Do not commit `terraform.tfvars`, `.terraform/`, plans, state files, kubeconfigs, or generated credentials.
