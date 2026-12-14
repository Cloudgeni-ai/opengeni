---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

An old timer can no longer start a new run after a schedule moves, pauses or switches to manual. Saving a schedule now leaves a durable retry if the API stops before installing the timer. Runs already accepted keep their original execution.
