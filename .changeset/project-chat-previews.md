---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
---

Read the newest chats of up to 40 projects in one request with `view=project_chats` (SDK: `listProjectChats`), instead of one list request per project. Clients can tell when a server does not offer it and list each project as before.
