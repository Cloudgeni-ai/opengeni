---
"@opengeni/db": patch
"@opengeni/runtime": patch
---

A turn that cannot get a sandbox because every host is full now waits for room instead of failing after five retries. It parks as recovering with no retry budget, in an ordered line per sandbox backend (new table `sandbox_capacity_gates`, migration 2054) that pauses on each refusal and releases parked turns in order at a paced, ramping rate once room returns. The compute client no longer repeats a `no_capacity` create or wake itself.
