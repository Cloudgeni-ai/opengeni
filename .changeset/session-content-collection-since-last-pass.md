---
"@opengeni/db": patch
---

Collecting a session's unreferenced content reads what was written since an earlier pass instead of the whole session. Migration 2117 keeps the transaction horizon of each pass; a blob written after one can only be named by a row written after it, so the pass deletes exactly what a complete one would. A complete pass still runs when no earlier one can stand in for it, after the blob table was rewritten, and once a week per session.
