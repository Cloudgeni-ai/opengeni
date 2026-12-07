# Opengeni on AWS virtual machines (pilot)

Two kinds of plain EC2 machines, no Kubernetes service to run:

- **The stack**: one instance running k3s with the Helm chart (the
  single-node profile when the chosen commit has it) and compute-control,
  behind Caddy with Let's Encrypt certificates.
- **Compute hosts**: instances launched with nested virtualization (C8i,
  M8i, R8i) running the compute host agent; sandboxes are Firecracker
  microVMs. Archives go to an S3 bucket through the hosts' instance roles.

This is the `vm` platform of the planned per-cloud layout: a cloud base
(network, bucket, identities), then a control plane (`vm`: this k3s
machine; `kubernetes`: `deploy/terraform/aws` EKS plus the same chart), then
compute hosts (`vm`: instances or a group; `kubernetes`: a nested-virt node
group running the host agent). Only `vm` exists here.

## When to pick which

- **VMs** (this module): you don't already run Kubernetes, or you are a small
  team. Two machines, one apply.
- **Kubernetes**: you already operate EKS and want high availability of the
  control plane. Same chart, plus a nested-virt node group for hosts.

## What you need

- An AWS account and region offering the host type with nested
  virtualization (`m8i.large` is the smallest that holds one awake sandbox
  of the default 2 vCPU / 4 GiB).
- The compute host bundle (`compute-host-<version>-x86_64-linux.tar.gz`,
  from the compute release workflow) and its SHA-256.
- A commit of this repository and the matching image tags (see
  `terraform.tfvars.example`).
- Optionally an OpenAI-compatible model endpoint; otherwise connect a model in
  Settings after install.

## Steps

```bash
cp terraform.tfvars.example terraform.tfvars   # fill it in
terraform init
terraform apply
terraform output url                           # about 10 minutes later
```

The stack logs to `/var/log/opengeni-stack-init.log`, each host to
`/var/log/compute-host-init.log`; `/var/log/opengeni-init.times` has the
timestamps. Both scripts are idempotent: run the user-data script again to
finish an interrupted install. `terraform destroy` removes everything,
including the bucket and the certificate secrets.

## How the first host certificate works

The stack makes the hosts' authority with `compute-control
new-host-authority` (its key never leaves the stack), issues each host's
first certificate with `compute-control issue-host-certificate`, and puts it
in a Secrets Manager secret that only that host's role can read. The host
installs it before the agent starts and renews it itself from then on. A
host that stays off for more than a week needs a new certificate: delete
the secret's value and rerun the stack script, then the host script.

## Limits

- Local access mode: anyone who reaches the URL is the one built-in person.
  `allowed_cidrs` is the access boundary; managed sign-in needs further
  configuration (email delivery, sign-in providers).
- Hosts are fixed instances; compute-control can grow only a GCP managed
  instance group today, so add hosts by raising `host_count`.
- The stack is one machine: no failover, and its disk holds Postgres,
  Temporal and Garage. Snapshot it or use RDS for anything that matters.
- Certificates for `<address>.sslip.io` come from Let's Encrypt over port 80
  open to the internet; set `domain` to use your own DNS name.
