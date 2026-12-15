# Opengeni on Azure virtual machines

Plain Azure VMs, no Kubernetes service to run (the `vm` platform; see
[../../README.md](../../README.md) for choosing a layout):

- **The Opengeni VM**: k3s with the Helm chart (the single-node profile
  when the chosen commit has it) and compute-control, behind Caddy with
  Let's Encrypt certificates.
- **Sandbox hosts**: VMs of a size with nested virtualization running the
  compute host agent; sandboxes are Firecracker microVMs. Each host keeps
  its sandboxes on a Premium SSD managed disk (never the VM's temporary
  disk, which a stop or redeploy wipes) and archives them to a Blob
  container through its managed identity.
- **Or one VM for both**: `opengeni_vm_runs_sandboxes = true` with
  `host_count = 0` makes the Opengeni VM a sandbox host too (a nested-virt
  size such as `Standard_D8s_v6`, and its own state disk).
  `opengeni_vm_huge_pages_percent` (default 45) is the memory its
  sandboxes get; Opengeni keeps the rest.

Every machine runs the cloud-neutral scripts in
[deploy/bootstrap](../../bootstrap) with the Azure adapter
(`bootstrap/cloud/azure.sh`: Blob and Key Vault over REST with the VM's
managed identity, no Azure CLI on the machines); this module only adds the
Azure resources around them.

## What you need

- An Azure subscription where you may create resource groups, role
  assignments and Key Vaults (Owner, or Contributor plus User Access
  Administrator), and a region offering a size with nested virtualization:
  Dsv6 (`Standard_D4s_v6`, `Standard_D8s_v6`; the default), Ddsv6, Dasv6,
  Dsv5 or Esv5. Trusted Launch turns nested virtualization off, so the
  module uses the Standard security type. If a size has no capacity
  (`AllocationFailed`), try another series or leave `zone` empty.
- The compute host bundle (`compute-host-<version>-x86_64-linux.tar.gz`,
  from the compute release workflow) and its SHA-256.
- A commit of this repository and the matching image tags (see
  `terraform.tfvars.example`).
- Optional: an OpenAI-compatible model endpoint (`model`); otherwise
  connect a model in Settings after install.

## Steps

```bash
az login                                       # or ARM_* service principal variables
cp terraform.tfvars.example terraform.tfvars   # fill it in
terraform init
terraform apply
terraform output url                           # about 10 minutes later
eval "$(terraform output -raw setup_code_command)"   # the setup code
```

Open the url, choose Create account with `admin_email` and a password, and
enter the setup code. The code is asked for only while no account exists.
Each machine's sync logs to
`/var/log/opengeni-sync.log`, the Opengeni VM's install to
`/var/log/opengeni-stack-init.log`, each host to
`/var/log/compute-host-init.log`; `/var/log/opengeni-init.times` has the
timestamps. `terraform output shell_commands` runs commands on each
machine through Azure Run Command (no open port or key); SSH is opened to
`allowed_cidrs` only when you set `ssh_public_key`, which reaches only
machines created after it is set. The storage and the vault take no
shared keys, so planning needs data roles: list everyone who plans or
applies, CI included, in `operator_principal_ids` (empty: whoever
applies). `terraform destroy` removes everything, including the storage
account and the Key Vault (it is purged, so its name can be reused), and
the resource group it created. A group that still holds anything else
(disk snapshots, a Backup vault, an Azure OpenAI account) is kept, and
destroy stops with a list of it: move or delete those, then destroy
again. Keeping backups in another resource group avoids this.

After the Opengeni VM answers, the first sandbox can take a few more
minutes: the host builds the sandbox image once (a turn before that fails
with "The sandbox service refused to provide a sandbox" and can simply be
sent again).

## Measured

norwayeast, December 2026, one region, no zone:

