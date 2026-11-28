---
"@opengeni/db": patch
---

Grant the session storage maintenance pass the session content collector that migration 1359 added, so content blobs no snapshot or tool catalog refers to are deleted automatically instead of staying until the session is archived.
