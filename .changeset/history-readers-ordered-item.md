---
"@opengeni/db": patch
---

Model history is read from `session_history_items.item_ordered` only. Migration 2085 moves `fork_session_content`, the `tool_call_id` trigger and the provider-artifact CHECK off the jsonb mirror `item`, and raw SQL readers (active-history shape counts and message flag, the footprint an append reports, the retained-artifact and compaction checkpoint probes, tool identities) decode `item_ordered::jsonb` once per row. Writes are unchanged, so the mirror is still filled and the previous release keeps working. The stored transcript starts at the latest row equal to the context-clear marker as a JSON value, found newest first along the position index, whatever the stored text's whitespace, key order or escapes. This is the first of three steps toward storing model history once (docs/session-storage-lifecycle.md, "Model history stored once").
