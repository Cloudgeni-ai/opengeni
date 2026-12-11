---
"@opengeni/db": patch
---

A phone push for a finished reply now waits about 10 seconds and points at the answer itself, so a reply someone is already reading on any device sends no push (`nativePushReplyRead`). The held push wakes the dispatcher when it comes due.
