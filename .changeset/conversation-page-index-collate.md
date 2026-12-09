---
"@opengeni/db": patch
---

Reads of one specific event type keep using their type index. The conversation page index from migration 1944 compared `type` with a plain `NOT IN`, which any single-type read also satisfies, so the planner could walk it by sequence instead (for example the effective model-policy lookup). Migration 1947 builds `session_events_conversation_page_v2_idx` concurrently with the predicate under `COLLATE "C"`, which only the conversation page spells, and migration 1948 drops the old index. Pages return the same rows.
