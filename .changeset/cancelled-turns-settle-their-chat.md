---
"@opengeni/db": patch
---

A chat no longer keeps showing work in its queue after a member is suspended, offboarded or removed from the workspace and all its waiting messages were cancelled. Its status now follows what is left, and open chats and lists show it at once (migration 2150). Before, such a chat stayed `queued` until its next message.
