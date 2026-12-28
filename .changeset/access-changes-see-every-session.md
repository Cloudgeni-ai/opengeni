---
"@opengeni/db": patch
---

Suspending, offboarding or removing a member, leaving an organization, deleting an account and changing who can use a Connected Machine now also stop work in private chats and in chats started from an app when the database owner does not bypass row security. Before, those chats were skipped without an error: their running turns went on, and queued work, schedules, goals and calls stayed active. On the same databases, a suspended or removed person's running turn can no longer write to its workspace (migration 2121). Databases whose owner has BYPASSRLS were not affected.
