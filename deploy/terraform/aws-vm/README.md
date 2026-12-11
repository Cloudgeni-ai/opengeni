# Opengeni on AWS virtual machines

Plain EC2 machines, no Kubernetes service to run (the `vm` platform; see
[../../README.md](../../README.md) for choosing a layout):

- **The stack**: one instance running k3s with the Helm chart (the
  single-node profile when the chosen commit has it) and compute-control,
  behind Caddy with Let's Encrypt certificates.
- **Compute hosts**: instances launched with nested virtualization (C8i,
  M8i, R8i) running the compute host agent; sandboxes are Firecracker
  microVMs. Archives go to an S3 bucket through the hosts' instance roles.
- **Or one machine for both**: `opengeni_vm_runs_sandboxes = true` with
  `host_count = 0` makes the stack a compute host too (a nested-virt type
  such as `m8i.2xlarge`, and a state volume). `opengeni_vm_huge_pages_percent`
  (default 45) is the memory its sandboxes get; Opengeni keeps the rest.

Every machine runs the cloud-neutral scripts in
[deploy/bootstrap](../../bootstrap) with the AWS adapter
(`bootstrap/cloud/aws.sh`); this module only adds the AWS resources around
them.

## What you need

- An AWS account and region offering the host type with nested
  virtualization (`m8i.large` is the smallest that holds one awake sandbox
  of the default 2 vCPU / 4 GiB).
- The compute host bundle (`compute-host-<version>-x86_64-linux.tar.gz`,
  from the compute release workflow) and its SHA-256.
- A commit of this repository and the matching image tags (see
  `terraform.tfvars.example`).
- A model: Claude on Amazon Bedrock through the stack's instance role
  (`bedrock`), an OpenAI-compatible endpoint (`model`), or neither and connect
  one in Settings after install.

## Steps

```bash
cp terraform.tfvars.example terraform.tfvars   # fill it in
terraform init
terraform apply
terraform output url                           # about 10 minutes later
eval "$(terraform output -raw setup_code_command)"   # the setup code
```

