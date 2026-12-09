---
"@opengeni/db": patch
---

Migration 1931 lists `pg_temp` last on the 27 owner routines that still pinned exactly `search_path=pg_catalog`, keeping their other settings, and gives any other owner routine whose pinned path still lacks `pg_temp` last a second pass. A runtime session's temporary objects can no longer stand in for names those routines look up. The migration is rolling from @opengeni/db 6.46.0 or later; an install upgrading from 6.45.1 or older should apply this release in a maintenance window. See "Owner routines and the caller's temporary schema" in docs/deployment.md.