| | One VM (`Standard_D8s_v6`) | Opengeni VM + host (`Standard_D4s_v6` each) |
| --- | --- | --- |
| `terraform apply` | about 6 min (Key Vault and role assignments) | about 6 min |
| Apply start to HTTPS | about 10 min | about 10 min |
| Host joined | 20 s after HTTPS | before HTTPS |
| Sandbox image built | about 4.5 min after the host joined | about 4.5 min after the host joined |
| First sandbox created | 4.8 s | 3.2 s |
| Agent turn, small model | 11 to 17 s | 11 to 17 s |
| Deallocate / start | 63 s / 43 s | 32 s drained (see below) / 43 s |
| After a start: HTTPS / awake sandbox back | 6 s / 147 s | |
| `az vm restart`: HTTPS / awake sandbox back | 79 s / 220 s | |

Sizing: the Opengeni processes use about 3 GB of memory and little
processor at rest, so `Standard_D4s_v6` (16 GB) is enough for the
Opengeni VM of a small team. Each awake sandbox takes 4 GB of the host's
huge pages (2 vCPU in the guest): a `Standard_D4s_v6` host holds 3 awake
sandboxes, a `Standard_D8s_v6` about 7; sleeping ones take disk only. On
one VM, `opengeni_vm_huge_pages_percent` (45) of a `Standard_D8s_v6`
holds 3 awake sandboxes beside Opengeni.

## What it creates

