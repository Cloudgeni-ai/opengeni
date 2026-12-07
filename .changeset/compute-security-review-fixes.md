---
---

Compute hosts now reach only the pointers their own work needs. A host reads and writes a sandbox's pointer only while the control service records it as the sandbox's owner, and writes it only under the owner epoch the service gave it; it reads any image's pointer but may only start or publish an image that is not stored yet, never replace or empty a stored one. Other names are refused with 403. The protocol is unchanged, and hosts of earlier releases already work this way, so they are not refused.

Every sandbox VM's cgroup now has a `memory.max` of its guest memory plus 256 MiB plus 1/32 of the guest memory; before, only ready-pool fills had one. Each sandbox's network namespace drops IPv4 TCP carrying IP options (CVE-2026-98432), as the host's root namespace already did. A pager confines itself with Landlock once it has become the VM's user: it writes only in its own directories and uses no TCP. Kernels without Landlock run it as before.

The GCP compute Terraform root gains three opt-in variables, all off by default: `host_authority_pem` keeps the hosts' authority's key out of Terraform state, `threads_per_core` (1 turns SMT off), and `host_objects_by_prefix` with `host_read_only_prefixes` (hosts may change only the archive prefix, and only read bundles). The host template now always sets `block-project-ssh-keys`, since OS Login already ignores project keys. The December 2026 security review is recorded in `compute/docs/security-review-2026-12.md`.
