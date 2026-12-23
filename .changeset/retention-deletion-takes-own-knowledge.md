---
"@opengeni/db": patch
---

Deletion after an organization's retention period now also takes what only the departed member could read, in every workspace: their Only me Knowledge, their own Skills with their history, their own instructions and their own learning settings (migration 2171). The preview counts them, and a deletion that leaves any of them is undone and reported like the rest. Shared Knowledge and Skills, colleagues' own, and shared chats that used them stay as they were. The read-only check in "Deletion after the retention period" (`docs/deployment.md`) now also shows what an earlier deletion left of these.
