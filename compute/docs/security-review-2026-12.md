# Security review, December 2026

**Status: waiting for Bendik's sign-off.** Compute stays opt-in, with
Modal the default, until the decisions below are made and signed off
(operations.md, [Security](operations.md#security)).

An independent, read-only review of the six items in operations.md's
"What the review must check", made on 7 December 2026 against `main` at
`9c7a532`, with live checks on the staging fleet from inside a sandbox
and through read-only cloud calls. The reviewer changed nothing. This
file records what it found, what the change that adds this file fixes,
and what still needs an operator step or a decision. The live evidence
(projects, accounts, buckets, addresses, hosts, kernel builds) is kept
in the operators' private records, not in this repository.

## Verdicts

| # | Item | Verdict |
|---|---|---|
| 1 | The jailer's configuration | Pass with findings (L1, L2, M5) |
| 2 | Per-sandbox nftables rules and the gateway's name server | Pass (gap M2) |
| 3 | Guest-to-host channels | Pass |
| 4 | Pagers and the store's checksums | Pass with findings (C2, L2) |
| 5 | Host identity, the bucket's IAM, the service's keys | **Fail** (C1, C2, M1) |
| 6 | The host image | **Fail** (H3, M3, M4, L3) |

### Evidence, by item

1. **Jailer** (`compute-engine/src/firecracker/jail.rs`): its own uid and
   gid per VM (root refused), `--chroot-base-dir`, cgroup v2, its own
   network and pid namespaces; Firecracker's default seccomp filters;
   Firecracker pinned by SHA-256 (`deploy/host/pins.env`). The chroot
   holds the copied binary, the jailer's device nodes, the API and vsock
   sockets, drives handed over by descriptor (no links, no second names),
   sealed read-only images and a per-VM copy of the kernel; the guest has
   no `/dev/kvm`. Findings: `memory.max` only for ready-pool fills (L1),
   no I/O or network limits (M5), a pager less confined than its VMM
   (L2). Not seen live: the jailer's process arguments and the device
   nodes on a running host.
2. **Network**: everything not allowed is dropped in the namespace and
   again on the host; IPv6 is off in each namespace. From inside a guest
   the metadata server, the gateway's other ports, the VPC, the link
   pool, private ranges, the host's own public address (`--block`) and
   other hosts were all refused or timed out; the internet connected.
   The name server bounds its queries and survived malformed ones. Gap:
   the CVE-2026-98432 drop rule did not cover the sandbox's namespace
   (M2).
3. **Guest-to-host channels**: only vsock port 58 (the agent link)
   accepts; the link's lines, payloads and credit are bounded; the
   restore notice and Firecracker's API answers are read with caps. No
   guest ports are forwarded on staging (`--guest-port` upstreams would
   bypass the sandbox firewall, so vet any like `--reach`).
4. **Pagers and checksums**: one pager per VM, as the VM's user, in its
   cgroup; chunks carry BLAKE3 of stored and plain bytes, decompression is
   bounded, a lazy wake re-hashes every chunk, images and manifests are
   checked. The chain of trust starts at the pointer, which any host
   could rewrite (C2).
5. **Identity**: the identity-token check (issuer, audience, expiry,
   account, project, instance) and the binding of every host call to the
   certificate's name hold; `iam.serviceAccountUser` on the host account
   is the control account's alone; nothing in the cluster reads the
   hosts' TLS Secret. Fails on C1, C2 and M1.
6. **Host image**: Ubuntu 24.04 with two kernel builds side by side
   (M3), both reporting "TAA CPU bug present and SMT on, data leak
   possible", the same for MMIO Stale Data, without microcode (H3);
   nested virtualization and Shielded VM on; the hosts' project holds
   only the hosts, their disks and their buckets, but an unused default
   network with open rules (L3).

## Findings

"This change" is the pull request that adds this file. Everything it
adds to Terraform is off by default: existing state plans no change
but for `block-project-ssh-keys` (L3).

| ID | Severity | Finding | Status |
|---|---|---|---|
| C1 | Critical | A shared credential can take over the fleet | Decision (Bendik); this change adds a way to keep the authority's key out of Terraform state |
| C2 | Critical | Any host can rewrite any sandbox's pointer | Fixed in this change |
| H3 | High | SMT on; TAA and MMIO Stale Data unmitigated | Opt-in in this change; turning it on is a decision (Bendik) |
| M1 | Medium | Host account reads and writes the whole bucket | Opt-in in this change; operator step to move backups out |
| M2 | Medium | IP-options drop missing in sandbox namespaces | Fixed in this change; operator step for the host prelude |
| M3 | Medium | Hosts drift in kernel, template and bundle | Separate change (host rotation) |
| M4 | Medium | Some hosts stopped logging | Separate change (journald console drop-in) |
| M5 | Medium | No per-sandbox network or disk limits | Follow-up |
| L1 | Low | No per-VM memory ceiling | Fixed in this change |
| L2 | Low | The pager is not confined beyond its user | Fixed in this change |
| L3 | Low | Leftover SSH exposure in the project | Fixed in Terraform in this change; operator step for the rest |
| L4 | Low | Host endpoint open to the internet | Accepted (mutual TLS); no change |
| L5 | Low | Deduplication shared across tenants | Accepted; no change |
| Info | Info | Guest kernel without KASLR, BHI vulnerable | Accepted; no change |

### C1. A shared credential can take over the fleet (critical)

- **Evidence.** A GCP service account shared with other workloads has no
  grant on the compute projects' own policies but inherits from the
  organization, on the staging and production compute projects:
  `compute.instances.create`, `setMetadata`, `setServiceAccount`,
  `instanceTemplates.create`, `iam.serviceAccounts.actAs`,
  `iam.serviceAccountKeys.create` and
  `resourcemanager.projects.setIamPolicy`. It can read the staging
  Terraform state, which holds `tls_private_key.authority` (the hosts'
  authority's key) and `google_service_account_key.control`. A shared
  Azure service principal can list the cluster's admin credentials, so
  it can read the service's Secrets (the hosts' TLS, GCP and link
  credentials).
- **Impact.** Whoever holds those credentials can act as any host or as
  the service, or start an instance as the host account: full control of
  every sandbox and archive.
- **In this change.** The GCP root takes `host_authority_pem`: the
  authority is then made outside Terraform (`compute-control
  new-host-authority`), its key goes only into the service's Secret, and
  Terraform keeps only the certificate. Off by default.
- **Still needed.**
  - Decisions for Bendik, below: the organization grant, AKS local
    accounts, separate production credentials.
  - Operator: once the grant is gone, make a new authority with
    `host_authority_pem` and replace the current one at once
    (operations.md, Revoking a host): the current key was readable by
    that credential, and earlier state versions keep it.
  - Operator: restrict the state bucket to the operator account.
  - The never-expiring control key (`google_service_account_key.control`)
    is the keyless-credentials change's (Workload Identity Federation).

### C2. Any host can rewrite any sandbox's pointer (critical; high once C1 is fixed)

- **Evidence.** `compute-control/src/hostapi/pointers.rs` checked only
  the pointer's name and that the caller was some registered host; a
  write took its owner stamp from the request, and the store checked
  only the version.
- **Impact.** A host taken over (an escaped guest, a stolen certificate)
  could point a victim's sandbox at a disk and memory it wrote, and run
  code in it on its next wake, or delete pointers fleet-wide.
- **Fixed in this change.** A host reads a sandbox's pointer only if the
  service records it as the sandbox's owner, and writes it only under the
  owner epoch the service gave it. Image pointers (`rootfs-<digest>`) are
  read by any host, but a host may only start storing an image that is
  not stored, or publish into such an empty pointer; it never replaces or
  empties a stored one (a fetch checks every image against its digest
  anyway). Any other name is refused. Refusals are 403, which a host
  retries as a failed transfer, and are logged.
- **Ownership a host cannot claim.** A registering host gets back a
  sandbox nobody owns, by listing it, only if it is the host that left
  the sandbox without an owner (by the name its certificate gives it),
  under the sandbox's current owner epoch. The store notes that host and
  epoch whenever a change takes a sandbox from an owner to none (schema
  version 13). Before, a listed epoch was the host's word alone, so a
  host could list a sandbox released elsewhere and take it, and with it
  its pointer.
- **Rolling deploys.** The protocol is unchanged. A host is told a
  sandbox's owner epoch before it is sent any work for it, and a sandbox
  leaves its owner only after hand-off or once the service gave up on
  that host, so hosts of earlier releases pass too. A row a service
  replica of an earlier release changed has no note, or one under an
  older epoch, and gives nothing back: a released sandbox is then taken
  up from its stored copy, which the hand-off made whole, and a copy from
  a host declared gone is set aside, never deleted. Deletion and
  tombstones are the service's own work, through its own pointers.
- **Tests.** `tests/fleet/pointers.rs`:
  `a_host_uses_only_the_pointers_of_sandboxes_it_owns_under_the_epoch_it_was_given`
  and `hosts_store_images_but_never_replace_one_stored` fail on the old
  code; `tests/store.rs` checks the store's `registered` answer. The
  ownership rule: `only_the_host_that_left_a_sandbox_gets_it_back`
  (`compute-fleet`), `a_sandbox_nobody_owns_goes_back_only_to_the_host_that_left_it`
  and `only_a_change_from_an_owner_to_none_notes_who_left` (the store's
  rulings), `a_released_sandbox_goes_back_to_no_other_host` (memory and
  Postgres stores), and the fleet protocol simulation.

### H3. SMT on; TAA and MMIO Stale Data unmitigated (high)

- **Evidence.** Host boot logs: "TAA CPU bug present and SMT on, data
  leak possible", the same for MMIO Stale Data, and "Clear CPU buffers
  attempted, no microcode". The template sets no `threads_per_core`.
- **In this change.** The GCP root's `threads_per_core` (null by
  default, so nothing changes): 1 turns SMT off.
- **Decision for Bendik**, below: the cost.

### M1. The host account reads and writes the whole bucket (medium)

- **Evidence.** The archive bucket also holds a dump of the service's
  schema under `backups/`, the host bundles under `bundles/` and
  end-to-end runs, and the host account has `objectUser` on all of it.
- **Impact.** A host taken over reads the dump, or replaces a bundle so
  that new hosts never start.
- **In this change.** The GCP root's `host_objects_by_prefix` (off by
  default): hosts then change only objects under `archive_prefix`, and
  only read those under `host_read_only_prefixes` (default `bundles/`),
  through IAM conditions on the bucket. Hosts can still list every
  object's name: Cloud Storage authorizes listing on the bucket, and IAM
  conditions cannot test the listed prefix (only credential access
  boundaries can). Names only, never contents; anything whose name
  matters goes in another bucket. Turning it on replaces the hosts'
  binding; requests in flight during the apply may fail once and are
  retried.
