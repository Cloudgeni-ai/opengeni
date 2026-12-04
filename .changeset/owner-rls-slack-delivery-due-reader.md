---
"@opengeni/db": patch
---

Where the database's migration owner is subject to row security (not `BYPASSRLS`), chat answers are posted in their Slack threads again, and a scheduled-task lifecycle pump that starts or reconnects runs a schedule reconciliation hinted while it was not listening when it is due instead of at its idle cap. Migrations 1717-1721 let the Slack answer claim, the Slack open-thread check and the lifecycle branch of the due-time reader open their own capability for the duration of the call; under an owner that bypasses row security nothing changes. On such installs, answers that waited in still-open Slack threads are posted after the upgrade, possibly late.
