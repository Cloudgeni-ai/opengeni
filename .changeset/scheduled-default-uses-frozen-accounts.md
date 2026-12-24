---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A scheduled or event-driven run that names no model no longer lands on a subscription account it isn't allowed to use. Its default is now chosen only among the accounts the automation was saved with, so it moves on to the next model that can run instead of failing at once.
