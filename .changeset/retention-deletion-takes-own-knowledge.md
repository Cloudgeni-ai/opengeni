---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Deletion after an organization's retention period now also takes, in every workspace, the departed member's Only me Knowledge, their own Skills with their history, their own instructions, their own learning settings, and their Only me files unless something else uses them (migration 2171). The preview counts them, and a deletion that leaves any of them is undone and reported like the rest. Shared Knowledge and Skills, colleagues' own, and shared chats that used them stay as they were; a Skill that one of the member's had replaced stays replaced and only loses the link to it. The read-only check in "Deletion after the retention period" (`docs/deployment.md`) now also shows what an earlier deletion left of these. When a database constraint stops a deletion, `bun run db:sweep-organization-retention` now names it.