- **Operator steps.** Move `backups/` out of the bucket (or delete the
  dump), and keep end-to-end runs in their own bucket or under a prefix
  their hosts are given. A bundle bucket of its own is an alternative to
  the read-only prefix; with the condition in place it is not needed for
  safety.

### M2. The IP-options drop did not cover sandbox namespaces (medium)

- **Evidence.** The hosts' startup prelude drops TCP with IP options in
  the host's root namespace only; the sandbox's name server listens on
  TCP 53 in the sandbox's own namespace. The running kernels already
  carry Ubuntu's fix.
- **Fixed in this change.** Each sandbox namespace's `input` and
  `forward` chains drop IPv4 TCP whose header is longer than five words,
  first. Namespaces made by an earlier agent get it when they are made
  again (a sandbox's next wake on any host).
- **Tests.** Unit assertions in `compute-host/src/net/tests.rs`; the lab
  test `a_namespace_drops_tcp_that_carries_ip_options` (KVM gate) sends a
  SYN with a record-route option inside a real namespace and sees it
  dropped, while a plain SYN is answered.
- **Operator steps.** Refresh the prelude's comment ("no fix yet" is out
  of date) or drop the prelude rule once every host runs a fixed kernel;
  check the kernel of the hosts the review could not reach.

### M3 and M4. Host drift; hosts that stopped logging (medium)

