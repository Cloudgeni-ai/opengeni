---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Allowing a Google account more access lets the action that waited for it go through. Before, once the account's sign-in had been refreshed, the approved action was dropped and the approval was used up.
