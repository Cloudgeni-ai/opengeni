---
"@opengeni/db": patch
---

A connection pooler that is evicted keeps serving until its replacement answers, and Helm's `pgbouncer.replicas` can run two of them.
