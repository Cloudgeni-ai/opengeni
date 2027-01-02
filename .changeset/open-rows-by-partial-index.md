---
"@opengeni/db": patch
---

Looking up a turn's unsettled Code Mode calls, a chat's running commands and its live attempt no longer reads the whole history of finished ones. These queries now state their index's condition in the statement, so PostgreSQL's reusable plans can use the index.
