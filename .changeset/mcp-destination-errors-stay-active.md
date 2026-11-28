---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"opengeni-web": patch
---

A connector whose address could not be found or was not allowed no longer stops working until someone reconnects it. Its account stays connected, every later turn tries the address again, and the saved note clears by itself once the address answers. Accounts an earlier release had marked failed for this reason are connected again.