Handled by a separate change (host rotation for patching, host memory
settings, a journald console drop-in). Evidence: an unpinned image
family, two kernel builds side by side, hosts on an older template and
bundle, an `OPPORTUNISTIC` update policy; some hosts' serial output
stopped after unattended-upgrades restarted journald.

### M5. No per-sandbox network or disk limits (medium)

- **Evidence.** No Firecracker rate limiters, no `tc`, no `io.max`.
- **Impact.** One guest can saturate its host's network and state disk,
  slowing its neighbours and the agent's uploads, or send abuse traffic
  from the fleet's addresses.
- **Follow-up, not in this change.** Limits need values per sandbox
  shape, which is a product choice, and they must survive snapshots:
  Firecracker's `rate_limiter` on each drive and the network interface,
  set at boot and again (`PATCH /drives`, `PATCH /network-interfaces`)
  after every restore, sized from the shape; `io.weight` (or `io.max` on
  the state device) per VM cgroup; and an alert on per-namespace
  connection counts.

### L1. No per-VM memory ceiling (low)

- **Fixed in this change.** Every VM's cgroup gets `memory.max`: its
  guest memory, plus 256 MiB, plus 1/32 of its guest memory, for the VMM,
  its pager and page tables. A ready-pool fill is still held to what it
  booked, and the claim lifts it to the ceiling rather than to no limit.
  The ceiling is generous on purpose: file pages of drives and memory
  files count but are reclaimed first, the balloon and free-page
  reporting only lower use, and huge pages are not counted.
