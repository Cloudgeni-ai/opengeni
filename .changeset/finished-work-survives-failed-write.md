---
"@opengeni/db": patch
"@opengeni/orchestrator": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

Finished work stays finished when a database write fails. On the Postgres engine, a completed turn is no longer marked lost and a completed job is no longer failed or run again. An idle-chat archive attempt that stalled can no longer complete or discard the attempt that replaced it, a deleted recording no longer leaves audio in storage, and a document export is retried when storage can't be read back.
