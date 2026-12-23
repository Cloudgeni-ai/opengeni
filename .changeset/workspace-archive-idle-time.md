---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/sdk": minor
---

Each workspace can choose how long a chat may be idle before it is archived automatically (Settings > General > Chats, or `sessionArchiveIdleDays` in the workspace settings), up to the deployment's new maximum `OPENGENI_SESSION_ARCHIVE_MAX_IDLE_DAYS` (Helm `sessionArchive.maxIdleDays`). Without a maximum, workspaces can only choose a shorter time than the deployment's standard, and a workspace that chooses nothing keeps the standard (migration 2156). `clientConfig.sessionArchive` also reports `maxIdleDays`, and `previewSessionArchive` counts the chats a shorter time would archive soon.

"Keep this chat active" is now "Never archive automatically". It is next to Archive in the chat's menus and in the command menu, and a chat that has it on shows a small icon beside its title. Archiving such a chat yourself now takes one step, and Undo brings the mark back; API callers confirm it with `confirmKeepLive`.
