---
"@opengeni/db": patch
---

Migration 2307 builds `knowledge_entry_vectors_ann`, an HNSW index over `knowledge_ann_v1` (`halfvec_cosine_ops`, `m` 16, `ef_construction` 64), concurrently and after the release. Nothing reads it yet, so no search result changes; it needs pgvector 0.8.0 like the projection migration. For a concurrent-index statement the migration runner now appends the vector extension's schema to the search path when the extension is off the path, and accepts an optional `maintenance-work-mem=<n>kB|MB|GB` on the `-- opengeni:concurrent-index` directive for that build; it restores both settings before the next file.
