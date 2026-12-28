---
"@opengeni/db": patch
---

Reads and transactions keep working after a migration adds a column when prepared statements go through a transaction pooler such as PgBouncer, instead of failing with "cached plan must not change result type" until the pooler reconnects.
