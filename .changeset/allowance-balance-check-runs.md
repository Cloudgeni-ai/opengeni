---
"@opengeni/db": patch
---

The hourly check of allowance balances against the credit ledger now runs: the runtime role may call it, and the control workers export its gauges. Upgrade from a release that already contains the check (migration 2148); an older one refuses to start once the grant is in place.
