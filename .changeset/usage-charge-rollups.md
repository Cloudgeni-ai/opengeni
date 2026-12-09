---
"@opengeni/db": patch
---

Spend on the Usage page answers fast over a month or longer on busy workspaces: charged amounts for complete hours come from hourly charge rollups plus the charges not folded into them yet, and day buckets read daily sums per kind of chat (its visibility, owner, project, agent and site audience) instead of one row per chat, so their cost no longer grows with the number of chats. Ledger, call and chat writes only append to queues and take no lock other writers wait on; the worker folds the queues and fills earlier usage online once a follow-up release grants it. Grouping or filtering by root chat still reads per chat. Recent calls with a provider, model, payer, schedule or root chat filter read only the calls that can match, and the usage series and hidden-row sums no longer rescan or spill rows. Amounts, rows, visibility and response shapes are unchanged; after a chat is hidden or deleted, "data through" can show a later time than before.
