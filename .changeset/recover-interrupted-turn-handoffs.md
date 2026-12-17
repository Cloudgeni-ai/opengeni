---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Recover a child's result without reporting it twice when its worker stops after recording a workspace revision. If a turn deferred its recovery snapshot for queued work but cannot release its sandbox, try the normal checkpoint while the turn still owns the box.
