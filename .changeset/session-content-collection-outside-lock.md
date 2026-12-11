---
"@opengeni/db": patch
---

The session content collector no longer holds a session's content lock while it reads the session's references. Migration 1988 splits `collect_session_content_garbage_v1` (same signature and grants) into two steps. First, without the lock and in one statement, it lists the unreferenced blobs older than ten minutes (up to the batch) and the row version of every model-context snapshot and tool catalog row it judged them by. Then, only when there are candidates, it takes the lock exclusively (only if it is free, as before) and deletes the candidates that no row changed since then names. A writer that referred to a candidate in between keeps it. On a long session, reading the references took seconds under the lock, and every blob writer and snapshot reader of the session waited for it. Now the lock is held for about as long as one batch's delete, and a session with nothing to collect never takes it and is recorded as collected.
