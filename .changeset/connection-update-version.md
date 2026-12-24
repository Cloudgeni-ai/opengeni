---
"@opengeni/api-router": patch
---

Updating a connection with an outdated `expectedVersion` is now refused with a 409 instead of overwriting the newer change.
