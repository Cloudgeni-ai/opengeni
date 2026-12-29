---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

A message sent with a personal key or connected agent that is limited to selected workspaces no longer uses the chat's full access, and neither does the work that follows from it, such as goals, calls, schedules it makes or edits, events it sends, and messages to other chats. Answering a question or deciding an approval with one limits the rest of that turn. Signed-in people and credentials for every workspace are unchanged.
