---
"@opengeni/db": patch
---

Checking whether a chat still waits for an earlier attempt to finish reads each table once, so the database spends less time planning it.
