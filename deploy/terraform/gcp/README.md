# GCP Reference Substrate

This root creates a cleanup-friendly GCP substrate for the Helm chart:

- GKE cluster and managed node pool with Workload Identity enabled.
- Artifact Registry Docker repository.
- GCS bucket for `OPENGENI_OBJECT_STORAGE_BACKEND=gcs`, with uniform bucket-level access and public access prevention.
- Secret Manager runtime secret placeholder.
- Runtime service account for Workload Identity, GCS access, Secret Manager access scoped to the created runtime secret, signed URL generation, and Artifact Registry image pulls.
- Optional Cloud SQL PostgreSQL when `postgres.mode = "managed"`.
- Private Service Connect / service networking for managed Cloud SQL when `postgres.private_ip_enabled = true`.
- `temporal.mode = "officialChart"` output wiring for the stack-wrapper managed upstream Temporal chart, or `external` for Temporal Cloud/customer endpoints.
- `temporal.mode = "none"` with `orchestrator = { backend = "postgres" }` for an install without Temporal: no Temporal host or Temporal Helm values are emitted, and `helm_set_values` carries `orchestrator.backend`. The defaults keep the Temporal orchestrator and today's outputs. See the Postgres orchestrator section in `docs/deployment.md`.

Connected Machines (`OPENGENI_SANDBOX_BACKEND=selfhosted`) add one more deployed
component, the `opengeni-relay` stream relay. Its image is pushed to the same
Artifact Registry repository as the API/worker/web images (no extra registry
resource is required). The relay pairs each channel's producer and consumer in a
per-replica in-memory registry, so its public wss ingress must route both dials
for a channel to the same replica (consistent-hash / session affinity keyed on
the channel) whenever more than one relay replica runs. See `docs/deployment.md`
(Connected Machines) for the full relay/NATS/secret wiring.

Keep Opengeni workloads in the provider-neutral Helm chart. This root should only create cloud substrate and emit non-secret Helm values.

Managed Postgres defaults to `edition = "ENTERPRISE"` and `availability_type = "REGIONAL"` for production resilience. Short-lived evaluation stacks can set `postgres.availability_type = "ZONAL"` with `deletion_protection = false` to reduce cost.

Regional GKE clusters distribute node pools across zones by default. Short-lived evaluation stacks can set `gke.node_locations = ["<zone>"]` and smaller node counts to avoid creating one node group per zone; omit `node_locations` for production multi-zone resilience.

Private nodes on a network created by this root (`network.create_network = true`
and `gke.enable_private_nodes = true`) get a regional Cloud Router and Cloud NAT.
NAT covers the created subnet's primary and secondary ranges so nodes and pods
can reach public model providers and external Temporal endpoints. Cloud NAT adds
provider charges; public-node deployments do not create it. NAT ports are
allocated dynamically per node (64 up to 65536) because all pods on a node share
them, and allocation errors are logged.
If such a stack already has a hand-made Cloud NAT for this subnet, a second NAT
gateway for the same subnet ranges is rejected. Import it as
`google_compute_router.private_nodes[0]` and
`google_compute_router_nat.private_nodes[0]` only when both are named
`<name_prefix>-private-nodes`; a different name forces replacement and briefly
cuts egress. Otherwise delete the hand-made NAT in a maintenance window and
apply right after.

