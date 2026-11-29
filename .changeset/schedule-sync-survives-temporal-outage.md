---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Creating or editing a scheduled task no longer fails and undoes the saved task when Temporal is briefly unreachable (for example while its frontend restarts). The saved task stands, a durable reconciliation is queued, and the lifecycle pump installs the Temporal schedule as soon as Temporal answers again. Temporal errors that are not about reachability still undo the write as before, and every sync failure now carries a reason (`scheduler_unavailable`, `scheduler_error` or `storage_error`).
