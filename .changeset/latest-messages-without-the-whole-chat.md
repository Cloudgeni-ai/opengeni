---
"@opengeni/db": patch
---

Listing sessions with their last message looks up each session's newest message instead of reading all of its events, so long sessions no longer slow the list down.
