# Opengeni on Google Cloud virtual machines

Plain Compute Engine machines, with no Kubernetes service to run (the `vm`
platform; see [../../README.md](../../README.md) for choosing a layout):

- **The stack**: one VM running k3s with the Helm chart (the single-node
  profile when the chosen commit has it) and compute-control, behind Caddy
  with Let's Encrypt certificates.
- **Compute hosts**: VMs with nested virtualization that run the compute
  host agent. Sandboxes are Firecracker microVMs. Archives go to a Cloud
  Storage bucket through each host's service account.
- **Or one machine for both**: `opengeni_vm_runs_sandboxes = true` with
  `host_count = 0` makes the stack a compute host too, with a state disk.
  `opengeni_vm_huge_pages_percent` (default 45) is the share of memory its
  sandboxes get; Opengeni keeps the rest.

Every machine runs the cloud-neutral scripts in
[deploy/bootstrap](../../bootstrap) with the Google Cloud adapter
(`bootstrap/cloud/gcp.sh`, which uses the metadata server and REST, so
there's no gcloud on the machines). This module only adds the Google Cloud
resources around them.

## What you need

- A project with the Compute Engine, Cloud Storage, Secret Manager and IAM
  APIs enabled, and permission to create those resources there. For
  `shell_commands`, also the Identity-Aware Proxy API.
- Nested virtualization allowed: the organization policy
  `constraints/compute.disableNestedVirtualization` must not be enforced on
  the project, and the machine type must support it (an Intel series such
  as N2 or N4; not E2, AMD or Arm; see the "Nested virtualization" row of
  Google's machine series comparison). We tested N2.
- The compute host bundle (`compute-host-<version>-x86_64-linux.tar.gz`,
  from the compute release workflow) and its SHA-256.
- A commit of this repository and the matching image tags (see
  `terraform.tfvars.example`).
- A model: an OpenAI-compatible endpoint (`TF_VAR_model`), or none, and
  connect one in Settings after install.

Sizes we measured, with the default 2 vCPU / 4 GiB sandbox:

| Shape | Machine | Awake sandboxes |
| --- | --- | --- |
| One VM (`opengeni_vm_runs_sandboxes`) | `n2-standard-4` | 1 (the minimum) |
| One VM | `n2-standard-8` | 3 |
| Separate host | `n2-standard-2` | 1 |

Sleeping sandboxes take no memory. On one VM, Opengeni itself used 2.7 GiB
and 0.22 vCPU when idle.

## Steps

```bash
cp terraform.tfvars.example terraform.tfvars   # fill it in
export TF_VAR_model='{base_url="https://ai-gateway.vercel.sh/v1", name="<model id>", api_key="<key>"}'   # optional
gcloud auth application-default login          # or GOOGLE_APPLICATION_CREDENTIALS
terraform init
terraform apply
terraform output url                           # answers about 4 minutes later
eval "$(terraform output -raw setup_code_command)"   # the setup code
```

Open the url, choose Create account with `admin_email` and a password, and
enter the setup code. The code is asked for only while no account exists.

A host builds the sandbox image when a chat first asks for it, which takes
a few minutes. If a chat right after install fails with "no such image:
opengeni", ask again about 4 minutes later.

Each machine's sync logs to
`/var/log/opengeni-sync.log`, the stack's install to
`/var/log/opengeni-stack-init.log`, and each host to
`/var/log/compute-host-init.log`. `/var/log/opengeni-init.times` has the
timestamps. `terraform destroy` removes everything, including the bucket and
the secrets. `terraform output shell_commands` gives a shell on each machine
through IAP and OS Login (firewall-allowed from Google's IAP range only; you
need `roles/iap.tunnelResourceAccessor`, `roles/compute.osAdminLogin`, and
`roles/iam.serviceAccountUser` on the machines' service accounts).
The project's SSH keys are never accepted. SSH from `allowed_cidrs` is
opened only when you set `ssh_public_key`, which then replaces OS Login.

## Changing settings

Edit `terraform.tfvars` and apply again. Machines are not replaced: a timer
on each machine fetches its configuration from the bucket (`stack/`,
`hosts/`, `bootstrap/`) every 5 minutes. When it has changed, the timer runs
the install again in place (`sudo systemctl start opengeni-sync` does it at
once). The stack's disk keeps its data. A host installs a new bundle beside
the old one, and its sandboxes keep running. A failed install is retried
the same way. Raising `host_count` adds hosts, and their certificates are
issued on the next run. Setting or removing `ssh_public_key` applies only to
machines created after it; existing machines keep the login they started
with (OS Login or the key).

`project`, `region`, `zone`, `vpc_cidr`, `name_prefix`,
`host_state_disk_gb` and `opengeni_vm_runs_sandboxes` are fixed after the
first apply. Changing one would replace the network, the bucket or the stack
and lose its data, or would not reach existing hosts, so the plan refuses
it. To change one, set
the old values back, run `terraform destroy`, then apply with the new ones.

## How the first host certificate works

The stack makes the hosts' authority with `compute-control
new-host-authority`; its key never leaves the stack. The stack issues each
host's first certificate with `compute-control issue-host-certificate` and
puts it in a Secret Manager secret that only that host's service account
can read. The host installs it before the agent starts and renews it itself
from then on. A first certificate lasts 7 days, and the stack issues a new
one within 2 days of expiry, so a host replaced later still gets a valid
one.

## Google Cloud identity

Each machine has its own service account with only what it needs. A host
can read its own bundle, configuration and certificate secret, and write
archives under `fleet/` in the bucket. The stack can read and write the
hosts' certificate secrets and the setup code. No service account keys
are created. On a machine that runs sandboxes, the host agent drops guest
traffic to the metadata server (IPv4 and IPv6), so no sandbox can use a
machine's service account. Machines boot with Shielded VM (secure boot,
vTPM, integrity monitoring). Guest attributes are on: the host agent
records each boot there.

Models on Vertex AI through the stack's own service account are not
supported yet. Connect Vertex AI in **Models → Connect provider → Google
Vertex AI** with a key file for a separate service account that has the
Vertex AI User role; see
[model providers](../../../docs/model-providers.md#google-vertex-ai).

## Private destinations

Sandboxes reach the internet but never private ranges, so a Private
Service Connect endpoint, an internal load balancer or another private
address in the VPC is closed to them until it is listed in `host_args`.
Add one `--reach <name>:<ports>` per destination:

```hcl
host_args = "--reach api.internal.example.com:443 --reach 10.80.5.20:5432"
```

Each host resolves the names with its own resolver (the VPC's metadata
server) when its agent starts, so names in Cloud DNS private zones visible
to the VPC work. Sandboxes' DNS then answers each name with those
addresses. If an address moves, restart the agent (`sudo systemctl
restart compute-host`; its sandboxes keep running). A changed `host_args`
reaches the hosts like any other setting and restarts their agents itself.

Check the names before you apply. The agent retries for about a
minute and then refuses to start while a `--reach` name does not resolve to
an IPv4 address, and the setting goes to
every host, so one missing record stops the agent on all of them, not only
that destination. From a host, `getent ahostsv4 <name>` must print an
address for each name; make the private zone visible to the VPC first if it
doesn't. If hosts stop reporting after an apply, read the agent's log
(`journalctl -u compute-host`), which names the flag that failed, then fix
the record or apply again with the previous `host_args`. Until its
agent starts again, a host's sandboxes cannot be used.

Every sandbox on every host this module creates, the stack machine's own
included, may then reach the listed ports of those addresses, and nothing
else on the network. `host_args` also takes the host agent's other network
flags (`--offer`, `--block`, `--dns`; `compute/docs/operations.md`,
Network). Flags the install already sets are refused.

## Opengeni on GKE

For Opengeni on a GKE cluster, take the sandbox hosts from
[../gcp-compute](../gcp-compute) rather than this module: a managed instance
group that compute-control grows and shrinks, whose hosts get their first
certificate with an instance identity token, so nothing is issued by hand.
[../gcp/README.md](../gcp/README.md) has the steps.

## Limits

- Sign-in: only `admin_email` can sign up with email and a password,
  because the stack sends no email, so nothing would prove a colleague owns
  the address they sign up with (`docs/self-hosting.md#email`); this module
  does not set up email yet. To let colleagues in, set `microsoft_sign_in`
  (register the redirect URI in its description) and your company's domain
  in `allowed_email_domains`: Microsoft proves they own the address, and
  `only_microsoft_sign_up` makes Microsoft the only way to create an
  account. Both need an `opengeni_ref` and images from main after they
  landed. `allowed_cidrs` limits who reaches the URL at all. To change
  the setup code before the first account exists, add a new version (16 or
  more letters, digits or symbols, no spaces) to its secret; within 5
  minutes the machine applies it. A value the app would refuse is replaced
  by the current code. Installs made with the earlier access key start
  again with no accounts after this upgrade, and their chats are not
  carried over.
- GitHub: the stack answers only `allowed_cidrs`, so GitHub can't deliver a
  GitHub App's webhooks to it. Repositories still connect and agents still
  work on them; events such as new pull requests don't reach Opengeni. Run
  the commands **Create app** shows on the stack machine, after `sudo -i`.
  **Create app** needs an `opengeni_ref` and images from main after it
  landed; with the pinned build in `terraform.tfvars.example`, create the
  GitHub App by hand (`docs/self-hosting.md#github-on-a-self-hosted-install`).
- Slack: the bot needs Slack to reach `/v1/integrations/slack/*`, which the
  stack answers only for `allowed_cidrs`, so the Slack bot doesn't work here
  and the stack doesn't offer **Create Slack app**.
- Hosts are fixed VMs, so add hosts by raising `host_count`. After a host
  reboots, its sandboxes are back in under a minute, but compute-control
  accepts the host again only about 2 minutes later. For autoscaled hosts
  use a managed instance group ([../gcp-compute](../gcp-compute)).
- When every host is full, a new chat's sandbox fails to start; add hosts
  or use a larger machine.
- The stack is one machine with no failover, and its disk holds Postgres,
  Temporal and Garage. Snapshot it. For managed Postgres and storage, use
  the `kubernetes` platform ([../gcp](../gcp)).
- Certificates for `<address>.sslip.io` come from Let's Encrypt over port 80
  open to the internet. Set `domain` to use your own DNS name.
