---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A chat with many child chats keeps working while they finish. Each child used to lock the parent chat for its whole turn end, so the parent's own calls waited for all of them; now a child holds the parent only for the short moment that hands its result over, and at most one hand-over stands in the way at a time.
