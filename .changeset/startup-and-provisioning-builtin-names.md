---
"@opengeni/db": patch
"@opengeni/observability": patch
---

The startup permission check and the role setup job now use PostgreSQL's built-in functions, operators and types whatever `search_path` the database, role or connection sets. What they check and which permissions they set stay the same, and no database setting changes.

If your database has an event trigger that fires on commands role setup runs, such as `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES` or `ALTER FUNCTION`, its function now runs with that same path during role setup. Write schema names in front of your own tables and functions there, or set `search_path` on the function. Both also work with earlier releases.
