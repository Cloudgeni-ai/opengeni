---
"@opengeni/db": patch
---

Spend on the Usage page uses monthly sums to speed up long date ranges filtered by project, person, agent or schedule. Background maintenance closes finished months in batches, even for inactive workspaces. Until a batch series finishes, reads use daily rows for those months. When grouping by root chat, Spend can rank chats from their all-time sums instead of daily sums. "Data through" now matches the per-chat read after a chat is made private or moved.

Automatic builds and month closes start once the release that grants maintenance access is installed. Each workspace with Spend's pre-summed levels gets a one-time build in small steps. Meanwhile filtered reads use the daily rows and unfiltered reads keep the pre-summed levels, with the same results. The new tables and indexes take about 1.1–1.4 GB for 2 million chats, about 10% more than Spend's existing tables (the root chat sums' window index is a bit under half of the root chat sums). Amounts, rows, visibility and response shapes are unchanged.
