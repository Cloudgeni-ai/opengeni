---
"@opengeni/db": patch
---

Two database upgrades started at the same time no longer deadlock. The second one now says that it is waiting and starts when the first ends, instead of making one of them fail with `deadlock detected` and sometimes leaving an invalid index behind.

The wait ends with a clear error after 30 minutes. An upgrade that loses its database connection, or that a transaction-mode pooler moves to another session, now stops instead of continuing without the upgrade lock. Connect `OPENGENI_MIGRATIONS_DATABASE_URL` directly to PostgreSQL.

An upgrade from an earlier release can still cause the deadlock while it waits; run the failed upgrade again.
