---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Following a quiet background command on a connected machine costs the same however long it has run. Each check on it now receives what the command did since the last check, instead of every "still alive" tick since it began.
