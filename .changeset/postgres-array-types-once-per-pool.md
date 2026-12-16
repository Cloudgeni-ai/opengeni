---
"@opengeni/db": patch
---

A database pool discovers PostgreSQL's array types once instead of on every new connection. Its connections share the same parsers, so connections that open later skip the startup catalog query. Pools that recycle connections often no longer repeat a query of about 1,500 rows per connection.
