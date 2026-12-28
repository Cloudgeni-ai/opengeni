---
"@opengeni/config": minor
"@opengeni/db": minor
---

The api and worker pods can share one set of PostgreSQL connections through an optional PgBouncer (Helm `pgbouncer.enabled`, or `OPENGENI_DATABASE_POOLER_URL`), and a transaction whose connection closed before it had begun is opened again instead of failing.
