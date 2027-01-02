---
"@opengeni/worker-bundle": patch
---

A turn worker keeps 2 polls open at Temporal instead of 10. Every open poll reserves a turn slot, so on a worker with 16 slots up to 10 were taken while nothing ran in them, and a workspace on the Postgres engine (docs/postgres-orchestrator.md §3.1) had its turns waiting for a slot although the worker had room.
