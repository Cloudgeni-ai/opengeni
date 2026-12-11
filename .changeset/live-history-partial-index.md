---
"@opengeni/db": patch
---

Reads and writes of a session's live history name `active` as a bare column, never as a bound `active = $n`, so every plan can use the partial `session_history_items_active_idx`. Once a prepared statement switched to its generic plan, the bound form could not use that index and read every history row the session ever had. A turn start's context channel lookups, which hold the session's write fence, then took seconds to tens of seconds on long-lived sessions, and every write to that session waited for them. A plan test and a source guard keep the predicate in this form.
