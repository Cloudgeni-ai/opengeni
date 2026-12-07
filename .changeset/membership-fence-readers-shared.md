---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/observability": patch
---

Creating a private (Only me) or Site chat no longer makes an organization's other requests wait. Creating one, and the per-minute credit alert check, held the organization's membership lock exclusively, so each one queued every other chat creation and every authenticated request from the organization's product users behind it. They now hold it shared, like every other reader of membership; suspending, offboarding, role changes and the Only me setting still hold it exclusively, so every check stays ordered against them. Migration 1874 moves the two database steps of a create that take the same lock (the private-create capability check and the Site conversation trigger) to shared as well, so a create never asks to upgrade it. A chat created by a product's end user still reauthorizes that user under the lock held exclusively, so such a create takes it exclusively up front, before any workspace or chat lock, instead of holding it shared and upgrading (two such creates would otherwise deadlock). Database transaction and savepoint spans now also summarize the statements they ran (count, summed time, the slowest statement's shape and time, and the wait before the first statement), so a slow request still shows where its database time went after its span budget is spent.
