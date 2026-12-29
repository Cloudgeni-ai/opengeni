---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A prepared statement reads its rows with the columns PostgreSQL sends for that run, so a table changed behind a transaction pooler never gives values under the wrong names.
