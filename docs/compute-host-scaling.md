# Elastic sandbox hosts

Keep the app, compute-control, PostgreSQL and the archive available. Only the
separate Firecracker VMs scale. Do not put these hosts in a Kubernetes node
pool or attach another autoscaler, scheduled resize, rolling upgrade or repair
policy. A generic scale-in can destroy the wrong host. One control database
owns one group. Do not share that group or its host name prefix with another fleet.

## VM installation

For a **new** `deploy/terraform/azure-vm` or `aws-vm` stack, set these in
`terraform.tfvars` alongside the normal release, app and networking values:

```hcl
host_count = 0
opengeni_vm_runs_sandboxes = false
host_scaling = {
  hostMemoryMib      = 9000
  hostCpuMillis      = 3500
  hostDiskMib        = 65536
  min                = 0
  max                = 4
  workingHours       = "Europe/Oslo Mon,Tue,Wed,Thu,Fri 08:00-17:00 1"
  sparePerMille      = 200
  spareLargest       = 1
  shrinkAfterSeconds = 1800
  bootWithinSeconds  = 600
}
```

Size `hostMemoryMib` for the memory the agent reports, not the VM's physical
RAM. Choose a nested-virtualization size and an image with its cloud agent
enabled. Leave out `host_scaling` for fixed hosts. The stack VM stays up.
Each elastic VM stack adds a separate private host subnet and a NAT gateway.
Its stable public IP is admitted by the stack and Caddy so guests can reach
the public files and relay names. Budget for the gateway and IP even at zero
hosts. The subnet uses the second block of the same size as the stack subnet;
check available IPs, cloud quota and NAT capacity before raising the maximum.
For standalone groups supply equivalent routing and allowlists yourself.

## Existing control or Helm deployment

Use the standalone `deploy/terraform/azure-compute` or `aws-compute` module in
your own network. Supply the host bundle's object key, checksum and pinned
base image, control identity and private HTTPS host URL. Allow hosts to dial
that endpoint and the agent gateway, and control to dial TCP 7443 on each
host. Provide outbound access to package, image, cloud identity and storage
services. Keep public inbound access closed. Control needs access to the
same archive as the hosts. Use the module's `group` output for the chart:

```yaml
computeControl:
  enabled: true
  # Choose one; keep your existing database, keys, TLS and archive settings.
  azureGroup: /subscriptions/S/resourceGroups/R/providers/Microsoft.Compute/virtualMachineScaleSets/hosts
  # awsGroup: eu-west-1/hosts
  # gcpGroup: projects/P/regions/R/instanceGroupManagers/hosts
  scaling:
    hostMemoryMib: 9000
    hostCpuMillis: 3500
    hostDiskMib: 65536
    min: 0
    max: 4
    workingHours: "Europe/Oslo Mon,Tue,Wed,Thu,Fri 08:00-17:00 1"
    sparePerMille: 200
    spareLargest: 1
    shrinkToTarget: true
    shrinkAfterSeconds: 1800
```

For a binary installation use `--azure-group`, `--aws-group` or `--gcp-group`,
`--scale-host-memory-mib`, `--scale-min`, `--scale-max`, `--scale-working-hours`,
`--scale-spare-per-mille`, `--scale-spare-largest` and `--scale-shrink-after-s`.
Pass the entire schedule as one argument. Set the application's
`OPENGENI_COMPUTE_AGENT_READY_TIMEOUT_MS=900000` when using a zero floor
(the chart does this unless explicitly configured). Allow matching proxy
timeouts. A slow boot keeps the same create request ID on retry.

**Azure:** use a dedicated Uniform VMSS, manual upgrades, no overprovisioning
or automatic repairs. The control managed identity or workload identity needs
VM management and Run Command on that set. The host identity reads `config`
and writes `archive` in the specified storage account. The archive URL is
`az://archive/fleet`. Host names contain both the slot and the immutable VM ID.
The controller polls the ARM Run Command result with that same identity.
Use PostgreSQL across leaders: its `compute_slot_claims` table serializes
actions for each reusable slot before the VM ID check. After Azure accepts
a delete, each membership refresh retries confirmation until the original
VM is absent from both the member list and the slot. A pending delete blocks
undraining, even across a leadership change. If the operation reports failure
or cancellation, control releases that operation for a fresh attempt.
Enrollment commands check the VM ID again inside the guest. They do not
claim a destructive slot, so a controller restart can retry delivery. The
isolated Uniform VMSS test used Virtual Machine Contributor only on that
scale set, plus Storage Blob Data Contributor on test storage. With that
identity, Run Command and the 2025-04-01 asynchronous VM delete both
polled to completion; no subscription-wide role was needed.
An uncertain power or deletion dispatch
leaves the slot locked rather than risking a replacement. For a stuck claim,
stop all controllers, confirm the operation finished in Azure and check the
VM ID, then clear only the matching slot and host row before restarting.
Never delete or replace members manually while control is operating.

