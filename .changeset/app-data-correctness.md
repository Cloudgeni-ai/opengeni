---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
---

App data that PostgreSQL cannot store is refused with a clear validation error, syncs and webhook deliveries always record how they ended, CSV files with a byte-order mark import correctly, and SQL dumps and app packages load back when a table has generated columns or text holding a NUL.
