---
"@opengeni/db": patch
---

PostgreSQL now refreshes its statistics for chat events after 1% of the rows have changed instead of 10%. On a large deployment, chats in a workspace that has just become busy no longer stay slow for days because the statistics don't know the workspace.