- A resource group (or `resource_group_name`), a virtual network with one
  subnet, and one network security group with application security groups:
  HTTPS (443) only from `allowed_cidrs` and the machines' own addresses,
  80 from the internet for Let's Encrypt, compute-control's host port from
  the hosts, the hosts' 7443 from compute-control only, and every other
  inbound path inside the network denied. With `host_subnet_id` it
  creates no network: the hosts join your subnet and the rules sit on
  their network interfaces ([Private hosts](#private-hosts-no-public-ip)).
- A storage account (no shared keys) with a `config` container (each
  machine's settings and scripts) and an `archive` container (sandbox
  archives), and a Key Vault (RBAC) holding the setup code, the model key,
  the Microsoft client secret and one first-certificate secret per host.
- One user-assigned managed identity per machine, each allowed only its
  own secrets: a host may read its own certificate secret and the
  `config` container (every machine's settings, no secrets) and write
  archives; the Opengeni VM may write the hosts' certificate secrets and
  the setup code. Terraform writes those two secrets once, empty and
  write-only, so their values never reach Terraform state.
- Each VM with a static public IP (its outbound address too; none with
  `host_subnet_id`) and, for a sandbox host, a Premium SSD state disk at
  LUN 0.

## Changing settings

Edit `terraform.tfvars` and apply again. Machines are not replaced: a timer
on each fetches its configuration from the `config` container every 5
minutes and, when it changed, runs its install again in place (`sudo
systemctl start opengeni-sync` does it at once). The Opengeni VM's disk
keeps its data; a host installs a new bundle beside the old one and its
sandboxes keep running. A failed install is retried the same way. Raising
`host_count` adds hosts; their certificates are issued on the next run.
`region`, `zone`, `vnet_cidr`, `name_prefix`, `resource_group_name`,
`host_state_disk_gb`, `opengeni_vm_runs_sandboxes`, `host_subnet_id` and
whether `existing_control` is set are fixed after the first apply: a
change would replace the network, the storage or the VMs and lose their
data, so the plan refuses it. To change one, set the old values back, `terraform
destroy`, then apply with the new ones. A new VM size applies in place
(Azure restarts the VM): drain a separate host first (below). Lowering
`host_count` deletes the last hosts and their disks: drain them first,
apply the scale-down, and once compute-control marks the removed hosts
lost, declare them gone (`POST /v1/hosts/<name>/gone`, the same way).

## Stop, start and reboot

Sandboxes live on the hosts' managed disks and survive a reboot and a
stop (deallocation). Deallocating stops compute billing; the disks,
addresses and storage are still billed.

- **Drain a separate host before you stop or reboot it**, through
  compute-control: `POST /v1/hosts/<name>/drain` with `{"awake": true}`
  moves its sandboxes to other hosts, or saves them, in seconds. It
  answers `{"moved": n, "left": n}`: send it again until `left` is 0, and
  never stop, restart, resize or remove a host before that. `POST
  /v1/hosts/<name>/undrain` after it is back. On the Opengeni VM (SSH, or
  `az vm run-command invoke --command-id RunShellScript`), as in
  [Verify](../../README.md#verify):

  ```sh
  svc=og-opengeni-compute-control.opengeni.svc
  ip=$(sudo kubectl -n opengeni get svc og-opengeni-compute-control -o jsonpath='{.spec.clusterIP}')
  until sudo curl -fsS --cacert /root/stack/secrets/api-ca.pem --resolve "$svc:8080:$ip" \
    -H "X-API-Key: $(sudo cat /root/stack/secrets/compute-operator-key)" -H 'content-type: application/json' \
    -X POST -d '{"awake":true}' "https://$svc:8080/v1/hosts/<prefix>-host-1/drain" |
    tee /dev/stderr | jq -e '.left == 0' >/dev/null; do sleep 10; done
  ```

  A host with sandboxes
  running guards them with a watchdog that resets the machine when its
  guard stops, so a plain `az vm deallocate` turns into a reboot and
  Azure forces the stop after about 12 minutes, and writes the guests
  had not flushed are lost (measured: 729 s). Drained, the same host
  deallocates in 32 s, and its sandboxes wake from the archive with
  their files.
- **The single VM** (`opengeni_vm_runs_sandboxes`) shares its machine, so
  it has no such watchdog: stop and start it directly (63 s and 43 s).
  After a start, Opengeni answers within seconds; a sandbox that was
  awake wakes with its files about 2.5 minutes later (after `az vm
  restart`: 79 s and 220 s), because compute-control waits out the
  host's lease (120 s) before it accepts the restarted host.

## How the first host certificate works

The Opengeni VM makes the hosts' authority with `compute-control
new-host-authority` (its key never leaves the VM), issues each host's first
certificate with `compute-control issue-host-certificate`, and puts it in
a Key Vault secret that only that host's identity can read. The host
installs it before the agent starts and renews it itself from then on. A
first certificate lasts 7 days; the Opengeni VM issues a new one within 2
days of expiry, so a host replaced later still gets a valid one.

## Isolation

Sandboxes reach the internet and Opengeni's public names only. Tested from
inside a sandbox: Azure's instance metadata service (169.254.169.254, so no
managed identity token), the host's and the Opengeni VM's own addresses and
ports, k3s's service and pod networks (Postgres, NATS, Garage, Temporal,
compute-control, the Kubernetes API), the virtual network and the Azure
platform address 168.63.129.16 (WireServer, which the host's built-in
blocks miss because it is public; this root has every host block it, and
guests' DNS goes through the host's own name server to public ones, not
to it) are all unreachable.
With `existing_control`, sandboxes can also reach compute-control's hosts
endpoint on its public address; it accepts only hosts' certificates. With
`host_subnet_id` that endpoint is a private address, which sandboxes
cannot reach.

## Private destinations

Sandboxes reach the internet but never private ranges, so a private
endpoint, or a private model gateway such as LiteLLM, in the virtual
network is closed to them until it is listed in `host_args`. Add one
`--reach <name>:<ports>` per destination:

```hcl
host_args = "--reach llm.internal.example.com:443 --reach <vault>.vault.azure.net:443"
```

Each host resolves the names with its own resolver (Azure DNS) when its
agent starts, so names in private DNS zones linked to the virtual network
work, such as a private endpoint's `privatelink` zone. Sandboxes' DNS then
answers each name with those addresses. If an address moves, restart the
agent (`sudo systemctl restart compute-host`; its sandboxes keep
running). A changed `host_args` reaches the hosts like any other setting
and restarts their agents itself.

Check the names before you apply. The agent retries for about a
minute and then refuses to start while a `--reach` name does not resolve to
an IPv4 address, and the setting goes to
every host, so one missing record stops the agent on all of them, not only
that destination. From a host, `getent ahostsv4 <name>` must print an
address for each name; link the private DNS zone to the virtual network
first if it doesn't. If hosts stop reporting after an apply, read the agent's
log (`journalctl -u compute-host`), which names the flag that failed, then
fix the record or apply again with the previous `host_args`. Until its
agent starts again, a host's sandboxes cannot be used.

Every sandbox on every host this module creates, the Opengeni VM's own
included, may then reach the listed ports of those addresses, and nothing
else on the network. `host_args` also takes the host agent's other network
flags (`--offer`, `--block`, `--dns`; `compute/docs/operations.md`,
Network). Flags the install already sets are refused. The WireServer
block stays either way.

## Private destinations

Sandboxes reach the internet but never private ranges, so a private
endpoint, or a private model gateway such as LiteLLM, in the virtual
network is closed to them until it is listed in `host_args`. Add one
`--reach <name>:<ports>` per destination:

```hcl
host_args = "--reach llm.internal.example.com:443 --reach <vault>.vault.azure.net:443"
```

Each host resolves the names with its own resolver (Azure DNS) when its
agent starts, so names in private DNS zones linked to the virtual network
work, such as a private endpoint's `privatelink` zone. Sandboxes' DNS then
answers each name with those addresses. If an address moves, restart the
agent (`sudo systemctl restart compute-host`; its sandboxes keep
running). A changed `host_args` reaches the hosts like any other setting
and restarts their agents itself.

Check the names before you apply. The agent retries for about a
minute and then refuses to start while a `--reach` name does not resolve to
an IPv4 address, and the setting goes to
every host, so one missing record stops the agent on all of them, not only
that destination. From a host, `getent ahostsv4 <name>` must print an
address for each name; link the private DNS zone to the virtual network
first if it doesn't. If hosts stop reporting after an apply, read the agent's
log (`journalctl -u compute-host`), which names the flag that failed, then
fix the record or apply again with the previous `host_args`. Until its
agent starts again, a host's sandboxes cannot be used.

Every sandbox on every host this module creates, the Opengeni VM's own
included, may then reach the listed ports of those addresses, and nothing
else on the network. `host_args` also takes the host agent's other network
flags (`--offer`, `--block`, `--dns`; `compute/docs/operations.md`,
Network). Flags the install already sets are refused. The WireServer
block stays either way.

## Model through Azure OpenAI

`model` takes any OpenAI-compatible endpoint with a key. With
`azure_openai` instead, Opengeni calls an Azure OpenAI deployment as the
Opengeni VM's managed identity, with no key at all (tested with key
authentication turned off on the account):

```hcl
azure_openai = {
  account_id = "/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<account>"
  endpoint   = "https://<account>.openai.azure.com/"
  deployment = "gpt-5.4-mini"
}
```

The module gives the identity **Cognitive Services OpenAI User** on that
account (so whoever applies needs to assign roles there) and sets the
app's Azure OpenAI settings. Use a deployment of `gpt-5.4-mini` or newer:
Azure's `gpt-5-mini` refuses the agent's `apply_patch` tool.
`terraform output stack_identity` is the identity, for other grants.

## Agents in the customer's Azure

Agents get Azure access and Key Vault secrets through workload identity
federation with Opengeni as the issuer (`docs/credentials.md`, Cloud
identities, and `docs/external-vaults.md`). Microsoft Entra ID fetches
Opengeni's identity documents from the internet, so set
`public_identity_documents = true`: it opens 443 to everyone, and Caddy
answers outsiders on those four paths and the hosts' agent link
(`/v1/compute/agent-link`, which needs a host certificate) only. The
machines' outbound
traffic is not restricted, so Opengeni reaches login.microsoftonline.com,
management.azure.com and the vaults.

## Control plane on AKS, sandbox hosts from this module

If Opengeni already runs on Kubernetes (AKS with the Helm chart and
`computeControl.enabled`), this module can add only the sandbox hosts:

```hcl
existing_control = {
  url        = "https://compute.example.com:8443" # = computeControl.hostUrl
  dial_cidrs = ["203.0.113.4/32"]                 # the cluster's outbound IP
}
```

No Opengeni VM, model or Opengeni image is created then; `host_bundle` and
`images.host_base` are still needed. Then:

1. Expose compute-control's hosts port to the hosts over TCP pass-through
   (`computeControl.hostsService` of type `LoadBalancer`, restricted with
   `loadBalancerSourceRanges` to `terraform output host_public_ips`, each
   with /32 appended); TLS
   must reach compute-control unterminated. Hosts register with their
   public address, which compute-control dials on 7443 from `dial_cidrs`.
   Give it a static address first (a public IP in the cluster's node
   resource group, named in the service's
   `service.beta.kubernetes.io/azure-pip-name` annotation), since `url`
   names it.
2. Set `computeControl.archive` to `terraform output archive`, and give
   compute-control an identity allowed to write the archive container:
   AKS workload identity (`az aks update -g <rg> -n <cluster>
   --enable-oidc-issuer --enable-workload-identity` if the cluster lacks
   it), with a federated credential on a user-assigned identity that has
   Storage Blob Data Contributor on `terraform output
   archive_container_id`, for the issuer `az aks show -g <rg> -n <cluster>
   --query oidcIssuerProfile.issuerUrl -o tsv` and the subject
   `system:serviceaccount:<namespace>:<compute-control's ServiceAccount>`;
   `kubectl -n <namespace> get sa` shows its name, `<release>-opengeni-compute-control`,
   or `opengeni-compute-control` for a release named `opengeni`).
   The label also reaches compute-control's hourly sweep.

   ```yaml
   computeControl:
     podLabels: {azure.workload.identity/use: "true"}
     serviceAccount:
       annotations: {azure.workload.identity/client-id: <the identity's client id>}
     extraEnv:
       - {name: AZURE_STORAGE_ACCOUNT_NAME, value: <terraform output archive_storage_account>}
   ```
3. Admit the hosts' addresses at Opengeni's ingress: sandboxes and the
   agent link reach Opengeni's public names from them.
4. Issue each host's first certificate from the hosts' authority (`ca.crt`
   and `ca.key` in compute-control's `hostsTls` secret) and put it in that
   host's Key Vault secret; the host waits for it. A pod with
   compute-control's image does it inside the cluster, so the authority's
   key never leaves it:

   ```bash
   name=<host name> secret=<terraform output host_certificate_secrets[name]> ns=<namespace>
   # In a private directory, with this attempt's own pod and secret; all are
   # removed on exit (the key first), so a failed attempt can be run again.
   ( set -eo pipefail; umask 077; work=$(mktemp -d); run=issue-$(openssl rand -hex 8); made=
   trap 'rm -rf "$work"; [ -z "$made" ] || kubectl -n "$ns" delete pod/$run secret/$run --ignore-not-found --request-timeout=30s >/dev/null' EXIT
   cd "$work"
   openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
     -keyout host.key -subj "/CN=$name" -out host.csr
   kubectl -n "$ns" create secret generic "$run" --from-file=host.csr
   made=1
   kubectl -n "$ns" apply -f - <<EOF
   apiVersion: v1
   kind: Pod
   metadata: {name: $run}
   spec:
     restartPolicy: Never
     securityContext: {runAsUser: 65532, runAsGroup: 65532}
     volumes:
       - {name: a, secret: {secretName: <computeControl.hostsTls.secretName>}}
       - {name: csr, secret: {secretName: $run}}
     containers:
       - name: issue
         image: ghcr.io/cloudgeni-ai/opengeni-compute-control:<tag>
         args: [issue-host-certificate, --name, "$name", --csr, /csr/host.csr, --authority, /a]
         volumeMounts: [{name: a, mountPath: /a}, {name: csr, mountPath: /csr}]
   EOF
   kubectl -n "$ns" wait "pod/$run" --for=jsonpath='{.status.phase}'=Succeeded
   kubectl -n "$ns" logs "$run" | grep -v '^issued' >host.pem
   ca=$(kubectl -n "$ns" get secret <computeControl.hostsTls.secretName> -o jsonpath='{.data.ca\.crt}')
   printf %s "$ca" | base64 -d >ca.crt
   test -s host.pem && test -s ca.crt
   jq -n --rawfile ca ca.crt --rawfile key host.key --rawfile cert host.pem \
     '{ca: $ca, key: $key, cert: $cert}' >handoff.json
   az keyvault secret set --vault-name <terraform output key_vault> --name "$secret" \
     --file handoff.json --output none )
   ```

   It lasts 7 days: a host created or replaced later needs a new one.

Tested on AKS (Kubernetes 1.36, two `Standard_D4s_v6` system nodes, the
chart's small profile, and the same with two replicas of each Opengeni
process): a sandbox was created on the VM host in 3.2 s. Draining the node
that ran the chart's in-cluster Postgres, NATS and Temporal (as a node
image upgrade does) stopped sandbox commands for about a minute while
Postgres's disk moved to the other node; the sandbox and its files on the
VM host were not touched. With managed Postgres, as for production, only
the stateless replicas move.

### Private hosts: no public IP

For an AKS install with private networking and an internal-only ingress,
set `host_subnet_id` as well. The hosts then join a subnet you already
have, get no public IP, and give compute-control their private address to
dial. This module creates no virtual network and no public address, and
changes nothing in your network but the hosts' own network interfaces.

```hcl
existing_control = {
  url        = "https://compute.internal.example.com:8443" # = computeControl.hostUrl
  dial_cidrs = ["10.60.0.0/20"]                            # the AKS node subnet
}
host_subnet_id = "/subscriptions/<subscription id>/resourceGroups/<group>/providers/Microsoft.Network/virtualNetworks/<network>/subnets/<subnet>"
host_args      = "--reach opengeni.internal.example.com:443 --reach relay.internal.example.com:443"
```

Steps 2 and 4 above (the archive identity and each host's first
certificate) stay the same; items 4 and 6 below replace steps 1 and 3.
Prepare items 1 to 4 before you apply, then apply, then do steps 2 and 4
and item 6's admission with the hosts' addresses (`terraform output
host_private_ips`). What you provide:

1. **A subnet for the hosts**, in `region` and `subscription_id`, in the
   cluster's virtual network or one peered with it, with one free address
   per host. Whoever applies needs to join machines to it
   (`Microsoft.Network/virtualNetworks/subnets/join/action`, which Network
   Contributor on the subnet has). `host_subnet_id` is its resource id,
   as `az network vnet subnet show -g <group> --vnet-name <network> -n
   <subnet> --query id -o tsv` prints it, and is fixed after the first
   apply.
2. **A way out.** The hosts get no public IP and this module adds no
   outbound path: attach a NAT gateway to the subnet, or route it to your
   firewall. Without one a host cannot fetch its settings and its install
   never starts (`/var/log/opengeni-sync.log`). A host and its sandboxes
   need:

   | Destination | Port | For |
   | --- | --- | --- |
   | `<terraform output archive_storage_account>.blob.core.windows.net` | 443 | the host's settings, scripts and bundle, and sandbox archives |
   | `<terraform output key_vault>.vault.azure.net` | 443 | the host's first certificate |
   | Ubuntu's package mirrors, as the image's `/etc/apt/sources.list.d/ubuntu.sources` names them (`azure.archive.ubuntu.com`, `security.ubuntu.com`) | 80 | packages the install needs (jq, nftables, xfsprogs and the like) |
   | `github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com` | 443 | Firecracker and its jailer |
   | `s3.amazonaws.com` | 443 | the guest kernel |
   | The registries of `images.host_base` and of the chart's `computeControl.imageSources`: for Docker Hub `registry-1.docker.io`, `auth.docker.io` and `production.cloudflare.docker.com`; for GitHub's `ghcr.io` and `pkg-containers.githubusercontent.com` | 443 | the base image and the sandbox images hosts build |
   | `1.1.1.1` and `8.8.8.8` | 53, UDP and TCP | sandboxes' name lookups, sent by the host. `--dns <address>` in `host_args` names other servers; sandboxes can look up whatever those know |
   | Whatever agents should reach on the internet | | sandboxes' own traffic (packages, Git, APIs) leaves through the same path |

   Every download is checked against a pinned SHA-256. The instance
   metadata service, which gives a host its identity's tokens, needs no
   route.
3. **Names.** The hosts use the subnet's resolver (Azure DNS, or the
   network's own DNS servers). It must answer, with IPv4 addresses, the
   name in `existing_control.url`, Opengeni's own name (the hosts dial the
   agent link there) and every `--reach` name: link the private DNS zone
   that holds them to the hosts' virtual network. From a host, `getent
   ahostsv4 <name>` must print an address for each.
4. **compute-control's hosts endpoint on an internal load balancer**
   (instead of step 1's public one), still TCP pass-through. In the
   chart's values:

   ```yaml
   computeControl:
     hostUrl: https://compute.internal.example.com:8443
     hostsService:
       type: LoadBalancer
       annotations:
         service.beta.kubernetes.io/azure-load-balancer-internal: "true"
         service.beta.kubernetes.io/azure-load-balancer-ipv4: <a free address in the load balancer's subnet>
       loadBalancerSourceRanges: [<the hosts' subnet range>]
   ```

   Point the name in `hostUrl` at that address in the private zone, or
   use the address itself (`https://<address>:8443`). Either needs no
   public certificate: compute-control issues its own certificate for the
   host in `hostUrl` from the hosts' authority, which is all the hosts
   trust for it.
5. **`dial_cidrs` and the rules.** compute-control connects to each
   host's private address on 7443 (`terraform output host_private_ips`),
   from its pod's address or its node's: give `dial_cidrs` the range
   those come from (on a cluster made by
   [deploy/terraform/azure](../azure), the AKS node subnet). The module
   puts a network security group on each host's network interface that
   admits 7443 from `dial_cidrs`, SSH from `allowed_cidrs` when you set
   `ssh_public_key`, and nothing else, from inside the virtual network
   either. Rules on your subnet apply as well: they must let 7443 from
   `dial_cidrs` through, and, with `networkPolicy.egress.enabled` in the
   chart, so must its egress rules.
6. **Opengeni's internal ingress, with a certificate from a public
   authority** (instead of step 3). The hosts dial the agent link
   (`computeControl.teamLinks`, `wss://<Opengeni's name>/v1/compute/agent-link`),
   and each sandbox dials Opengeni's own name and the relay's. Their
   connections come from the hosts' private addresses: admit those at the
   ingress. A host checks the agent link against the system's
   authorities, and the Opengeni agent inside a sandbox checks the relay
   against the public authorities built into it, so today the ingress
   needs a certificate a public authority issued. A name that only
   resolves inside your network can have one: Let's Encrypt's DNS-01
   challenge (cert-manager with your DNS provider) needs only a TXT record
   in the public zone, while the address records stay in the private
   zone. A private authority does not work yet (below).
7. **`--reach` for what sandboxes need, and nothing else.** A host
   refuses its sandboxes every private range, so list Opengeni's internal
   names in `host_args`, each with port 443: the host in the chart's
   `publicUrl`, the relay's when it has another name
   (`selfhosted.relayUrl`), and the file storage endpoint when it is
   private (for Blob Storage behind a private endpoint,
   `<account>.blob.core.windows.net`). Do not list compute-control: the
   hosts reach it themselves, and sandboxes never need it. Everything in
   [Private destinations](#private-destinations) applies: a name that
   does not resolve stops the agent on every host, so check the names
   first.

For a shell on a private host, `terraform output shell_commands` (Run
Command) needs no public IP or open port; Azure returns a command's
output only when the host can reach Azure's public addresses on 443 (the
`AzureCloud` service tag on a firewall). With `ssh_public_key`, list the
private addresses you connect from (a bastion's subnet, a VPN's range) in
`allowed_cidrs`.

Check after the first apply: compute-control lists every host as live
with its private address ([Verify](../../README.md#verify)); a new chat
gets a sandbox, and its terminal opens (the relay); from inside the
sandbox, another address in the virtual network is refused.

Not covered:

- **Not applied to a real subscription.** This layout is checked with
  `terraform validate` and the mocked `terraform test` suite only. The
  public layout above was run on AKS; the private one has not been.
- **A private certificate authority on the ingress.** The host agent can
  trust one for the agent link (`--agent-link-ca <file>`,
  `compute/docs/operations.md`), but this module puts no such file on the
  hosts, and the Opengeni agent in a sandbox trusts only the public
  authorities built into it when it dials the relay, whatever the sandbox
  image trusts. Until that agent can be given an authority, use a public
  certificate (item 6).
- **Private endpoints for this deployment's own storage account and Key
  Vault.** Both keep their public endpoints, with Entra ID only and no
  shared keys, because Terraform writes the hosts' settings and secrets
  through them from where you apply. The hosts reach them through your
  way out.
- **An HTTP proxy, package mirrors or a registry mirror.** Nothing here
  configures them: the destinations in the table must be routable from
  the subnet.
- **The Opengeni VM layouts.** They keep a public address each and Let's
  Encrypt over port 80; `host_subnet_id` is refused without
  `existing_control`.

### Sandbox hosts as an AKS node pool: not supported

AKS can run hosts on a node pool of a nested-virtualization size (the
compute host DaemonSet), and a sandbox there starts as fast. Tested, it
does not hold up as a place for sandboxes (see
[deploy/README.md](../../README.md)), so use VM hosts from this module:

- AKS nodes have no managed data disk of their own: the state is on the
  node's temporary disk, which a node image upgrade (weekly with the
  `NodeImage` channel), a reimage or a scale-down wipes.
- `kubectl drain`, which upgrades use, finishes at once and leaves the
  sandboxes running; nothing drains them first.
- A reimaged node has a new key, so the host needs a new first
  certificate by hand before it rejoins; until then its sandboxes come
  back only from their last archive (`POST /v1/hosts/<name>/gone`).
- When Opengeni runs in the same cluster, its public address leads back
  into the cluster's pod network, which the host blocks for its guests,
  so sandboxes on the pool cannot reach Opengeni.
- The kubelet counts huge pages only when it starts, and the cluster
  autoscaler may remove a node that holds sandboxes.
- The host there doesn't get this module's WireServer block: add
  `--block 168.63.129.16/32` to its `COMPUTE_HOST_ARGS`, as on any compute
  host on Azure that this module didn't create.

## Limits

- Sign-in: only `admin_email` can sign up with email and a password,
  because the Opengeni VM sends no email, so nothing would prove a colleague
  owns the address they sign up with (`docs/self-hosting.md#email`). To let
  colleagues in, set `microsoft_sign_in` (register the redirect URI in its
  description) and your company's domain in `allowed_email_domains`:
  Microsoft proves they own the address, and `only_microsoft_sign_up` makes
  Microsoft the only way to create an account. Both need an `opengeni_ref`
  and images from main after they landed. `allowed_cidrs` limits who
  reaches the URL at all. To change the setup code before the first account
  exists, add a new version (16 or more letters, digits or symbols, no
  spaces) to its secret; within 5 minutes the machine applies it. Installs
  made with the earlier access key start again with no accounts after this
  upgrade, and their chats are not carried over.
- GitHub: the Opengeni VM answers only `allowed_cidrs`, so GitHub can't
  deliver a GitHub App's webhooks to it. Run the commands **Create app**
  shows on the Opengeni VM, after `sudo -i`; it needs an `opengeni_ref` and
  images from main after it landed, otherwise create the GitHub App by hand
  (`docs/self-hosting.md#github-on-a-self-hosted-install`).
- Slack: the bot needs Slack to reach `/v1/integrations/slack/*`, which the
  Opengeni VM answers only for `allowed_cidrs`, so the Slack bot doesn't
  work here and the VM doesn't offer **Create Slack app**.
- Hosts are fixed VMs; compute-control grows only a GCP managed instance
  group today, so add hosts by raising `host_count`.
- The Opengeni VM is one machine: no failover, and its disk holds
  Postgres, Temporal and Garage. Back it up (Azure Backup or disk
  snapshots), or use the `kubernetes` platform with managed services.
- Certificates for `<address>.sslip.io` come from Let's Encrypt over port
  80 open to the internet; set `domain` to use your own DNS name.
