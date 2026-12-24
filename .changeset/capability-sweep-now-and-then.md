---
"@opengeni/db": patch
---

Checking whether a chat may use a subscription no longer gets slower while a backup runs. Each check also cleaned up after earlier checks and passed every row they had removed; with an hour-long database dump open, that was over 100,000 rows each time. Now about one check in 256 cleans up for all (migration 2204).
