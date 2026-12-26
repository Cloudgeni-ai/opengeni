---
"@opengeni/orchestrator": patch
"@opengeni/worker-bundle": patch
---

With the Postgres orchestrator, a burst of messages no longer waits minutes for its turns to start while the database is slow. The checks for new work now take turns, and the time one waits no longer counts against its time limit.
