---
"@opengeni/db": patch
"@opengeni/core": patch
---

Reading a chat's current model costs PostgreSQL much less. The newest turns are read alone first, in a small statement, and the full statement runs only for a chat they cannot settle, such as one a schedule has kept running since its model was changed.
