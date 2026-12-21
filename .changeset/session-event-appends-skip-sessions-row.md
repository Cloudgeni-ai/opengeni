---
"@opengeni/db": patch
---

Stop rewriting the wide sessions row on every event append. Migration 2091 drops the old `sessions.last_sequence` projection and its guard triggers. The SQL routines that still allocated event sequences from it now allocate from the event cursor, and session-list activity hints now come from the cursor. A semantic event now writes only the event row and its cursor row, with no non-HOT sessions update, index fan-out or row triggers.
