---
"@opengeni/deployment": patch
---

The Helm chart accepts `worker.turns.minReadySeconds`, so a rollout can replace turn workers at the pace the old ones finish draining instead of running both full sets side by side. Unset, the rendered chart is unchanged.
