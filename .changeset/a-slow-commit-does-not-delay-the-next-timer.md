---
"@opengeni/orchestrator": patch
---

With the Postgres engine, a chat waiting on a timer is no longer woken late because the database was slow to answer the claim before it.
