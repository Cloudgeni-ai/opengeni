---
"@opengeni/sdk": patch
"@opengeni/react": patch
---

What old commands in live chats printed can be moved from PostgreSQL to object storage after 14 days. It is off by default (`OPENGENI_COMMAND_OUTPUT_STORAGE`). `command_read` and `command_wait` return the same output and cursors as before, and the Terminal shows the same, since each chat's newest 1,000 rows stay in the database.
