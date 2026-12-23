---
"@opengeni/db": patch
---

Allowance balances are checked against the credit ledger. A control worker recomputes every workspace's balance once an hour from the ledger rows since the last check and reports any that are wrong, and the age of the oldest usage not counted yet and the duration of each counting pass are exported too, with alerts on all of them. The check never changes a balance. It starts once a later release grants it to the runtime role; until then only the pass duration is exported.
