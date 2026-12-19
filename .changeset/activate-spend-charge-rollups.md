---
"@opengeni/db": patch
---

Control workers now fold queued Spend charges and backfill existing history after migration 2056. Spend continues to read the underlying data until each scope is ready.
