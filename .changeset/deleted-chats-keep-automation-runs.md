---
"@opengeni/db": patch
---

A chat an automation run started can be deleted again. Every such chat is named by its run in the automation's history, and that link refused the delete (the API answered 409 and asked to archive the chat instead), even long after the run had finished. Deleting a chat now detaches its finished runs (succeeded, failed or skipped): they stay in the automation's history and counts without a chat to open, like a run that never started one. Migration 1994 adds a second foreign key on `scheduled_task_runs.session_id` with `ON DELETE SET NULL`, so this holds for every path that deletes a chat, and lets the run fence accept exactly that change (the deleted chat's id becomes NULL on a finished run, nothing else); 1995 validates the key. A chat whose run is still queued or dispatched is not deleted: `deleteSessionTreeIfQuiescent` reports it as `active_sessions`, as for any chat still at work, instead of `externally_referenced`.
