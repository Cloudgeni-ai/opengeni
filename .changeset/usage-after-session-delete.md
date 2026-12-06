---
"@opengeni/db": patch
---

Usage from a model call that settles after its chat was deleted is now recorded and charged, instead of being refused.

- Deleting a chat records each deleted session's workspace, root and visibility in a new `deleted_sessions` table, in the same transaction as the delete.
- Usage events and host-export roots accept a session found there. Identities that never existed in the workspace are still refused.
- Usage rows of a deleted private chat stay visible only to its recorded audience. The records are removed with their workspace.