**AWS:** use an on-demand ASG with one instance per capacity unit and new
instances protected from scale-in. Set the ASG maximum to match control.
Do not resume suspended replacement or balancing processes. Hosts need SSM
Agent, IMDSv2 and an instance profile. Control uses an instance role or web
identity for ASG, EC2 and SSM. The archive URL is `s3://BUCKET/fleet`.
The module grants command access only to instances tagged by the named ASG.
Control records an EC2 instance ID before requesting termination. While
pending, that host cannot be undrained. Keep `DescribeScalingActivities`
enabled so a failed or cancelled activity can be retried. As with Azure,
resolve uncertain dispatches only after stopping all controllers and
verifying the exact instance and operation in the provider.
It also sends successful ASG termination events to the dedicated CloudWatch
log group `/opengeni/compute/NAME/terminated` without expiry. Keep this log
and its write permissions restricted. After EC2 stops reporting an instance,
control needs that exact event to recover. It resumes the event search
after each bounded batch of pages. Event delivery is best effort:
missing evidence (including out-of-band termination) fails closed and needs
operator confirmation before giving up the old owner.

On both clouds the host generates its key locally. Control obtains a CSR over
the cloud command channel and sends back only a signed certificate and the
public CA. Treat the permission to run these commands as root on the hosts.
Control does not enroll arbitrary machines by hostname. Keep the existing GCP
identity, zonal/regional group and optional rotation configuration on Google.

## Sizing and enrollment throughput

Match `computeControl.scaling.memoryProfile` (`--scale-memory-profile`) to
the **new** host image. The default `nested` reserves the full guest size
on huge pages. Both VM stacks use this profile. Set `bare-metal` only for
hosts configured to use ordinary pages and book the memory request. For
GCP use the `host_memory_profile` and `host_memory_mib` Terraform outputs.
Registered hosts report their own profiles. On 24 GiB usable hosts, 256
waiting 4 GiB guests with 1 GiB guarantees require 43 nested hosts versus
11 bare-metal hosts by memory alone.

For parallel cold starts, set all three usable budgets on the **same VM
type**. The example assumes 4 vCPUs and a state volume with at least 64 GiB
available for guest disk reservations; these are not universal defaults.
`hostCpuMillis` (`--scale-host-cpu-millis`) is the registered CPU guarantee,
not the vCPU count. By default the host reserves the larger of 500 millicores
and one sixteenth of its CPU. Verify `/v1/hosts` after boot, including any
cgroup or operator overrides. A guest reserves its requested millicores
rounded up to a multiple of 10; extra vCPUs are best effort. At 4000 usable
millicores per VM, 256 guests requesting 2000 each require at least 128 VMs.
An 8000-millicore guarantee cannot fit even on an empty such host.

`hostDiskMib` (`--scale-host-disk-mib`) is space for the larger of the
control disk booking and each requested guest disk. Leave headroom for
the image, filesystem overhead, checkpoints and remote restores. The host
checks actual files, save copies, inodes and changing disk pressure at
admission; the control plane cannot predict those from guest sizes alone.
Concurrency limits on host operations queue work, not permanent VM slots.

If CPU or disk is omitted, or the guest requires network offers, a cold
group starts one discovery VM and learns from registration before parallel
growth. Discovery checks the whole shape against every group member of the
configured profile, using registered filesystem size as an upper bound
when disk is omitted. It never combines CPU and disk from different VMs. Set
explicit budgets for predictable growth, particularly during changes of VM
size. A larger fixed host remains eligible but never supplies a group budget.
Upgrade all controllers before enabling new flags. To undo the settings,
remove both optional budgets and roll the controllers; leave the additive
database columns in place. Old memory-only signals expire after 30 seconds.

Azure and AWS use a FIFO enrollment queue. Set `enrollmentConcurrency` in
`host_scaling` or `computeControl.scaling` (`--scale-enrollment-concurrency`).
The default is 8, capped by `max`. This bounds simultaneous enrollments and
new attempts per second per leader, **not** API calls. Free slots refill
between membership scans. Failed hosts wait 30, 60, 120 then 240 seconds
between attempts, rejoining at the back on a fresh scan. A command already
sent can outlive a leader change. GCP keeps its existing bootstrap.

