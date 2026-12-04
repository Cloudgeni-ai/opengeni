---
"@opengeni/db": patch
---

Sessions store their Skill folders once per workspace instead of a full copy per session.

- Migration 1743 adds `session_skill_sets`, keyed by the SHA-256 of the folders, and `sessions.skill_set_digest`. Sessions, children and repeated chats with the same folders share one row; a set leaves with the last session naming it, or with its workspace.
- Readers return exactly the same folders in the same order as before.
- This release still writes the inline copy for binaries that predate it; the next release stops writing it and moves existing rows in batches.
