---
"@opengeni/db": patch
---

Spend on the Usage page reads a year of a busy workspace filtered by project, person, agent or schedule, alone or with a grouping, from monthly sums per kind of chat instead of one row per day. Grouped by root chat, a window ranks root chats from their all-time sums when that costs less than their daily sums, and always when filtered by projects, agents or people. "Data through" now matches the per-chat read exactly after a chat is made private or moved.

After the update, the background maintenance builds the new monthly sums once for each workspace with Spend's pre-summed levels, in small steps; Spend reads the daily rows meanwhile, with the same results. The new tables take about 1.5–2 GB for 2 million chats, about 5% of such a database. Amounts, rows, visibility and response shapes are unchanged.