For `network.create_network = false`, the operator must supply internet egress
for private nodes and pods, through existing Cloud NAT or another routing path.
This root does not change routing on an existing network. See
[Google's GKE NAT guidance](https://docs.cloud.google.com/nat/docs/nat-product-interactions).

### Upgrading runtime secret access

Earlier versions granted the runtime service account
`roles/secretmanager.secretAccessor` on the whole project. It is now granted on
the runtime secret only (`runtime_secret_id` output, `<name_prefix>-runtime`).
The plan destroys `google_project_iam_member.runtime_secret_accessor` and creates
`google_secret_manager_secret_iam_member.runtime_secret_accessor`. Before
applying, confirm that the External Secrets `remoteRef`/`extract` key in your Helm
values equals `runtime_secret_id`. If the same identity also syncs other secrets,
such as separate database, Temporal, NATS or object-storage credentials, list
their IDs in `runtime_readable_secret_ids`; each gets its own secret-level
binding. IAM changes can take a few minutes to propagate, so an External Secrets
refresh during the apply may fail once; synced Kubernetes Secrets and running
pods are unaffected.

### Old file versions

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
an external database, on-demand or final backups, or copies the
[backup runner](../../../docs/backups.md) keeps, so check those yourself. Allow
extra days for the recovery itself.

Cloud Storage counts from when a version was deleted or replaced. A removed
version then stays in the bucket's soft delete, seven days unless you changed
it, so with a window of 14 days a file is really gone after about 21. On the
first run the rule also removes every version already older than the window.
Clearing the setting stops further removal, which can take up to a day; versions
already removed can only be restored while soft delete keeps them. Going back to
an older module version acts like clearing it, even if your inputs still set it,
and removal starts again when you upgrade.

Content that must be gone within a promised time, such as after an account
deletion, needs a window that fits the promise. See
[recovering a file](../../../docs/backups.md#old-file-versions) and
[removing old copies now](../../../docs/backups.md#remove-old-copies-now).

## Validate

```bash
terraform -chdir=deploy/terraform/gcp init -backend=false
terraform -chdir=deploy/terraform/gcp fmt -check
terraform -chdir=deploy/terraform/gcp validate
```

## Apply

Before creating resources, decide where the operator will keep exact resource
names, cleanup notes, and generated access material. Keep those records outside
the repository along with Terraform state, plans, kubeconfigs, and filled
tfvars.

```bash
terraform -chdir=deploy/terraform/gcp plan -var-file=terraform.tfvars
terraform -chdir=deploy/terraform/gcp apply -var-file=terraform.tfvars
```

Do not commit state, kubeconfigs, generated database passwords, service-account keys, GCP credentials, or filled secret values.
The official Temporal chart still needs durable Postgres databases prepared outside the Opengeni app chart before Helm install.

## Sandboxes: compute hosts beside the cluster

Opengeni's own sandboxes (Firecracker microVMs, `OPENGENI_SANDBOX_BACKEND=compute`)
run on Compute Engine hosts next to the cluster, from
[../gcp-compute](../gcp-compute): a managed instance group that
compute-control grows and shrinks. Each host proves its instance name with an
identity token and gets its certificate itself. Tested on GKE 1.36 with
`n2-standard-4` hosts.

1. Apply `gcp-compute` in the cluster's network (`network` = this root's
   network and subnet). Set `control_url = "https://<address>:8443"`, an
   internal address you reserve in the subnet
   (`gcloud compute addresses create <name> --subnet <subnet> --purpose GCE_ENDPOINT`).
   Set `control_source_ranges` to the cluster's pod range (compute-control
   dials hosts from its pods) and
   `control_workload_identity = { namespace = "<ns>", service_account = "<release>-compute-control" }`.
   Hosts need internet egress: either `assign_external_ip = true` or Cloud
   NAT on the subnet.
2. Put the hosts' authority, which `gcp-compute` made, in a Secret:

   ```sh
   kubectl -n <ns> create secret generic compute-hosts-tls \
     --from-file=ca.crt=<(terraform output -raw host_authority_pem) \
     --from-file=ca.key=<(terraform output -raw host_authority_key_pem)
   ```

3. The other Secrets. With the self-host profile (values.self-host.yaml,
   `generatedSecrets`), the chart creates them: the database password, the
   API keys (with the `opengeni` key in the runtime Secret), the agent-link
   key and the API certificate. With the managed profile
   (values.gcp-managed.example.yaml: External Secrets and Cloud SQL), make
   them yourself as [compute/docs/operations.md](../../../compute/docs/operations.md),
   The control service, steps 1, 2, 5 and 6 show, and put the `opengeni` key
   in your runtime secret store as `OPENGENI_COMPUTE_API_KEY`.
4. Install the chart with these values beside your own:

   ```yaml
   config:
     OPENGENI_SANDBOX_BACKEND: compute
     OPENGENI_COMPUTE_IMAGE: opengeni
     OPENGENI_COMPUTE_DESKTOP_IMAGE: opengeni-desktop
   # The compute backend needs the relay (terminal, desktop and files), on
   # its own ingress host.
   relay:
     enabled: true
   selfhosted:
     enabled: true
     relayUrl: wss://relay.example.com
   computeControl:
     enabled: true
     image: {tag: "<compute release tag>"}
     database: {existingSecret: compute-db}   # Cloud SQL: also host: <address>, provision: false
     keys: {existingSecret: compute-keys}
     link: {existingSecret: compute-link}
     apiTls: {secretName: compute-api-tls}
     hostsTls: {secretName: compute-hosts-tls}
     hostUrl: https://<address>:8443                 # control_url
     hostIdentity: {gcpProject: <project>, gcpAccount: <identity_tokens.account>}
     teamLinks: {opengeni: wss://opengeni.example.com/v1/compute/agent-link}
     archive: <archive output>
     gcpGroup: <host_group output>
     scaling:
       hostMemoryMib: <host_memory_mib output>
       memoryProfile: <host_memory_profile output>
       hostCpuMillis: <guaranteed millicores after host headroom>
       hostDiskMib: <usable state disk after headroom in MiB>
       min: 1
       max: 4
     imageSources:
       opengeni: ghcr.io/cloudgeni-ai/opengeni-sandbox@sha256:<digest>
       opengeni-desktop: ghcr.io/cloudgeni-ai/opengeni-desktop@sha256:<digest>
     serviceAccount:
       annotations: {iam.gke.io/gcp-service-account: <control_service_account output>}
     hostsService:
       type: LoadBalancer
       annotations:
         networking.gke.io/load-balancer-type: Internal
         networking.gke.io/load-balancer-ip-addresses: <address name>
   ```

Hosts register within about two minutes of boot. A host builds the sandbox
image when a chat first asks for it, which takes a few minutes; if a chat
right after install fails with "no such image: opengeni", ask again about
4 minutes later. Then:

- **Isolation.** A sandbox reaches the internet and Opengeni's public
  ingress, and nothing else: not the metadata server, the nodes or hosts
  (private or public addresses), pods, Services, the cluster's private
  control-plane address, or other private ranges.
- **Host loss.** compute-control replaces a host that stops; a reset host
  is back within a minute with its sandboxes. A host deleted for good
  stays `lost` with its sandboxes until you declare it gone (`POST
  /v1/hosts/<name>/gone` on compute-control's API, operator key), which
  brings them back from their last checkpoint on another host.
- **To retire a host**, drain it first (`POST /v1/hosts/<name>/drain`
  with `{"awake": true}`): its sandboxes move to other hosts with their
  memory, and the group grows to make room.
- **Node upgrades and surge replacements** of the cluster's own node pools
  don't touch the hosts or their sandboxes. With one replica each of the
  API, workers and ingress controller (the evaluation sizing), the app was
  unreachable for up to about 70 s each time the node running them was
  drained; run two of each with a PodDisruptionBudget (the production
  sizing) to keep serving.

Hosts inside the cluster, as a nested-virtualization node pool, are not
supported. Sandboxes there can't reach the ingress's load balancer address:
the node sends it to pod addresses, which sandboxes may not reach, so the
relay and file transfers fail. Kubelet also doesn't see the sandboxes, so
autoscaling and node upgrades remove a node without moving them (each stays
`lost` until declared gone). Use separate hosts.
