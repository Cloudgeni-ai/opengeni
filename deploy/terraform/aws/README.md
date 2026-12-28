# AWS Reference Substrate

This root creates a cleanup-friendly AWS substrate for the Helm chart:

- EKS cluster and managed node group.
- ECR repositories scoped under `name_prefix` for API, worker, and web images.
- S3 bucket for `OPENGENI_OBJECT_STORAGE_BACKEND=aws-s3`.

Connected Machines (`OPENGENI_SANDBOX_BACKEND=selfhosted`) add one more deployed
component, the `opengeni-relay` stream relay. It is a separate image, so an
operator enabling Connected Machines must also provision a container repository
for it (this root creates the API/worker/web repositories only). The relay pairs
each channel's producer and consumer in a per-replica in-memory registry, so its
public wss ingress must route both dials for a channel to the same replica
(consistent-hash / session affinity keyed on the channel) whenever more than one
relay replica runs. See `docs/deployment.md` (Connected Machines) for the full
relay/NATS/secret wiring.
- AWS Secrets Manager runtime secret placeholder.
- Optional RDS PostgreSQL when `postgres.mode = "managed"`. Managed-VPC mode (`network.create_vpc = true`) allows PostgreSQL ingress from the VPC CIDR. Existing-VPC mode (`network.create_vpc = false`) allows it from the EKS cluster security group, which EKS attaches to the managed node group and so to the Opengeni pods; it never opens the shared network's address space. Add other clients with `postgres.allowed_client_cidrs` and/or `postgres.allowed_security_group_ids` (`0.0.0.0/0` is rejected).
- `temporal.mode = "officialChart"` output wiring for the stack-wrapper managed upstream Temporal chart, or `external` for Temporal Cloud/customer endpoints.
- `temporal.mode = "none"` with `orchestrator = { backend = "postgres" }` for an install without Temporal: no Temporal host or Temporal Helm values are emitted, and `helm_set_values` carries `orchestrator.backend`. The defaults keep the Temporal orchestrator and today's outputs. See the Postgres orchestrator section in `docs/deployment.md`.

Keep Opengeni workloads in the provider-neutral Helm chart. This root should only create cloud substrate and emit non-secret Helm values.

## Validate

```bash
terraform -chdir=deploy/terraform/aws init -backend=false
terraform -chdir=deploy/terraform/aws fmt -check
terraform -chdir=deploy/terraform/aws validate
```

## Apply

Before creating resources, decide where the operator will keep exact resource
names, cleanup notes, and generated access material. Keep those records outside
the repository along with Terraform state, plans, kubeconfigs, and filled
tfvars.

```bash
terraform -chdir=deploy/terraform/aws plan -var-file=terraform.tfvars
terraform -chdir=deploy/terraform/aws apply -var-file=terraform.tfvars
```

For short-lived evaluation stacks, set `postgres.deletion_protection = false`
and `postgres.skip_final_snapshot = true` before apply. For production-like
stacks, keep final snapshots and deletion protection enabled.

Do not commit state, kubeconfigs, generated database passwords, AWS credentials, or filled secret values.
The official Temporal chart still needs durable Postgres databases prepared outside the Opengeni app chart before Helm install.

### Upgrading PostgreSQL ingress

Managed VPC deployments retain the existing `postgres_from_vpc[0]` resource address and VPC CIDR rule, so the plan shows no ingress change.

Existing VPC deployments previously admitted `10.0.0.0/8`. The plan destroys that `postgres_from_vpc[0]` rule and creates `postgres_from_eks_cluster[0]` for the EKS cluster security group. Pods on this root's managed node group keep access. Before you apply, add an entry in `postgres.allowed_security_group_ids` or `postgres.allowed_client_cidrs` for every other client that reached RDS through the old range:

- Clients outside the cluster, such as a bastion, a migration runner or a Temporal server elsewhere.
- Pods that don't carry the cluster security group: nodes added by Karpenter or self-managed node groups with their own security groups, Security Groups for Pods, or VPC CNI custom networking with per-subnet security groups. Add those node or pod security groups.

The two rules are independent, so the old one may be removed a moment before the new one exists. Established connections are kept, but a new connection opened in that moment can be refused; apply outside peak traffic.

### Upgrading from the old version defaults

