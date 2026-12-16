---
"@opengeni/db": patch
---

Sessions no longer keep a second, inline copy of their Skill folders next to the workspace's Skill set (the contract step of migration 1860). Writing a session's folders now logs about 2 KB of write-ahead log instead of a compressed copy of the folders (about 700 KB for 1.5 MB of folders), and `sessions` stops growing by that copy for every session created. Migrations 2029 to 2033 move existing rows to their sets with a resumable batched backfill, clear the copy a previous release still writes during a rolling deploy, and keep the scheduled-run identity fence comparing the folders a chat carries. Run `VACUUM FULL` or `pg_repack` on `sessions` afterwards to return the freed space to the operating system.
