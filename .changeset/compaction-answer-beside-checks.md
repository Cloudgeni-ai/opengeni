---
"@opengeni/runtime": patch
---

A model request no longer waits for the "compaction requested" answer before the host's other checks start. Both run at the same time, and the request is sent only when both allow it.
