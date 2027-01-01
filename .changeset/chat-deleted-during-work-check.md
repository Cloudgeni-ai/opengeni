---
"@opengeni/db": patch
---

Deleting a chat while the system checks whether it has work to do no longer logs an error and retries the check. The chat is treated as gone. A chat that still exists but has damaged data still fails loudly, as before.
