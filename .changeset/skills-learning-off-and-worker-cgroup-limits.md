---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

With Skills learning Off for a turn, the agent instructions no longer tell the agent to save standing preferences with `skill_save`, which that mode refuses: a personal preference is reported as not saved, and only a workspace rule is saved with `instruction_policy_save`. Other learning modes are unchanged.

The worker finds its container memory limit the same way as its CPU limit: the tightest limit on its own cgroup and the ones above it, on cgroup v2 or else v1, then the machine's. On cgroup v1 both lookups now walk up from the worker's own cgroup, so a systemd-scoped or host-namespace worker finds its limit. A cgroup path outside the worker's cgroup namespace counts as the root, and only a plain whole number counts as a limit.
