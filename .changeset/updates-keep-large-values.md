---
"@opengeni/db": patch
---

Changing one field of a turn or a model history item no longer makes PostgreSQL store the row's large values again. Compacting a chat did that to its whole model history, which used disk space until the next vacuum.
