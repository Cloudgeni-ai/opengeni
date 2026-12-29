---
"@opengeni/db": patch
---

A working chat costs PostgreSQL less. Every step of a turn updates the chat's row, and three indexes contained a column that changes each time, so every one of those updates wrote to all indexes of the table. Migrations 2145 and 2209 to 2212 leave room on new pages and replace the three with one small index, so most updates now stay on their own page. Migrations can also drop an index without blocking the table: `DROP INDEX CONCURRENTLY IF EXISTS` under `-- opengeni:concurrent-index`.