`eks.kubernetes_version` now defaults to 1.36 (was 1.31) and
`postgres.engine_version` to `"16"` (was `"16.3"`). A stack that relied on
the old defaults would plan a version change: EKS upgrades one minor version
per apply, and RDS may schedule a minor upgrade. Before applying, set both
to what the stack runs now (`aws eks describe-cluster`, and the RDS
instance's `engine_version_actual`), then raise the Kubernetes version one
minor version per apply when you choose to.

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
an external database, manual or final snapshots, or copies the
[backup runner](../../../docs/backups.md) keeps, so check those yourself. Allow
extra days for the recovery itself.

S3 counts from when a version was deleted or replaced, and its removal is
permanent. On the first run it also removes every version already older than
the window. Clearing the setting stops further removal after a short delay; it
doesn't bring versions back. Going back to an older module version acts like
clearing it, even if your inputs still set it, and removal starts again when you
upgrade.

`object_storage.noncurrent_expiration_days` was accepted before but never
created a rule. It still has no effect. An existing stack that sets it gets a
warning at the next plan and no change; use the setting above to opt in. If the
bucket already has lifecycle rules made outside Terraform, add them to this
module first: applying a lifecycle configuration replaces all of a bucket's
rules.

Content that must be gone within a promised time, such as after an account
deletion, needs a window that fits the promise. See
[recovering a file](../../../docs/backups.md#old-file-versions) and
[removing old copies now](../../../docs/backups.md#remove-old-copies-now).

## Opengeni with sandbox hosts on EKS

Tested end to end in eu-north-1 on EKS 1.36: the chart's small profile
with in-cluster Postgres, S3 files and Claude on Bedrock through IRSA,
compute-control in the chart, and one sandbox host from
[`../aws-vm`](../aws-vm/README.md) with `existing_control`. A turn ran in a
Firecracker microVM, and from inside it IMDS (IPv4 and IPv6), the VPCs'
DNS, the host, the nodes, pods, Services and the cluster's private API
endpoint were all closed, while the internet and Opengeni's public URL
worked.

- **Identities.** `kubernetes_workload_identity.service_account` is the
  chart's service account for the API and workers, and
  `compute_control.service_account` is compute-control's own. With a
  release named `opengeni` the defaults fit; otherwise they are
  `<release>-opengeni` and `<release>-opengeni-compute-control`. Set
  `bedrock = {}` for Claude on Bedrock and turn the provider on in the
  chart (`config.OPENGENI_BEDROCK_REGION`, and `OPENGENI_OPENAI_MODEL`
  and `OPENGENI_OPENAI_ALLOWED_MODELS` as `bedrock/<model id>`;
  [docs/amazon-bedrock.md](../../../docs/amazon-bedrock.md)).
  For agents working in AWS accounts, list the roles in `agent_role_arns`
  (the runtime role may `sts:AssumeRole` exactly those) and set
  `config.OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true`; each role trusts
  `runtime_role_arn` with the workspace's external ID
  ([docs/credentials.md](../../../docs/credentials.md#aws-iam-roles)).
  In the chart, put `runtime_role_arn` on
  `serviceAccount.annotations."eks.amazonaws.com/role-arn"` and
  `compute_control_role_arn` on the same annotation under
  `computeControl.serviceAccount`. Pods read the annotation when they
  start, so restart compute-control if you add it later.
- **Order.** The chart needs `computeControl.archive` and the archive
  policy, which aws-vm creates, and aws-vm needs compute-control's hosts
  URL, which the chart's load balancer gives:
  1. Apply this root.
  2. Apply aws-vm with `existing_control`: your own name for the hosts
     endpoint, or a placeholder URL.
  3. Apply this root again with `compute_control.policies.archive` set to
     aws-vm's `control_archive_policy` output.
  4. Install the chart with both role annotations, `computeControl.archive`
     and `computeControl.hostsService` as a Network Load Balancer
     (`service.beta.kubernetes.io/aws-load-balancer-type: nlb`,
     `loadBalancerSourceRanges` = aws-vm's `host_public_ips`).
  5. Set `existing_control.url` to the load balancer's name (or point your
     name at it) and apply aws-vm again; hosts pick it up in place.
- **`dial_cidrs`.** compute-control dials the hosts from the nodes'
  outbound addresses. With this root's VPC, those are the nodes' public
  IPs, which change whenever a node is replaced. For anything kept, run the
  nodes in private subnets behind a NAT gateway (`network.create_vpc =
  false`) and use the NAT's Elastic IPs.
- **Ingress.** ingress-nginx's Service with `externalTrafficPolicy: Local`
  behind an NLB without cross-zone balancing drops traffic to the zone
  with no controller pod. Run the controller as a DaemonSet (or one
  replica per zone), and raise `proxy-read-timeout` and
  `proxy-send-timeout` to 3600 for the relay's and NATS's websockets.
- **Postgres.** In-cluster Postgres keeps its data on a zonal EBS volume.
  Draining its node, with no other node in that zone, stopped the app
  (HTTP 503) until the node came back; it recovered 33 s after uncordon,
  and sandboxes kept their files. Use `postgres.mode = "managed"` for
  anything kept, or at least two nodes per zone.
- **Sandboxes reach** compute-control's hosts endpoint, since they leave
  through their host's address. It accepts only hosts' certificates.
- `eks.public_access_cidrs` narrows who reaches the public Kubernetes API
  (default: everyone, still behind IAM).
- **Storage class.** EKS has no default StorageClass, so in-cluster
  Postgres's volume stays `Pending`: mark `gp2` default
  (`storageclass.kubernetes.io/is-default-class: "true"`) or set the
  chart's Postgres storage class.
- **Install without `--wait`.** Migrations run as a Helm hook, and
  `helm upgrade --wait` waits for pods that need them, so it never ends.

### Sandbox hosts as an EKS node group

Tested in eu-north-1 on EKS 1.35 and 1.36 with an `r8i-flex.large`
managed node group. Sandboxes there reached Opengeni's public URL and the
relay through the ingress's load balancer, since the Service has a name,
not an address, and kube-proxy doesn't short-circuit it. IMDS, the VPC's
DNS, kubelet, the host agent, other nodes, pods, Services and the
Kubernetes API were all closed. Conditions:

- **Nodes.** A launch template with `CpuOptions.NestedVirtualization =
  enabled` (C8i, M8i, R8i), a data disk for `/var/lib/compute`, a label
  and a `NoSchedule` taint for the pool, and the host installed on each
  node by a privileged DaemonSet (`bootstrap/`'s `install.sh` through
  `nsenter`). Huge pages need a kubelet restart after they are set.
- **Sharing nodes with pods.** The scheduler doesn't see sandboxes. With
  the nested memory profile the huge pages are a fixed carve-out: kubelet
  takes them out of the node's allocatable memory whether or not sandboxes
  run. With `--memory-profile bare-metal` nothing is reserved, so pods are
  scheduled into memory sandboxes use. On a `c8i.xlarge` with two loaded
  1.5 GiB sandboxes, the node still showed 156 MiB requested, and a pod
  requesting 3 GiB was placed there at once. A pod that grew to 4.5 GiB
  was killed by the kernel's OOM killer and the sandboxes kept running
  (Firecracker runs at `oom_score_adj` -206; small-request pods near
  1000, but Guaranteed pods at -997 outlast sandboxes). The host refuses
  sandboxes beyond its own budget (`--memory-total-mib`) as host full. To
  share nodes, give the DaemonSet memory and CPU requests equal to that
  budget, a fixed reservation the scheduler sees. On 1.36 a pod's requests
  can be resized in place, and the scheduler then turned the 3 GiB pod
  away, but the agent doesn't resize its pod to its bookings yet. The
  bare-metal profile also needs a compute release with the AL2023
  `mkswap` fix.
- **First certificates.** Off GCP, each new node's first host certificate
  is issued by hand from its CSR (`compute-control
  issue-host-certificate`), including every node an upgrade or scale-out
  adds. Each node's public address also goes into the hosts load
  balancer's `loadBalancerSourceRanges`.
- **Drain on shutdown.** `kubectl drain`, cordon and node group upgrades
  don't move sandboxes: they ignore DaemonSet pods. A node removed
  without a drain left its host lost, a wake waited until `POST
  /v1/hosts/<name>/gone`, and the sandbox came back from an archive taken
  six minutes before the node went, without its programs. Give the
  DaemonSet a `preStop` hook
  that drains the host through compute-control while the node shuts down,
  and `terminationGracePeriodSeconds` under 120 (EKS's kubelet waits
  2m30s for pods at shutdown, the last 30 s for critical ones):

  ```sh
  # Only at machine shutdown, so a DaemonSet rollout never drains the host.
  nsenter -t 1 -m -- busctl get-property org.freedesktop.login1 /org/freedesktop/login1 \
    org.freedesktop.login1.Manager PreparingForShutdown | grep -q true || exit 0
  # 7 tries of at most 15 s fit the grace period.
  for i in $(seq 1 7); do
    r=$(curl -sS --cacert /etc/compute-api/ca.crt -m 10 -X POST -H "X-API-Key: $OPERATOR_KEY" \
      -H 'content-type: application/json' -d '{"awake":true}' \
      "https://<release>-opengeni-compute-control.<namespace>.svc:8080/v1/hosts/$NODE_NAME/drain")
    case $r in *'"left":0'*) exit 0;; esac
    sleep 5
  done
  ```

  With it, a managed node group upgrade from 1.35 to 1.36 moved a sandbox
  that was running a program to another host, its program still running
  after a pause of about two minutes. The hook needs the operator key on
  the nodes (a Secret in the DaemonSet's namespace), the `ca.crt` of the
  Secret named in `computeControl.apiTls.secretName` mounted at
  `/etc/compute-api`, and `dnsPolicy: ClusterFirstWithHostNet`. The
  Service is `opengeni-compute-control` for a release named `opengeni`.
  With `networkPolicy.enabled`, also let the nodes' subnet reach
  compute-control on 8080 (an extra NetworkPolicy): the hook calls from
  the node's address, and without it every try fails and the node shuts
  down undrained. With `computeControl.apiTls.host` set, call that name.
- **No autoscaler scale-in.** Cluster Autoscaler and Karpenter see the
  pool's nodes as empty. Keep the pool at a fixed size, or turn off their
  scale-down for it.
