---
"@opengeni/db": patch
---

Chunk model request bodies at their JSON structure as well as by content, so a conversation growing in the middle of the body no longer rewrites (and later collects) the chunk around its end on every request. Stored snapshots stay readable unchanged.
