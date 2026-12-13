---
"@opengeni/db": patch
---

Recording a charge in a workspace with a usage allowance no longer waits for the workspace's other charges to update its allowance. The charge appends one row to a queue; the worker folds the queue into the allowance counters every second, and allowance checks and the usage view add the rows not folded yet, so usage, the included and bought-credit split, credit expiry order and video refunds give the same results as before, and admission is exact against committed charges. An allowance check no longer waits for a charge that is still committing, so it can admit past the limit by the charges committing at that moment, as it already could for separate requests admitted together. Charges of one account still take the account's credit lock.
