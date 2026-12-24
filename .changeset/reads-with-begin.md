---
"@opengeni/db": patch
---

The checks before each model request (a waiting Steer, an added message, a requested compaction, the usage policy) wait for the database once instead of twice.
