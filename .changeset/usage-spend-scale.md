---
"@opengeni/db": patch
---

Spend on the Usage page reads a year of a busy workspace, grouped or filtered by root chat too, from pre-summed monthly and daily rows instead of one row per day and kind of chat or one row per chat, in one pass that returns the groups, the chart and the filter lists together. Only workspaces with enough usage to need them keep these extra rows; smaller workspaces read their daily rows as before, so they store nothing extra. A workspace that grows large keeps reading its daily rows while its extra rows are built, and a read that overlaps a background update no longer misses the amounts that update moves. When the project, agent or visibility of a root chat with a large tree changes, its tree moves at once. One slow workspace no longer holds up the others' background updates, and charge writes in one busy workspace no longer queue behind the account's ledger totals. Amounts, rows, visibility and response shapes are unchanged.
