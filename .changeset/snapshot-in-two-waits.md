---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Store the snapshot of a model request in two waits on the database: what it checks leaves with BEGIN, the contents the chat does not hold yet and the snapshot with COMMIT
