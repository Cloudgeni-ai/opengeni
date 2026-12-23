---
"@opengeni/db": patch
---

Checking whether a chat still waits for an earlier attempt to finish reads each table about half as often, so the database spends less time planning it.