Open the url, choose Create account with `admin_email` and a password, and
enter the setup code. The code is asked for only while no account exists.
Each machine's sync logs to
`/var/log/opengeni-sync.log`, the stack's install to
`/var/log/opengeni-stack-init.log`, each host to
`/var/log/compute-host-init.log`; `/var/log/opengeni-init.times` has the
timestamps. `terraform destroy`
removes everything, including the bucket and the secrets.
`terraform output shell_commands` gives a shell on each machine through
Session Manager (install the aws CLI's Session Manager plugin); SSH is
opened only when you set `ssh_public_key`.

## Changing settings

Edit `terraform.tfvars` and apply again. Machines are not replaced: a timer
on each fetches its configuration from the bucket (`stack/`, `hosts/`,
`bootstrap/`)
every 5 minutes and, when it changed, runs its install again in place
(`sudo systemctl start opengeni-sync` does it at once). The stack's disk
keeps its data; a host installs a new bundle beside the old one and its
sandboxes keep running. A failed install is retried the same way. Raising
`host_count` adds hosts; their certificates are issued on the next run. A
new `ssh_public_key` applies to machines created after it.
The zone is chosen at the first apply and kept, so a new
`host_instance_type` must be offered in that zone; the plan says so if not.
`region`, `vpc_cidr`, `name_prefix`, `host_state_disk_gb`,
`opengeni_vm_runs_sandboxes` and whether `existing_control` is set are fixed
after the first apply: a change would
replace the network, the bucket or the stack and lose its data, or would not
reach existing hosts, so the plan refuses it. To change one, set the old
values back, `terraform destroy`, then apply with the new ones. Moving the
control plane to EKS is a new hosts-only deployment in its own state.

## How the first host certificate works

The stack makes the hosts' authority with `compute-control
new-host-authority` (its key never leaves the stack), issues each host's
first certificate with `compute-control issue-host-certificate`, and puts it
in a Secrets Manager secret that only that host's role can read. The host
installs it before the agent starts and renews it itself from then on. A
first certificate lasts 7 days; the stack issues a new one within 2 days of
expiry, so a host replaced later still gets a valid one.

## AWS identity: Bedrock and agent roles

The api, worker and compute-control pods use the stack's instance role
through IMDSv2: the stack allows hop limit 2 (AWS's setting for
containers), while hosts keep hop limit 1 so no sandbox can get a host's
role. On a stack that runs sandboxes, the host agent drops guest traffic to
link-local addresses (the metadata service included) and the IPv6 metadata
endpoint is off. No AWS keys are stored.

- **Bedrock:** `bedrock = { default_model = "eu.anthropic.claude-opus-5-5" }`
  turns on Opengeni's Bedrock provider in `region` and lets the role call
  `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` (Converse
  uses the same two) on Anthropic Claude models and this account's inference
  profiles, plus model discovery. `models` adds more ids people may pick;
  `resources` replaces the allowed model ARNs. Check the account can call
  the model first (`aws bedrock-runtime converse --model-id <id> ...`): Claude
  models before Opus 4.7 need Anthropic's first-time-use form once per
  account (open the model in the Bedrock console, or
  `aws bedrock put-use-case-for-model-access`), and a new account may not be
  offered the newest models yet. See `docs/amazon-bedrock.md`.
- **Agents working in AWS accounts:** list the roles in `agent_role_arns`.
  The stack role may then `sts:AssumeRole` exactly those, and the workspace
  AWS IAM role setting is turned on. Each role's trust policy must allow
  `terraform output stack_role_arn` with the workspace's external ID; a
  workspace admin then sets the role ARN for the workspace.
- **AWS services over private endpoints:** sandboxes reach the internet
  through the host, but never private ranges, so a VPC interface endpoint
  (private DNS) is closed to them until listed in `host_args`:
  `--reach sts.<region>.amazonaws.com:443`, one per service name. Each
  host resolves the names with the VPC's resolver when its agent starts,
  and sandboxes' DNS answers them with the endpoint's addresses. An S3
  gateway endpoint needs no entry: it routes public S3 addresses.
  Tested with STS, Secrets Manager and an S3 interface endpoint, and an
  agent assuming a read-only role through the workspace's AWS role.
- **No internet for sandboxes:** limit the hosts' security group egress
  to the VPC, the S3 prefix list, compute-control's hosts endpoint and
  Opengeni's public URL (or a NAT-less VPC with routes to just those),
  and add `--dns <VPC base + 2>` to `host_args` so sandboxes resolve
  names through the VPC's resolver. Agent turns, the private endpoints,
  S3 and Opengeni's URL then work, and everything else is closed. The
  resolver answers any name, so DNS itself stays a way out.
  Tighten egress only after the hosts are installed: installing a host or
  a new bundle downloads Firecracker from github.com, guest artifacts from
  a us-east-1 bucket, the base image from docker.io and packages through
  apt and snap. Open egress again for new hosts and bundle upgrades.

## Control plane on EKS, sandbox hosts from this module

If Opengeni already runs on Kubernetes (EKS with the Helm chart and
`computeControl.enabled`), this module can add only the sandbox hosts:

```hcl
existing_control = {
  url        = "https://compute.example.com:8443" # = computeControl.hostUrl
  dial_cidrs = ["203.0.113.4/32"]                 # where compute-control connects from
}
```

No stack machine, model or Opengeni image is created then; `host_bundle` and
`images.host_base` are still needed. Then:

1. Expose compute-control's hosts port to the hosts over TCP pass-through
   (`computeControl.hostsService`, for example a Network Load Balancer); TLS
   must reach compute-control unterminated. Hosts register with their public
   address, which compute-control dials on 7443 from `dial_cidrs`.
2. Set `computeControl.archive` to `terraform output archive` and give
   compute-control's IRSA or Pod Identity role `terraform output
   control_archive_policy` (with `terraform/aws`, as
   `compute_control.policies.archive`). Set the bucket's region for it, too:
   `computeControl.extraEnv: [{name: AWS_REGION, value: <region>}]`.
3. Admit the hosts' addresses (`terraform output host_public_ips`) at
   Opengeni's ingress: sandboxes and the agent link reach Opengeni's public
   names from them. Keep Opengeni's own sign-in on: anything
   in a sandbox comes from these addresses.
4. Issue each host's first certificate from the hosts' authority
   (`ca.crt` and `ca.key` in compute-control's `hostsTls` secret, in a
   directory `a/`) and put it in that host's secret; the host waits for it:

   ```bash
   name=opengeni-host-1 secret=<terraform output host_certificate_secrets[name]>
   openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
     -keyout host.key -subj "/CN=$name" -out host.csr
   docker run --rm --user "$(id -u)" -v "$PWD:/w" ghcr.io/cloudgeni-ai/opengeni-compute-control:<tag> \
     issue-host-certificate --name "$name" --csr /w/host.csr --authority /w/a >host.pem
   jq -n --rawfile ca a/ca.crt --rawfile key host.key --rawfile cert host.pem \
     '{ca: $ca, key: $key, cert: $cert}' >handoff.json
   aws secretsmanager put-secret-value --secret-id "$secret" --secret-string file://handoff.json
   rm host.key handoff.json
   ```

   It lasts 7 days: a host launched or replaced later needs a new one. A
   host waits up to 30 minutes for a valid certificate, then its sync tries
   again every 5 minutes (`sudo systemctl start opengeni-sync` at once).

Hosts then reach compute-control over the internet (mutual TLS); placing them
in the cluster's VPC instead is not supported by this module yet.
[`../aws/README.md`](../aws/README.md#opengeni-with-sandbox-hosts-on-eks)
has the apply order, identities and EKS notes as tested.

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
  the setup code before the first account exists, put a new value (16 or
  more letters, digits or symbols, no spaces) in its secret; within 5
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
- Hosts are fixed instances; compute-control can grow only a GCP managed
  instance group today, so add hosts by raising `host_count`.
- The stack is one machine: no failover, and its disk holds Postgres,
  Temporal and Garage. Snapshot it; for managed Postgres and storage use
  the `kubernetes` platform.
- Certificates for `<address>.sslip.io` come from Let's Encrypt over port 80
  open to the internet; set `domain` to use your own DNS name.
