---
"@opengeni/db": patch
"@opengeni/observability": patch
---

The startup permission check and the role setup job now use PostgreSQL's built-in functions, operators and types whatever `search_path` the database, role or connection sets. What they check and which permissions they set stay the same, and no database setting changes.
