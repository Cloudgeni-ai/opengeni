---
"@opengeni/db": patch
---

Load the Usage page's Spend and Activity views faster on busy workspaces: recent calls look up each call's charge through the ledger's source index, charged amounts are matched to their calls through the calls' unique index and summed per bucket, two credit ledger row policies no longer run a per-row check the tenant policy already answers, Activity reads private chat visibility once, and the current and previous periods are read at the same time. Amounts, rows, visibility and response shapes are unchanged.
