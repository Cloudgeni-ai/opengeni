---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

The notice about a failed schedule or automation now says what stopped the run, what to do about it, and that an event it was started by isn't tried again. It is also posted only once when several API processes run.