- **Tests.** `every_vm_gets_a_memory_ceiling_that_no_limit_exceeds` in
  `jail.rs`; the KVM gate's engine, save-and-wake and lab tests run real
  VMs under it.

### L2. The pager was not confined beyond its user (low)

- **Fixed in this change.** Once it has opened what it needs and become
  the VM's user, a pager confines itself with Landlock: it may make,
  write and remove files only beneath its own directories, use no TCP,
  and (on kernels that can scope them) send no signal and reach no
  abstract socket outside itself. A kernel without Landlock leaves it as
  before, and the pager says so on its error output.
- **Tests.** `linux::confine` checks a confined thread can write only
  where it was given, read nothing else and bind nothing; the pager's
  process tests run whole pagers under it.

### L3. Leftover SSH exposure (low)

- **Evidence.** The project's default network allows SSH, RDP and ICMP
  from anywhere; a project-wide `ssh-keys` entry for one user;
  `block-project-ssh-keys=false` (OS Login makes those keys inert).
- **Fixed in Terraform in this change.** The template always sets
  `block-project-ssh-keys=true`.
- **Operator steps.** Delete the default network and the project's
  `ssh-keys` entry.

### L4, L5 and guest hardening (low, info)

- **L4.** The service's host endpoint is open to the internet, guests
  included. Mutual TLS protects it, and a source restriction would not
  help: guests leave from their hosts' addresses. No change.
- **L5.** Identical chunks are shared across tenants within one prefix, a
  known "does this content exist" side channel; no path shows tenants
  upload timing or sizes. No change; a prefix per tenant would close it
  at the cost of deduplication.
- **Guest kernel.** KASLR off and BHI vulnerable inside guests, which run
  as root anyway. No change.

## Not verified

- The jailer's process arguments and the device nodes on a running host,
  and the live nftables rules on a host.
- The organization's IAM policy (permission denied).
- The kernels of two hosts.
- The database dump's contents (deliberately not read).

## Decisions for Bendik

1. **The organization grant (C1).** The shared GCP credential can create
   instances, act as any account and change IAM in both compute
   projects, inherited from the organization. Choices: remove the grant
   for the compute projects (move them to a folder without it, or add an
   IAM deny policy), and give reviewers a read-only account (Viewer and
   Security Reviewer); or keep it, accepting that anyone holding that
   credential controls every sandbox. Removing it means the shared
   credential can no longer change the compute projects; changes go
   through the operator account.
2. **AKS local accounts (C1).** The shared Azure principal can list the
   cluster's admin credentials, which read the compute Secrets. Setting
   `disableLocalAccounts` on the cluster stops that, but every
   kubeconfig must then use Entra ID, so automation relying on admin
   credentials has to move first.
3. **Separate production credentials (C1).** Production compute would
   get its own operator account and secrets, never shared with staging
   or other workloads.
4. **SMT (H3).** `threads_per_core = 1` closes the cross-thread leaks but
   gives half the vCPUs: the same machine type keeps half its vCPUs, so
   keeping the vCPUs per host means the next size up (n2-standard-16 for
   an n2-standard-8 host), about double the VM cost. Firecracker's
   guidance for multi-tenant hosts is SMT off. A narrower alternative,
   core scheduling per VMM, needs code and keeps the full vCPU count.
5. **The bucket split (M1).** Turn on `host_objects_by_prefix` (hosts
   limited to `archive/`, read-only `bundles/`), and decide where
   backups and end-to-end runs live.

## Operator steps

- Delete the default network and the project's `ssh-keys` entry in the
  hosts' project (L3).
- Refresh or remove the host prelude's IP-options rule and comment (M2);
  check the kernels the review could not reach.
- Move `backups/` out of the archive bucket (M1).
- After decision 1: a new authority kept out of state, replacing the
  current one at once, and the state bucket restricted to the operator
  (C1).

## Sign-off

| | |
|---|---|
| Reviewed by | Independent review session, 7 December 2026, `main` at `9c7a532` |
| Code fixes | The pull request adding this file (C2, M2, L1, L2; opt-in H3, M1, C1 key path; L3 in Terraform) |
| Decisions 1 to 5 | Bendik: (date and choices) |
| Operator steps done | (who, date) |
| Compute may become the default | Bendik: (yes or no, date) |
