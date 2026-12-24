---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A statement PostgreSQL refuses after a table changed goes back to the pool with its original values, so callers sharing a connection never get each other's rows, and a value that cannot be encoded fails only its own query.
