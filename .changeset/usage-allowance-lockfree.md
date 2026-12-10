---
"@opengeni/db": patch
---

Recording a charge in a workspace with a usage allowance no longer waits for the workspace's other charges to update its allowance. The charge appends one row to a queue; the worker folds the queue into the allowance counters every second, and allowance checks and the usage view add the rows not folded yet, so admission, usage, the included and bought-credit split, credit expiry order and video refunds give the same results as before. Charges of one account still take the account's credit lock.
