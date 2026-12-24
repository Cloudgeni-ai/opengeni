---
"@opengeni/db": patch
---

An installation that keeps its tables in a schema of its own, with pgcrypto in `public`, can again use personal connections and machines in a turn, run schedules that use a connection, choose personal GitHub repositories and activate private sessions. Nine database routines stopped there with "function digest(...) does not exist"; they now use PostgreSQL's built-in `sha256()`, which gives the same hashes (migration 2214). Installations in `public` were not affected.
