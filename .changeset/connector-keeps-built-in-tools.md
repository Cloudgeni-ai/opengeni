---
"@opengeni/config": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/react": patch
---

Adding or removing a connector in a chat no longer changes the chat's built-in tools, and a chat that follows the defaults for them keeps following. New chats also store the tools a workspace's saved list gives them today when it holds older tool names.
