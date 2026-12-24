# Running on AKS: where sandboxes run and how it scales

This page answers the two questions people ask before they put the Opengeni
chart on Azure Kubernetes Service (AKS): can everything run inside the
cluster, with no separate VMs, and how does it scale? The install itself is in
[self-hosting](self-hosting.md#production-on-kubernetes) and the
[deployment guide](deployment.md#azure-reference); what you provide and what
leaves your network is in
[self-host requirements](../docs-site/guides/self-host-requirements.mdx).

## Short answers

- **Opengeni itself runs entirely in AKS.** The API, web console, control and
  turn workers, the stream relay and compute-control are ordinary
  Deployments. PostgreSQL, Temporal, NATS and object storage can be managed
  Azure services or official charts in the same cluster.
- **Agent sandboxes do not.** There is no supported way today to run isolated
  agent sandboxes inside AKS itself. Each chat's commands run in a sandbox
  somewhere else: on compute host VMs beside the cluster, on Connected
  Machines, or at a hosted provider such as Modal. The chart's default,
  `modal`, is the hosted one.
- **Scaling** is plain Kubernetes: the API, web console, control and turn
  workers, relay and published Sites' server code each have a
  HorizontalPodAutoscaler (HPA), off by default except for the relay's. The
  other processes run a fixed number of replicas. For a pilot of roughly 20
  to 50 people, start from
  [`values.aks-pilot.example.yaml`](../deploy/helm/opengeni/values.aks-pilot.example.yaml).
  Throughput is limited by turn-worker slots, sandbox capacity and model
  quota, not by the API.

Moving from the single-VM install? On AKS the pods can sign in to Azure
OpenAI or Foundry models with the cluster's workload identity instead of a
key (`OPENGENI_AZURE_OPENAI_AUTH_MODE=workload_identity`; see
[model providers](model-providers.md#built-in-openai-or-azure--always-responses)).

## Where sandboxes run

`config.OPENGENI_SANDBOX_BACKEND` picks the default; a deployment can keep
more than one backend configured, and each chat keeps the backend it was
created on.

| Option | Where commands run | In your tenant | Isolation | You manage |
| --- | --- | --- | --- | --- |
| Compute hosts (`compute`) | Firecracker microVMs on Linux VMs beside AKS | Yes; archives go to your Blob storage | A fresh microVM per chat | VMs created and grown by Terraform and compute-control, not by hand |
| Connected Machines (`selfhosted`) | Machines your people or team connect | Yes, wherever those machines are | None per chat: the agent can do whatever the machine's user can | The machines themselves |
| Hosted provider (`modal`, chart default) | The provider's cloud | No: commands, files and workspace contents go to the provider | Per sandbox, by the provider | A provider account and its tokens |
| `none` | Nowhere | Yes | Not applicable | Nothing; agents chat but run no commands |

### Compute hosts beside AKS

This is the option for keeping sandboxes in your tenant with per-chat
isolation. Opengeni compute runs each chat's sandbox as a Firecracker
microVM on a compute host: a Linux VM of a size with nested virtualization
(for example `Standard_D4s_v6`, with the Standard security type, because
Trusted Launch turns nested virtualization off). compute-control runs in the
cluster as part of the chart (`computeControl.enabled`) and owns the hosts.

The repository's Azure Terraform creates and configures the hosts, so there
are VMs, but none you install by hand:

- **A fixed set of hosts:** `deploy/terraform/azure-vm` with
  `existing_control` adds only sandbox hosts to an AKS install
  ([steps](../deploy/terraform/azure-vm/README.md#control-plane-on-aks-sandbox-hosts-from-this-module)).
  This layout was run on AKS with public host addresses; private hosts are
  described there too. Raise `host_count` to add hosts. Before lowering it,
  [drain the hosts Terraform will remove](../deploy/terraform/azure-vm/README.md#changing-settings),
  then declare them gone after removal: lowering it deletes the last hosts
  and their disks.
- **A scale set that grows and shrinks:** the standalone
  `deploy/terraform/azure-compute` module creates an empty Uniform VM scale
  set, and compute-control resizes it from `computeControl.scaling`, down to
  zero outside working hours if you like
  ([elastic sandbox hosts](compute-host-scaling.md#existing-control-or-helm-deployment)).
  Do not attach any other autoscaler to that scale set.

Rough capacity: each awake sandbox of the default size (2 vCPU, 4 GiB) takes
4 GiB of its host's memory; a `Standard_D4s_v6` host holds 3 awake sandboxes
([measured](../deploy/terraform/azure-vm/README.md#measured)), an
8 vCPU / 32 GiB host about 6 awake and 30 sleeping
([deploy/README.md](../deploy/README.md#questions-to-ask)).

Trade-offs: they are still VMs, billed as VMs, and they need a way out to the
internet: a public IP per host in the public layout, or a subnet with a NAT
gateway or firewall. For the standalone scale set, provide that outbound
route yourself or enable `public_egress_ip` to give each host a public
address, only on a subnet whose network security group denies inbound
internet traffic.
Compute also needs the Connected Machines plane and the relay enabled, a
certificate authority for hosts, an archive container and pinned sandbox
images; the full list is
[what compute needs](../docs-site/guides/self-host-requirements.mdx#what-compute-needs).
Read [compute backend](compute-backend.md) for how sandboxes sleep, wake and
move between hosts.

### Connected Machines

With `selfhosted`, agents run on machines you connect: Linux, macOS or
Windows servers or desktops, in Azure or anywhere else. Each machine dials
out to your deployment, so it needs no open ports
([Connected Machines](connected-machines.md)).

Use it when KVM isn't available, or when agents must work on an existing
machine with its own tools, files and credentials. Trade-offs: there is no
fresh sandbox per chat and no isolation between chats on one machine;
repositories are not cloned for the agent, the machine uses its own Git
credentials; and capacity is the set of machines you connect. Give agents a
dedicated machine or VM, not a person's workstation, unless that is the
point. It needs `selfhosted.enabled` and the relay.

### A hosted provider such as Modal

The chart's default needs only Modal tokens in the runtime Secret, and
nothing to run. The cost is that data leaves your tenant: the commands an
agent runs, the files it works on and workspace contents are in the
provider's cloud, and the provider downloads attached files through signed
Blob URLs, so your storage account's public endpoint must stay open. People's
browsers also load terminal and desktop views from the provider's domain. See
[sandbox backend and the Modal box image](deployment.md#sandbox-backend-and-the-modal-box-image).

### Not options on AKS

- **Compute hosts as an AKS node pool or DaemonSet.** It was tried and is not
  supported on AKS (or GKE): node image upgrades, reimages and scale-downs
  wipe the node's temporary disk that holds sandbox state; `kubectl drain`
  leaves sandboxes running; a reimaged node needs a new host certificate by
  hand; the cluster autoscaler may remove a node that holds sandboxes; and,
  with Opengeni in the same cluster, its public address routes back into the
  pod network, which hosts block for their guests, so sandboxes can't reach
  Opengeni. Details:
  [sandbox hosts as an AKS node pool](../deploy/terraform/azure-vm/README.md#sandbox-hosts-as-an-aks-node-pool-not-supported)
  and [the three layers](../deploy/README.md#the-three-layers). EKS is the
  one cloud where a node group works, with conditions.
- **`docker` and `local`.** Both run commands on the worker host itself, in
  the host's Docker daemon or as plain processes inside the worker, with no
  boundary between an agent and Opengeni's own process and credentials. They
  are for local development; the chart gives its pods no Docker daemon.
- **`opensandbox`.** Removed; a deployment that still selects it refuses to
  start ([OpenSandbox (removed)](deployment.md#opensandbox-removed)).

## How it scales

Every Opengeni process is a stateless Deployment. Durable state is in
PostgreSQL, Temporal and object storage, so pods can be added and removed;
when a workload's `autoscaling.enabled` is true its HPA owns the replica
count ([replicas and autoscaling](../deploy/helm/opengeni/README.md#replicas-and-autoscaling)).

| Workload | What it does | Chart HPA by default | Signal |
| --- | --- | --- | --- |
| `api` | HTTP API, event streams, MCP | Off | CPU |
| `web` | The console | Off | CPU |
| `worker.control` | Session workflows: Send, Pause, Steer, wake-ups, short recovery work, meeting transcript alignment | Off | CPU, memory optional |
| `worker.turns` | Agent turns: model calls and tool calls | Off | CPU, memory optional; queue demand experimental (below) |
| `relay` | Terminal and desktop streams for Connected Machines and compute | On whenever the relay is enabled | CPU and memory |
| `appRuntime.serverCode` | Server code of published Sites | Off | Average CPU |

The default bounds and targets are in the chart's
[`values.yaml`](../deploy/helm/opengeni/values.yaml). compute-control, the
artifact materializer and outbox dispatcher, the Terraform documentation
server, compute runners and the in-chart OpenTelemetry collector have no HPA
and run a fixed number of replicas; compute-control scales the compute
hosts, not itself. PostgreSQL, Temporal and NATS scale with their own
services or charts. For new pods to get room, turn on the AKS cluster
autoscaler for the node pool (`aks.auto_scaling_enabled` with `min_count` and
`max_count` in `deploy/terraform/azure`; see its
[capacity notes](../deploy/terraform/azure/README.md#aks-capacity-and-staged-rollout)).

### A pilot of 20 to 50 people

Layer [`values.aks-pilot.example.yaml`](../deploy/helm/opengeni/values.aks-pilot.example.yaml)
after the file that describes your services and before your own values:

```bash
helm upgrade --install opengeni <chart> \
  -f values.azure-managed.example.yaml \
  -f values.aks-pilot.example.yaml \
  -f my-values.yaml
```

The Azure example already turns on the turn worker's and relay's
autoscalers. Over it, this file turns on the API, web console and control
worker autoscalers, lowers the turn worker's HPA maximum to 6 and raises its
memory request from the chart's 1 GiB, lowers the relay's maximum to 4, keeps
every other request and limit, the disruption budgets and spreading, enables
nothing experimental, and gives
(`deploy/helm/opengeni/test/aks-pilot-profile.test.ts` checks
these numbers and the totals below):

| Workload | Replicas (HPA) | Requests per pod | Limits per pod |
| --- | --- | --- | --- |
| API | 2 to 4 | 250m CPU, 1 GiB | 1 CPU, 2 GiB |
| Web console | 2 to 3 | 100m CPU, 256 MiB | 500m CPU, 512 MiB |
| Control worker | 2 to 3 | 250m CPU, 512 MiB | 4 CPU, 2 GiB |
| Turn worker | 2 to 6 | 500m CPU, 1.5 GiB | 2 CPU, 4 GiB |
| Relay (when enabled) | 2 to 4 | 100m CPU, 128 MiB | 1 CPU, 512 MiB |

Over the Azure example (relay and OpenTelemetry collector included) that is
about 2.5 CPU and 7 GiB of requests at the minimums and 5.6 CPU and 16 GiB
with every HPA at its maximum, for the Opengeni pods only. Leave room for
Temporal, NATS, the ingress controller and the AKS add-ons: three
4 vCPU / 16 GiB nodes, or a cluster-autoscaled pool that can reach three, is
a reasonable start. These are starting points, not measurements; watch the
pods and adjust.

The Azure example admits turns by resource use
(`OPENGENI_TURN_WORKER_CONCURRENCY_MODE: resource-based`): each turn pod
takes turns until it reaches its CPU or memory target, with
`OPENGENI_TURN_WORKER_MAX_CONCURRENT_TURNS` (32 there) as a ceiling. The
ceiling is not a number of turns a pod is guaranteed to run, so the pilot
promises no fixed count. Measure how many turns your pods admit in your
busiest hour before you raise `worker.turns.autoscaling.minReplicas`.

### What limits throughput

1. **Turn-worker slots.** In `fixed` mode, the application's default, a turn
   worker runs up to `OPENGENI_TURN_WORKER_MAX_CONCURRENT_TURNS` turns at
   once, so capacity is turn pods times that number. In `resource-based`
   mode, which the Azure example uses, a pod admits turns until it reaches
   its CPU and memory targets, with that setting as a ceiling. Turns beyond
   that wait in Temporal and start when a slot frees; none are lost. A turn
   spends most of its time waiting on the model, so CPU rises late and a
   CPU-based HPA lags real demand: set the minimum for your busy hours
   rather than relying on the HPA to catch a burst.
   Scale-down can interrupt long turns. Kubernetes may remove a busy pod;
   that pod stops taking turns, lets its running turns finish for about
   90 seconds, then cancels and checkpoints the rest, which resume on
   another worker after a short delay. The pilot file scales down slowly so
   this is rare; check that recovery works on your cluster before relying on
   scale-down
   ([shutdown limitations](worker-autoscaling.md#deletion-and-shutdown-limitations)).
2. **Sandbox capacity.** Unlike a turn waiting for a slot, a turn whose
   sandbox can't be placed does not wait in a queue. On compute, when no host
   can take it (every fixed host is full, or the scale set is at its
   maximum), compute-control answers `no_capacity`; the turn retries about
   once a minute, five times, then fails with `sandbox_capacity_unavailable`.
   A host can run out of CPU guarantees or disk before memory, so size all
   three ([host sizing](compute-host-scaling.md#sizing-and-enrollment-throughput)).
   On Connected Machines, capacity is the machines you connected; on a hosted
   provider, your account's limits there.
3. **Model quota.** Every turn makes model calls. Azure OpenAI deployments
   have tokens-per-minute and requests-per-minute limits; when many agents
   work at once these are usually the first limit reached. Raise the quota or
   spread work over more deployments or providers
   ([model providers](model-providers.md)).
4. **PostgreSQL connections.** Each API pod may open up to 32 connections
   (`OPENGENI_API_DATABASE_POOL_MAX`), and each worker up to 10
   (`OPENGENI_WORKER_DATABASE_POOL_MAX`). Check
   the server's `max_connections` against the HPA maximums
   ([managed PostgreSQL capacity](../deploy/terraform/azure/README.md#managed-postgresql-capacity)).

The API and web console are rarely the limit at this size.

### Queue-demand turn autoscaling (experimental)

`worker.turns.autoscaling.queueDemand` scales turn workers on the Temporal
queue itself (queued plus running work, and busy pods) as well as CPU and
memory, so it reacts to demand rather than to CPU. It is off by default and
is an experimental source contract, not a production-tested setting. It
needs:

- Prometheus Operator, with the chart's ServiceMonitor enabled
  (`observability.metrics.enabled` and `observability.serviceMonitor.enabled`),
  and kube-state-metrics.
- A `custom.metrics.k8s.io` adapter, such as prometheus-adapter, configured
  from
  [`prometheus-adapter.queue-demand.example.yaml`](../deploy/helm/opengeni/prometheus-adapter.queue-demand.example.yaml)
  and bound to your release's exact namespace, release, environment,
  Temporal namespace and task queue.
- Acceptance on your own cluster before relying on it: its scale-down is
  disabled unless you enable it.

The prerequisites, exact metrics and acceptance gates are in
[worker autoscaling](worker-autoscaling.md). The separate
`slotSaturationMetric` option also needs a custom metrics adapter. Leave both
off for a pilot.
