---
"@opengeni/db": patch
---

The column `session_history_items.item` is gone (migration 2291). The model history is stored once, in `item_ordered`. A release from before 2207 can't run against the database after this; migration 2290 refuses to run until one with 2207 has. The old copies stay on disk until the table is rewritten, for example with `pg_repack`. Last of three steps (docs/session-storage-lifecycle.md, "Model history stored once").
