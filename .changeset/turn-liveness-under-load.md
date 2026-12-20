---
"@opengeni/worker-bundle": patch
---

Keep turns on healthy workers when the database is slow: a turn heartbeats while it is claimed, and a quiescence receipt waiting on the database releases only its own attempt instead of draining the worker.
