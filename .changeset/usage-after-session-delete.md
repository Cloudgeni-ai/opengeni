---
"@opengeni/db": patch
---

Usage from a model call that settles after its chat was deleted is now recorded and charged, instead of being refused.

- Deleting a chat records each deleted session's root and audience (visibility, private owner and Site viewer) in a new `deleted_sessions` table, and each turn's funding origin and initiating person in `deleted_session_turns`, in the same transaction as the delete.
- Usage events and host-export roots accept a session and turn found there. Identities that never existed in the workspace are still refused.
- A late charge is billed under its turn's recorded origin and initiator, so API work still never spends plan credit. This includes a response's hosted searches.
- Usage rows of a deleted private chat or Site conversation stay visible only to its recorded audience.
- A deleted session's id cannot be reused: a create with that requested id is refused as an id in use.
- The records are removed with their workspace.
