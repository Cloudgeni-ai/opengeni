---
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/observability": patch
---

Setting up several databases on one PostgreSQL server for the first time at the same moment no longer fails with a duplicate role or database error (`23505`), or with `tuple concurrently updated` when they share Temporal databases. Only role provisioning from this release onward retries these conflicts, so if an older release fails while it overlaps, run it again. The error for a database URL that cannot be read now also names a database name containing `@` as a possible cause.