For 43 ready VMs and equal command durations, 8 slots take six waves and
16 take three, excluding retries. Each success needs two sequential commands
plus identity checks and result polling (every 5 seconds for asynchronous
Azure commands, 3 seconds on AWS). Budget for at least 86 command submissions.
Check [Azure Compute throttling](https://learn.microsoft.com/en-us/azure/virtual-machines/compute-throttling-limits)
per resource and subscription/region, or ASG and Systems Manager API limits
and traffic from other clients. Watch command latency, throttling and time
to registration under load. Raise concurrency in steps only with headroom;
restore the prior setting if throttled. Changing concurrency does not resize
the group. Prewarm earlier if boot plus queueing exceeds the cold-start budget.
For example, 43 four-vCPU hosts plus a two-vCPU controller in the same family
need 174 family vCPUs **before** other workloads and replacement capacity.
Check both family and regional quota, subnet IPs and NAT capacity. VM stack
variables configure bootstrap; roll out the corresponding chart values on
an existing controller rather than expecting cloud-init to run again.

## Policy and upgrades

Working hours raise the floor on the listed local weekdays. Start is inclusive,
end exclusive. An overnight interval belongs to its starting weekday. The
IANA zone converts each instant to local time: skipped minutes do not occur,
and both occurrences of a repeated minute follow the same rule. Start early
enough to cover VM boot time. Outside the window, or without one, `min` applies.

At a zero floor, spare settings alone cannot wake the fleet. A placement miss
signals the leader across replicas. Distinct waiting sandboxes contribute
to the number of hosts needed. Control packs the most restrictive shapes
first, checking memory, guaranteed CPU and disk together on each host. For
example, 256 waiting 4 GiB guests at six slots per VM ask for 43 hosts,
subject to the configured cap and counting boots already in progress.
Retries of the same sandbox don't add demand. Set the host memory value
to usable guest capacity, not physical RAM. Only requests that fit the new
VM profile and size trigger growth. A larger or differently configured old
host can still take work, but its presence cannot justify incompatible boots.
Before raising the cap check regional and VM-family quotas, subnet space,
provider group limits and headroom for draining or replacement hosts. Raise
the provider limit first; roll back the control limit first and wait for
drains before lowering the provider limit. Each demand signal expires
after 30 seconds without refresh. When idle, the leader waits for the configured
interval, drains one host, archives sleepers and checks for remaining owners.
It does not force running work to stop. Removal waits at least another 15
minutes for pending operations. A shrink interval of zero disables shrinking.

`compute-control serve --scale-windowed-shrink` is optional and off by default.
It uses the existing `--scale-shrink-after-s` interval. After a full interval,
at least 90% of it must have spare capacity, including the entire last 10%.
The current policy must still allow removal. New spare drains skip hosts
reporting awake guests. Rotation, ongoing drains and growth keep their rules.
The leader requires recent renewals observed for every group host, including
after a failed host refresh. It credits time between nearby positive observations only. Gaps over
two polling intervals, growth, membership or effective minimum changes and
unavailable history start a new window. Frequent interruptions can delay
shrink: only the last 32 spare stretches are retained.

Upgrade all controllers without the flag first. Store migration 16 adds one
checkpoint table and a revision sequence; older builds ignore both. Only
PostgreSQL retains the window across process restarts. A new leader must
resume before the next poll is due or start cold. Each upgraded leader claims
the checkpoint on entry, even if it then grows the fleet or exits. Older
controllers do not claim checkpoints: keep the flag off throughout a mixed
rollout. Remove it everywhere and let existing drains settle before reverting images. Leave it off for
at least one polling interval before re-enabling after a downgrade. No
database rollback is needed. A previously started drain follows the existing
take-back and empty-host checks.

Inspect `/v1/hosts`, the control logs and the provider group together. Failed
enrollment or an unconfirmed stop is not proof of deletion. A stalled VM can
occupy the last slot; repair its bootstrap or investigate membership before
removing it. Do not reduce a provider's maximum below current capacity.

Upgrade control replicas and the app **before** enabling scaling. Keep the
old configuration during mixed-version operation. The capacity table is
additive. An old binary cannot understand new provider flags; an old chart
may ignore new settings. Do not deploy a zero floor while any old replica
can lead. To roll back, first restore a positive floor and wait for live
capacity. Drain all old hosts and verify remote copies before replacing or
destroying infrastructure. Never switch an existing fixed fleet to
`host_count = 0` as a migration: Terraform would delete the old VMs, not drain them.
