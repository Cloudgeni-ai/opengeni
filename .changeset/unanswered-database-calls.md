---
"@opengeni/orchestrator": patch
---

A Postgres-engine worker keeps working when the database never answers a call, for example after a network connection drops silently. Session claims, lease renewals and turn pickups now have a deadline and are tried again, a late answer is handed back unstarted, and the worker reports unready until the database answers.
