---
"@opengeni/db": patch
---

An evicted connection pooler without connected clients also keeps serving until its replacement answers, so the next transaction is not refused.
