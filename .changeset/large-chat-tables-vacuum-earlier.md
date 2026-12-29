---
"@opengeni/db": patch
---

PostgreSQL now cleans up the chat events and model history tables when 5% of their rows are dead instead of 20%. On a large deployment, space left by moved events and compacted chats is reused within days instead of weeks, so the tables grow more slowly.
