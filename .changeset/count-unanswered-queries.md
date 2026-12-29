---
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/observability": patch
---

Setting `OPENGENI_DATABASE_UNANSWERED_QUERY_CHECK_ENABLED=true` makes the API and workers ask PostgreSQL about queries that have had no answer for about 30 seconds, and count in `opengeni_database_unanswered_queries_total` whether they are still running or their connection died. It is off by default and changes nothing for the queries. While it asks, it uses at most one extra database connection per process.

Hosts that open their own pool can pass `unansweredQueries` to `createDb`. This needs the patched `postgres` driver and a direct connection to PostgreSQL; without either it says so once and counts nothing.
