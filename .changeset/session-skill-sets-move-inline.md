---
"@opengeni/db": patch
---

Sessions stop keeping an inline copy of their Skill folders.

- Writers store the folders only in the workspace's `session_skill_sets` row.
- Migration 1863 switches the scheduled-run identity fence and the meeting summary shape guard to the session's set; both accept rows written either way.
- Migrations 1864 and 1865 move existing inline copies to sets after the rollout, one session per transaction. Rewrite `sessions` afterwards to return the freed space to the operating system.
- Deploy only after the release with migration 1860 is the previous production release.
