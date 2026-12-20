---
"@opengeni/db": patch
"@opengeni/orchestrator": patch
---

Every session event writer now takes its next sequence from the session's event cursor and no longer writes the old `sessions.last_sequence` projection itself. Writers that only appended events stop issuing a separate update of the wide session row, and raw event appends never touch it. The orchestrator's Temporal migration sweep reads a session's activity from its event cursor, like the session lists. This is the expand step for removing the per-event session row write; the event cursor trigger still keeps the projection for the previous release until the follow-up contract migration drops it.
