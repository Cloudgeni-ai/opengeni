---
"@opengeni/db": patch
---

Resuming a workspace, or a chat with its sub-chats, now takes milliseconds in a workspace with many chats. The database looked for work chat by chat across the whole workspace, which could take minutes, and every message, Steer and settlement in the workspace waited for it. It now starts from the open work itself (migration 2203). A pause or resume based on an outdated view of the workspace answers `409 CONTROL_CHANGED` instead of a server error.
