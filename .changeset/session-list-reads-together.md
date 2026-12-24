---
"@opengeni/db": patch
---

The session list answers with fewer waits on the database: reads that don't need each other's results are sent together in the same transaction. What a list shows, and to whom, is unchanged.
