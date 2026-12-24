---
"@opengeni/db": patch
---

Session content collection no longer holds a session's content lock longer when table statistics are stale or another transaction stays open.
