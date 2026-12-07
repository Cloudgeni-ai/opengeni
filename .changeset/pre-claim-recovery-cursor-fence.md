---
"@opengeni/db": patch
---

Recovering a chat whose work failed before its turn was claimed no longer requires the event append to have rewritten `sessions.last_sequence`. The recovery update fenced on that wide compatibility column having been advanced by the event trigger in the same transaction. The session row is already locked and the recovery event is sequenced against the event cursor, so the predicate only tied recovery to a projection write that event appends are about to stop making.
