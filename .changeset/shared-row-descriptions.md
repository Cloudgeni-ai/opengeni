---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

The connections of a database pool share what PostgreSQL told them about a query's columns, instead of keeping a copy per connection and statement.
