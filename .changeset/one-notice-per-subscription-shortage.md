---
"@opengeni/db": patch
"@opengeni/subscriptions": patch
---

When subscription accounts are about to run out, a person gets one notice and one phone push per shortage instead of one for each pool of accounts. Workspaces that share some of the same accounts and run low at the same time are told together: the notice names the workspaces the reader is in, counts the others and gives the first time any of them runs out (migration 2225).
