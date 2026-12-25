# Setting up a self-hosted Opengeni

This is the runbook for whoever sets Opengeni up for a customer, a person
or a coding agent (agents: read [AGENTS.md](AGENTS.md) too). Ask the
questions, pick the layout from the answers, then follow that layout's
steps. The Helm chart and its settings are described in
`docs/self-hosting.md` and `docs/deployment.md`; this page decides which
infrastructure carries them.

## The three layers

| Layer | `vm` platform | `kubernetes` platform |
| --- | --- | --- |
| Cloud base: network, bucket, secrets, identities | in `terraform/<cloud>-vm` | in `terraform/<cloud>` |
| Control plane: the Helm chart, compute-control | k3s on one VM (`terraform/<cloud>-vm`) | EKS, GKE or AKS (`terraform/<cloud>`), or the customer's cluster |
| Sandboxes: Firecracker microVMs on compute hosts | on the same VM, or separate host VMs (`terraform/<cloud>-vm`) | host VMs next to the cluster (`terraform/<cloud>-vm` with `existing_control`; on GCP `terraform/gcp-compute`) |

Every machine, on every cloud, runs the same scripts from
[bootstrap/](bootstrap): `opengeni-vm.sh` (the Opengeni VM) and
`sandbox-host.sh` (a compute host), applied by `sync.sh`, with a small
cloud adapter (`bootstrap/cloud/<cloud>.sh`). The Terraform roots only add
each cloud's resources around them.

| Cloud | `vm` | `kubernetes` substrate | Hosts for a cluster |
| --- | --- | --- | --- |
| AWS | `terraform/aws-vm` | `terraform/aws` (EKS) | `terraform/aws-vm` with `existing_control` |
| GCP | `terraform/gcp-vm` | `terraform/gcp` (GKE) | `terraform/gcp-compute` (a group compute-control grows; steps in `terraform/gcp/README.md`) |
| Azure | `terraform/azure-vm` | `terraform/azure` (AKS) | `terraform/azure-vm` with `existing_control` |

