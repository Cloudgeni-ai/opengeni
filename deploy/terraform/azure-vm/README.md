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
eval "$(terraform output -raw access_key_command)"   # the access key
```

The web app asks for the access key once; API clients send it as
`x-opengeni-access-key`. Each machine's sync logs to
`/var/log/opengeni-sync.log`, the Opengeni VM's install to
`/var/log/opengeni-stack-init.log`, each host to
`/var/log/compute-host-init.log`; `/var/log/opengeni-init.times` has the
timestamps. `terraform output shell_commands` runs commands on each
machine through Azure Run Command (no open port or key); SSH is opened to
`allowed_cidrs` only when you set `ssh_public_key`. `terraform destroy`
removes everything, including the storage account and the Key Vault (it
is purged, so its name can be reused).

After the Opengeni VM answers, the first sandbox can take a few more
minutes: the host builds the sandbox image once (a turn before that fails
with "no such image" and can simply be sent again).

## What it creates

- A resource group (or `resource_group_name`), a virtual network with one
  subnet, and one network security group with application security groups:
  HTTPS (443) only from `allowed_cidrs` and the machines' own addresses,
  80 from the internet for Let's Encrypt, compute-control's host port from
  the hosts, the hosts' 7443 from compute-control only, and every other
  inbound path inside the network denied.
- A storage account (no shared keys) with a `config` container (each
  machine's settings and scripts) and an `archive` container (sandbox
  archives), and a Key Vault (RBAC) holding the access key, the model key
  and one first-certificate secret per host.
- One user-assigned managed identity per machine, each allowed only its
  own secrets: a host may read its own certificate secret and the
  configuration and write archives; the Opengeni VM may write the hosts'
  certificate secrets and the access key.
- Each VM with a static public IP (its outbound address too) and, for a
  sandbox host, a Premium SSD state disk at LUN 0.

## Changing settings

Edit `terraform.tfvars` and apply again. Machines are not replaced: a timer
on each fetches its configuration from the `config` container every 5
minutes and, when it changed, runs its install again in place (`sudo
systemctl start opengeni-sync` does it at once). The Opengeni VM's disk
keeps its data; a host installs a new bundle beside the old one and its
sandboxes keep running. A failed install is retried the same way. Raising
`host_count` adds hosts; their certificates are issued on the next run.
`region`, `zone`, `vnet_cidr`, `name_prefix`, `resource_group_name`,
`host_state_disk_gb`, `opengeni_vm_runs_sandboxes` and whether
`existing_control` is set are fixed after the first apply: a change would
replace the network, the storage or the VMs and lose their data, so the
plan refuses it. To change one, set the old values back, `terraform
destroy`, then apply with the new ones. A new VM size applies in place
(Azure restarts the VM).

## Stop, start and reboot

Sandboxes live on the hosts' managed disks and survive a reboot and a
stop (deallocation) of any VM. Measured on `Standard_D8s_v6` in
norwayeast: after `az vm start`, Opengeni answers within a minute; an
existing sandbox wakes with its files about two minutes later, because
compute-control waits out the host's lease (120 s) before it accepts the
restarted host. Deallocating stops compute billing; the disks, addresses
and storage are still billed.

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
compute-control, the Kubernetes API) and the virtual network are all
unreachable. The Azure platform address 168.63.129.16 (WireServer) is
blocked by host bundles built from a commit that includes the compute
fix for it; older bundles leave it reachable.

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
   `loadBalancerSourceRanges` to `terraform output host_public_ips`); TLS
   must reach compute-control unterminated. Hosts register with their
   public address, which compute-control dials on 7443 from `dial_cidrs`.
2. Set `computeControl.archive` to `terraform output archive`, and give
   compute-control an identity allowed to write the archive container:
   AKS workload identity (a federated credential on a user-assigned
   identity with Storage Blob Data Contributor on `terraform output
   archive_container_id`), with `AZURE_STORAGE_ACCOUNT_NAME = terraform
   output archive_storage_account` and the identity's `AZURE_CLIENT_ID` in
   `computeControl.extraEnv`.
3. Admit the hosts' addresses at Opengeni's ingress: sandboxes and the
   agent link reach Opengeni's public names from them.
4. Issue each host's first certificate from the hosts' authority (`ca.crt`
   and `ca.key` in compute-control's `hostsTls` secret, in a directory
   `a/`) and put it in that host's Key Vault secret; the host waits for it:

   ```bash
   name=<host name> secret=<terraform output host_certificate_secrets[name]>
   openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
     -keyout host.key -subj "/CN=$name" -out host.csr
   docker run --rm --user "$(id -u)" -v "$PWD:/w" ghcr.io/cloudgeni-ai/opengeni-compute-control:<tag> \
     issue-host-certificate --name "$name" --csr /w/host.csr --authority /w/a >host.pem
   jq -n --rawfile ca a/ca.crt --rawfile key host.key --rawfile cert host.pem \
     '{ca: $ca, key: $key, cert: $cert}' >handoff.json
   az keyvault secret set --vault-name <terraform output key_vault> --name "$secret" --file handoff.json
   rm host.key handoff.json
   ```

   It lasts 7 days: a host created or replaced later needs a new one.

## Limits

- Local access mode behind one access key: whoever has the key is the one
  built-in person. `allowed_cidrs` limits who reaches the URL at all;
  per-person sign-in (Microsoft Entra ID and others) needs further
  configuration, see `docs/self-hosting.md`.
- Hosts are fixed VMs; compute-control grows only a GCP managed instance
  group today, so add hosts by raising `host_count`.
- The Opengeni VM is one machine: no failover, and its disk holds
  Postgres, Temporal and Garage. Back it up (Azure Backup or disk
  snapshots), or use the `kubernetes` platform with managed services.
- Certificates for `<address>.sslip.io` come from Let's Encrypt over port
  80 open to the internet; set `domain` to use your own DNS name.
