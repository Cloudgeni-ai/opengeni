---
"@opengeni/db": patch
"@opengeni/runtime": patch
---

Parked turns now come back in order and at a pace instead of all at once. A turn that cannot get a sandbox because every host is full waits for room instead of failing after five retries: it parks as recovering with no retry budget in its backend's release line. A line starts slowly, holds its pace through a probe window, then ramps up while nothing is refused; a released turn that is refused pauses it and halves its pace, and rejoins at the back. Turns waiting for subscription capacity are released through their pool's line the same way when capacity returns, and slow down when released turns find the pool exhausted again or the sandbox fleet full. New table `capacity_release_lines` (migration 2055). The compute client asks again after a `no_capacity` create or wake at most once, and only when the answer came at once (the service did not wait for elastic capacity).
