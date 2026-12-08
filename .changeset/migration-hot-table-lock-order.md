---
"@opengeni/db": patch
---

Ordinary migrations no longer deadlock with live session writes or fail a release on a busy lock. Each lock wait is bounded at 300 ms and a file that timed out on a lock or lost a deadlock is rerun (the last attempt waits up to 5 s, as before); a file that sets its own `lock_timeout` keeps its single wait after a lock timeout. A final lock failure names the file, attempts and time spent. Migration 1890, which locked `sessions` for a foreign key before its `sessions` policies, now takes ACCESS EXCLUSIVE on `sessions` first. The online-safety check flags new migrations that upgrade a lock on a hot table (including through dropped foreign keys and indexes, dynamic SQL and row locks) or lengthen its lock timeout.
