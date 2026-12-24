---
"@opengeni/db": patch
---

Every reader of the model history uses `session_history_items.item_ordered`, also inside the database: forking a chat, the tool call ID of a row and the check on invalidated provider data (migration 2207). Nothing reads the jsonb copy in `item` any more. Writes are unchanged, so the copy is still filled and the previous release keeps working. This is the first of three steps toward storing the model history once (docs/session-storage-lifecycle.md, "Model history stored once").
