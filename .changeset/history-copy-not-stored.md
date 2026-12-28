---
"@opengeni/db": patch
---

The jsonb copy of the model history in `session_history_items.item` is no longer stored (migration 2290). New rows hold only `item_ordered`, which every reader uses since 2207. Older rows keep their copy. A release from before 2207 can't run against the database after this. Second of three steps (docs/session-storage-lifecycle.md, "Model history stored once").
