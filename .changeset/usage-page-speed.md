---
"@opengeni/db": patch
---

Load the Usage page's Spend and Activity views faster on busy workspaces: recent calls look up each call's charge through the ledger's source index, charged amounts are matched to their calls through the calls' unique index and summed per bucket, recent calls and Activity read private chat visibility once instead of per row, two credit ledger row policies no longer run a per-row check the tenant policy already answers (where the table owner does not bypass row security), and the current and previous periods are read at the same time. Amounts, rows, visibility and response shapes are unchanged.
