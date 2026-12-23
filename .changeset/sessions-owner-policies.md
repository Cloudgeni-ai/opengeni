---
"@opengeni/db": patch
---

PostgreSQL connections use less memory: nine row policies of `sessions` that only the table owner can satisfy are now declared for the owner instead of for everyone (migration 2150), so PostgreSQL no longer copies them into each stored plan of the application role. Who can read or write a chat is unchanged.
