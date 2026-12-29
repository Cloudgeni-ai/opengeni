---
"@opengeni/db": patch
---

A model response's token count writes only its own column of the session instead of an entry in every index. The usage sweep at the end of a session's work reads only the events since everything was last found settled (`session_event_cursors.usage_settled_sequence`, migration 2114) instead of the last 24 hours.
