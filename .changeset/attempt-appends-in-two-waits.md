---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Store a turn's timeline events in two waits on the database: the attempt's fence leaves with BEGIN and the events with COMMIT
