---
"@opengeni/desktop": patch
---

The desktop app recovers from more failures by itself: a page that keeps crashing is reloaded with growing pauses, a failed update check is retried, one account that can't be reached no longer stops the others' notifications, signing out or quitting no longer waits forever for a server, and a full disk no longer breaks navigation or signing out.
