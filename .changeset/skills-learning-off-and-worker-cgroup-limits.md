---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

With Skills learning Off for a turn, the agent instructions no longer tell the agent to save standing preferences with `skill_save`, which that mode refuses. Other learning modes are unchanged.

The worker finds its container memory limit the same way as its CPU limit: the tightest cgroup v2 `memory.max` on its own cgroup and the ones above it, then cgroup v1, then the machine's memory. A cgroup path outside the worker's cgroup namespace now counts as the root for both lookups.
