---
"@opengeni/db": patch
---

Session writes maintain two fewer indexes. Migration 1862 drops `sessions_workspace_activity_revision_idx` and the 0503 attention index `session_events_meaningful_attention_idx`: every write to their tables kept them current, but no query reads them. The first includes `updated_at`, so every session update inserted into it and every vacuum of `sessions` scanned all of it.
