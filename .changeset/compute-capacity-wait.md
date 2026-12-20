---
"@opengeni/db": patch
"@opengeni/runtime": patch
---

Parked turns now come back in order and at a pace instead of all at once. A turn that cannot get a sandbox because every host is full waits for room instead of failing after five retries: it parks as recovering with no retry budget in its backend's release line, which pauses on each refusal and ramps up while none comes. Turns waiting for subscription capacity are released through their pool's line the same way when capacity returns, and slow down when their released turns find the sandbox fleet full. New table `capacity_release_lines` (migration 2055). The compute client no longer repeats a `no_capacity` create or wake itself.
