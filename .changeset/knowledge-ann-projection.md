---
"@opengeni/db": patch
---

Migration 2113 adds `knowledge_ann_v1`, the projection a later approximate (HNSW) index over Knowledge vectors will use: a `text-embedding-3-large` or `text-embedding-3-small` vector of at least 1,024 dimensions maps to its first 1,024, normalized, as `halfvec(1024)`, and every other row to `NULL`. Nothing calls it yet, so no search result changes. The migration runner accepts a new `-- opengeni:requires-extension <name>>=<version>` line in a rolling migration's leading comments: until the database has that extension version, the file stays unapplied (listed in the new optional `waitingForExtension` field of the phase receipt and of `planMigrations`), and the first run after an upgrade applies it. Migration 2113 requires pgvector 0.8.0, so a self-hosted database on an older pgvector upgrades without it and keeps exact search.
