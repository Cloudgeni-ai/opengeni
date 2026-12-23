---
"@opengeni/worker-bundle": patch
"@opengeni/db": patch
---

Turn workers keep their database connections for four hours instead of ten minutes, so a turn no longer pays for planning its statements again on new connections. Expect about 140 MB of PostgreSQL memory per turn worker connection (1.1 GB for the eight a turn worker keeps open). `OPENGENI_DATABASE_POOL_MAX_LIFETIME_SECONDS` still sets the lifetime for every pool.
