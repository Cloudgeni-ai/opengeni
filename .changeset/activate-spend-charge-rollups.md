---
"@opengeni/db": patch
---

Control workers now fold queued Spend charges and backfill existing history after migration 2317. Spend continues to read the underlying data until each scope is ready. The database owner can pause and resume the fold for every worker version with `opengeni_insights_internal.set_spend_fold`; see "Emergency stop" in `docs/migrations-expand-contract.md`.
