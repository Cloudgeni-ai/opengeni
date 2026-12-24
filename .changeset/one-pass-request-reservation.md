---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Reserve a model request of a connected subscription in two waits on the database instead of six: every check leaves with the start of the transaction, every write with its commit
