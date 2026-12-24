---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Deletion after an organization's retention period now also takes the departed member's Only me chats, meetings and other recordings, spreadsheets, presentations, documents and apps in shared workspaces, with the files and stored objects only they use (migration 2221). What somebody else could be using stays. The preview counts what goes by kind (`resources`) and what stays with the reason (`kept`), so run `bun run db:sweep-organization-retention` with `--dry-run` first. The deletion now works in short steps, so a member with thousands of chats does not hold one long transaction; if a chat still runs, the sweep takes the rest, reports `retention_content_in_use`, and the next run continues. Usage and billing records stay. A chat that had saved memories before Knowledge replaced them, which could not be deleted, now can be. See "Deletion after the retention period" in `docs/deployment.md`.
