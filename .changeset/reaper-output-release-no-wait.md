---
"@opengeni/worker-bundle": patch
---

Sandbox maintenance no longer waits two minutes for each finished command whose Connected Machine agent was replaced or is not connected, so one restarted machine cannot make the sandbox inventory go stale. The new metric `opengeni_worker_activity_phase_duration_seconds` shows how long each maintenance step takes.