Compute hosts inside the cluster, as a nested-virtualization node pool,
work on EKS with conditions and are not supported on GKE or AKS. There,
sandboxes can't reach the ingress's load balancer address: the node
forwards it to pod addresses, which sandboxes may not reach, so the relay
and file transfers fail. EKS's load balancers give the Service a name, not
an address, so sandboxes reach it through the load balancer. On every
cloud, kubelet doesn't see the sandboxes: a removed node's sandboxes wait
until someone declares the host gone (`POST /v1/hosts/<name>/gone`), then
come back from their last archive, without their programs. Nor does the
scheduler: pods sharing the nodes need the host DaemonSet's requests set to its
sandbox budget. On EKS a hook that drains the host as the node
shuts down moves them, programs and all, and the pool must not be scaled
in by an autoscaler (conditions in
[`terraform/aws/README.md`](terraform/aws/README.md#sandbox-hosts-as-an-eks-node-group)).
Otherwise run hosts as separate machines.

## Questions to ask

1. **Which cloud?** AWS, GCP or Azure. Anything else (another cloud, on
   premises): the chart on their Kubernetes or a k3s machine, with compute
   hosts installed by hand from `bootstrap/` (see its README) on Linux
   machines with KVM.
2. **Do they run Kubernetes?**
   - No, or a small team: the `vm` platform.
   - They operate EKS, GKE or AKS and want the control plane highly
     available: the `kubernetes` platform. Use their cluster if they have
     one (the chart only), otherwise `terraform/<cloud>`.
3. **How many people and agents at once?** Small (a team, a few agents
   awake at a time): one machine (`opengeni_vm_runs_sandboxes = true`,
   `host_count = 0`, an 8 vCPU / 32 GiB nested-virt type, which holds about
   3 awake sandboxes beside Opengeni). Larger: the
   Opengeni VM plus separate hosts; each 8 vCPU / 32 GiB host holds about
   6 awake and 30 sleeping sandboxes. Add hosts with `host_count`.
4. **Existing Postgres or object storage?** The `vm` platform keeps
   Postgres, Temporal and file storage on the Opengeni VM's disk: snapshot
   it. For managed Postgres or storage, use the `kubernetes` platform's
   `postgres.mode = "managed"` and the cloud's object storage. Sandbox
   archives always go to the cloud's own bucket.
5. **Who signs in first?** Their email address (`admin_email` on the `vm`
   roots): they create the first account with the setup code the install
   generates. Colleagues need email or Microsoft sign-in: see
   `docs/self-hosting.md#email` and
   `docs/self-hosting.md#sign-in-with-microsoft--entra-id`.
6. **Which model provider?** See `docs/self-hosting.md#models`. On AWS
   the `vm` root can grant the machine's role Bedrock (`bedrock`); on
   Azure it can point Opengeni at an Azure OpenAI deployment through the
   VM's managed identity, with no key (`azure_openai`).
7. **Must agents reach private systems** (a database, internal APIs)? Give
   the hosts exact destinations with the host agent's `--reach` (every
   sandbox on that host may then reach them; `host_args` on the `vm`
   roots). Per-workspace choice is not
   available yet. Agents acting in the customer's cloud accounts or secret
   stores: `docs/credentials.md` (Cloud identities) and
   `docs/external-vaults.md` (Cloud secret stores); on AWS the `vm` root
   grants the roles in `agent_role_arns`. Federated identities need the
   identity documents public (`public_identity_documents` on the `vm`
   roots; on a cluster, the ingress must serve these four paths, and only
   these, to everyone:
   `/v1/organizations/*/identity/.well-known/openid-configuration`,
   `/v1/organizations/*/identity/.well-known/oauth-authorization-server`,
   `/v1/organizations/*/identity/jwks.json` and
   `/.well-known/oauth-authorization-server/v1/organizations/*/identity`).
   A private cluster install that can't serve those paths publishes the
   documents to a public bucket or container instead (S3 readable by
   everyone, an Azure blob-level public container, or GCS `allUsers` object
   viewer): set `OPENGENI_IDENTITY_ISSUER_URL` on the API and worker (Helm
   `config`), plus `OPENGENI_IDENTITY_ISSUER_BUCKET` when Opengeni's object
   storage is that cloud's storage, or copy the two documents there by hand;
   see `docs/credentials.md#private-installs-a-static-issuer`.
8. **Which address?** Their own DNS name (`domain`, records pointing at the
   Opengeni VM) or `<ip>.sslip.io`; and who may reach it (`allowed_cidrs`).

## Cloud setup

**`vm`, one or more machines** (`terraform/<cloud>-vm`):

1. Get the compute host bundle and its SHA-256 from the compute release
   workflow, and the Opengeni commit and image tags that match
   (`terraform.tfvars.example`).
2. Fill `terraform.tfvars` from the answers; keep keys out of the file
   (`TF_VAR_model='{...}'`). Use a remote state backend for anything kept.
3. `terraform init && terraform apply`. About 10 minutes later
   `terraform output url` answers; the first account's setup code comes
   from `terraform output setup_code_command`.
4. Verify (below).

**`kubernetes`, a new cluster** (`terraform/<cloud>`): apply the root, install
the chart as `docs/self-hosting.md#install-on-an-existing-kubernetes-cluster`
says with `computeControl.enabled`, then add sandbox hosts
([Compute hosts](#compute-hosts)).

**`kubernetes`, the customer's cluster:** the chart only, the same way; then
sandbox hosts ([Compute hosts](#compute-hosts)).

## Compute hosts

Sandboxes run as Firecracker microVMs on compute hosts: Linux machines
with KVM, so a nested-virtualization type (on AWS C8i, M8i or R8i, on GCP
N2 or similar with nested virtualization on, on Azure Dv5, Ev5 or Dsv6,
without Trusted Launch) or bare metal. Each host keeps its sandboxes on
its own data disk (never a temporary disk) and archives them to the
cloud's bucket. On Azure, the host's built-in blocks miss the public
platform address 168.63.129.16 (WireServer): azure-vm has every host
block it (`BLOCK`), and any other compute host on Azure needs `--block
168.63.129.16/32` in its `COMPUTE_HOST_ARGS`.

- **On the Opengeni VM** (`opengeni_vm_runs_sandboxes = true`): the host
  shares the machine. Its huge pages
  (`opengeni_vm_huge_pages_percent`) are the sandboxes' memory, which
  Kubernetes cannot use, and the host runs in shared mode, so its watchdog
  never resets the whole machine.
- **Separate host VMs** (`host_count`): behind the Opengeni VM they reach
  it privately. Drain a host through compute-control before you stop or
  reboot it, until the drain answers `left` 0 (the root's README has the
  command); a host stopped with sandboxes running is reset by its watchdog.
- **For a control plane elsewhere** (EKS, GKE, AKS or the customer's
  cluster): on GCP, use `terraform/gcp-compute`, whose hosts join with
  instance identity tokens (no certificate step) and which compute-control
  grows and shrinks; [terraform/gcp/README.md](terraform/gcp/README.md)
  gives the steps and the chart values. Elsewhere:

1. Expose compute-control's hosts port over TCP pass-through
   (`computeControl.hostsService`, for example a network load balancer).
2. Apply `terraform/<cloud>-vm` with `existing_control` (its URL and the
   addresses compute-control dials from). It creates the hosts, the
   archive bucket and each host's certificate secret, and prints the
   archive policy for compute-control's workload identity (on Azure, the
   archive container to grant it). On Azure, `host_subnet_id` puts the
   hosts in an existing subnet with no public IP, for an install with an
   internal-only ingress
   ([terraform/azure-vm/README.md](terraform/azure-vm/README.md#private-hosts-no-public-ip)).
3. Issue each host's first certificate into its secret (the root's README
   has the commands).

On EKS, [terraform/aws/README.md](terraform/aws/README.md#opengeni-with-sandbox-hosts-on-eks)
has the tested apply order, the two IRSA roles and the ingress, Postgres
and `dial_cidrs` notes.

On a machine that also runs Docker, `sandbox-host.sh` lets the sandboxes
through Docker's forward chain at every boot. Without a Terraform root,
install a host by hand as [bootstrap/README.md](bootstrap/README.md) says.

## Verify

- `curl https://<url>/healthz` answers, over a valid certificate.
- compute-control lists every host as live. On the Opengeni VM:

  ```sh
  sudo kubectl -n opengeni port-forward svc/og-opengeni-compute-control 9000:http >/dev/null &
  svc=og-opengeni-compute-control.opengeni.svc
  sudo curl -s --cacert /root/stack/secrets/api-ca.pem --resolve "$svc:9000:127.0.0.1" \
    -H "X-API-Key: $(sudo cat /root/stack/secrets/compute-operator-key)" "https://$svc:9000/v1/hosts" | jq '.[]'
  ```

- An agent turn runs a command in a sandbox, for example "run `uname -a`
  and tell me the kernel": the answer names a Firecracker guest kernel.
  A host builds the sandbox image when a chat first asks for it: if a
  chat right after install fails with "no such image: opengeni", ask
  again about 4 minutes later.
- With the chart's self-host profile, `helm test` runs the smoke checks
  (`docs/self-hosting.md#check-that-it-works`).

Upgrades: change the tfvars (commit, images, bundle) and apply; machines
re-apply in place within 5 minutes and are never replaced. The machine doesn't
stop Opengeni or back up its database first. So before you apply a commit that
skips releases, stop Opengeni and back up the database yourself (steps 1 and 2
of `docs/self-hosting.md#upgrade-and-roll-back`; here the Helm release is `og`,
and names start with `og-opengeni-` instead of `opengeni-`).

If an upgrade fails or is interrupted, the machine tries again about every 5
minutes until it finishes. It never goes back to the old version by itself. If
you set the old commit and images again and the unfinished upgrade had already
changed the database, the machine doesn't install them: the log
(`/var/log/opengeni-stack-init.log`) says so and what to do. Apply the newer version
again, or restore the backup from before the upgrade. Before you restore
anything, run `sudo systemctl stop opengeni-sync.timer` and wait until
`systemctl is-active opengeni-sync.service` says `inactive` or `failed`. Start
the timer again only once the applied settings name the version you want.

If the log says the machine can't check the database, PostgreSQL usually isn't
running: look at `sudo kubectl -n opengeni describe pod
og-opengeni-postgres-0`. If only a newer version can fix that, apply the newer
version, and tell the machine to install it without the check. Do this only
when you are sure the version is newer than the unfinished one; an older one
can damage the data:

```bash
echo '<opengeni_ref> <opengeni_tag>' | sudo tee /root/stack/upgrading
```

`terraform destroy` removes everything a root created. Chart upgrades, backups and
troubleshooting: `docs/self-hosting.md#upgrade-and-roll-back`,
`#back-up` and `#troubleshooting`.
