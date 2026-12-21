# Machine bootstrap

The scripts that turn a plain Ubuntu 24.04 machine into Opengeni's machines,
the same on every cloud. The Terraform roots (`deploy/terraform/<cloud>-vm`)
install them through cloud-init; they also work by hand.

| File | What it does |
| --- | --- |
| `sync.sh` | Installs itself with a timer. Every 5 minutes it updates itself and the adapter from the bucket, fetches each of the machine's roles (its settings and its script) and runs the script again when either changed. Roles run in order; a failed one is retried on the next run. |
| `opengeni-vm.sh` | The Opengeni VM: k3s, the Helm chart's single-node profile with compute-control, Caddy with Let's Encrypt, and each compute host's first certificate (its authority's key stays on this machine). |
| `sandbox-host.sh` | A compute host: fetches and checks the host bundle, takes its first certificate from its secret, and installs the host agent on a state disk. A new bundle is installed in place; sandboxes keep running. A root may add `BLOCK` (space-separated ranges) to its settings for its guests to be refused, as azure-vm does for Azure's WireServer, and `HOST_ARGS` for further host agent flags, as the `host_args` input of aws-vm, azure-vm and gcp-vm does. |
| `cloud/<cloud>.sh` | The cloud adapter, the only cloud-specific part. |
| `templates/` | The roles' settings and the user data, rendered by the Terraform roots. |

A machine that runs Opengeni and its sandboxes has both roles
(`CONFIG='stack/opengeni-vm.env bootstrap/opengeni-vm.sh,hosts/<name>.env
bootstrap/sandbox-host.sh'`).

## The cloud adapter

Each `cloud/<cloud>.sh` defines exactly these functions (checked by
`tests/test.sh`), using the settings the user data exports (`BUCKET`,
`CLOUD`, and the adapter's own, such as `REGION`). The bucket holds it
as `bootstrap/cloud/<cloud>.sh`, next to `bootstrap/sync.sh`.

| Function | Does |
| --- | --- |
| `online` | Succeeds once the machine reaches the cloud's APIs. |
| `cloud_tools` | Installs the CLI the other functions use. |
| `blob_get KEY FILE` | Copies one object of the deployment's bucket. |
| `secret_get NAME` | Prints a hand-off secret: the setup code, the model key, a host's first certificate. Prints nothing while the secret has no value yet; fails on any other error, so a failed read never counts as "no value". |
| `secret_put NAME FILE` | Replaces a hand-off secret's value. |
| `private_ip`, `zone` | The machine's private address and zone, from the metadata service. |
| `state_disk` | The device of a compute host's data disk: a persistent attached disk, never the boot disk or a temporary local one. |
| `cloud_env` | A JSON object of environment for what reaches the cloud with the machine's identity: the host agent and compute-control (archives) and the app. |

Archives are addressed by URL (`s3://`, `gs://`, `az://`); the host agent
and compute-control use the machine's identity for them.

## By hand

On each machine, as root, with the role files in the bucket (the settings
files are `templates/*.env.tftpl` with the values filled in):

```bash
install -d /etc/opengeni
cp cloud/aws.sh /etc/opengeni/cloud.sh
printf '%s\n' "export CLOUD=aws REGION='eu-west-1' BUCKET='my-bucket'" \
  "export CONFIG='stack/opengeni-vm.env bootstrap/opengeni-vm.sh'" >/etc/opengeni/settings.env
bash sync.sh   # installs the timer and starts the first run
```

The bucket also needs `bootstrap/sync.sh` and `bootstrap/cloud/aws.sh`.

Logs: `/var/log/opengeni-sync.log`, `/var/log/opengeni-stack-init.log`,
`/var/log/compute-host-init.log`.

## Tests

`bash tests/test.sh` checks syntax, the adapter contract and `sync.sh`'s
per-role behaviour without a cloud. The Terraform roots' `terraform test`
checks what they render.
