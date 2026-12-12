---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A turn recovered after its answer was committed no longer answers twice. When an attempt is interrupted (a Pause, a lost lease, a worker death or a database restart) after it committed its reply but before the turn settled, the next attempt settles the turn with that reply instead of calling the model again. A repeated final answer (a write retried after a lost commit acknowledgement, or a settlement copy) is no longer appended to the session a second time. This applies to both the Temporal and the Postgres engine.
