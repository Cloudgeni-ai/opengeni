---
"@opengeni/db": patch
---

Removing, suspending or offboarding a member no longer deadlocks with a voice call that member has in someone else's chat. Changing who can use a Connected Machine, and removing one, no longer deadlock with a chat that is pointed at the machine at the same moment, and removing one no longer deadlocks with a visibility change of a chat in another workspace. These commands now lock the chats before the call or the machine, as every other writer does (migration 2122).
