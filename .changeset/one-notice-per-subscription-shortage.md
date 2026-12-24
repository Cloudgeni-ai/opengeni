---
"@opengeni/db": patch
"@opengeni/subscriptions": patch
---

When subscription accounts are about to run out, a person gets one notice and one phone push per shortage instead of one for each pool of accounts. Workspaces that share some of the same accounts and run low at the same time are told together: the notice names the workspaces the reader is in, counts the others and gives the first time any of them runs out. A workspace that runs out later brings the notice back as unread, without another push. The check takes the organizations in batches, so many of them, or one slow one, no longer keep everyone from being told (migration 2225).
