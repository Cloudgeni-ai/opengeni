---
"@opengeni/db": patch
---

Charges in a workspace with a usage allowance no longer wait for each other. Recording a debit or unbilled usage appends one row to a queue instead of locking the workspace's allowance; the worker folds the queue into the allowance counters every second, and allowance checks and the usage view add the rows not folded yet, so admission, usage, the included and bought-credit split, credit expiry order and video refunds give the same results as before.
