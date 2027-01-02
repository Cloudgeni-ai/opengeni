---
"@opengeni/worker-bundle": patch
---

When Cursor turns down one model on an account, the account's other models keep working. Before, a refused Opus request also held back Composer on the same account for a minute and cleared the account's usage reading.
