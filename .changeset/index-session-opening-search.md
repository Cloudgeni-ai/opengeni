---
"@opengeni/db": patch
---

Use a PostgreSQL substring index for selective chat searches, and read short searches in activity order instead of sorting every match. The existing literal matches, chat visibility, and page order are unchanged.
