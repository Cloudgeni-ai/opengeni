---
"@opengeni/db": patch
---

A working chat costs PostgreSQL less. Every step of a turn updates the chat's row, and three indexes contained a column that changes each time, so every one of those updates wrote to all indexes of the table. Migrations 2209 to 2213 replace the three with one small index and leave room on new pages, so most updates now stay on their own page. Migrations can also drop an index without blocking the table: `DROP INDEX CONCURRENTLY IF EXISTS` under `-- opengeni:concurrent-index`.
