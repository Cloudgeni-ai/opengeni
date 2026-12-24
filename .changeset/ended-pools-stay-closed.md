---
"@opengeni/db": patch
---

With the patched `postgres` driver, a database pool closed with `end({ timeout: 0 })` no longer opens a connection again for a statement that was still waiting. That statement now always fails with `CONNECTION_DESTROYED`; before, it could still run if the last active statement finished at the same moment. Closing a pool without a timeout, or with a longer one, works as before.
