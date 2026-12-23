---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/sdk": patch
"@opengeni/worker-bundle": patch
---

Turning your own machine off in a workspace now stops it in every chat there, including chats you had allowed one by one and work already under way (migration 2168). Before, those chats kept using it. The switch first says how many chats use the machine and how many are working on it right now. A chat that loses the machine says that it is turned off in this workspace, to people and to the agent. Turning the machine on again doesn't bring back what single chats were allowed; the owner allows a chat again with "Allow for this chat". `GET …/own-resources/reach` adds `chatsUsingIt` and a chat's machine access adds `turnedOffHere`. A message never turns the machine back on: while it is off, a `session` `personalResourceAttachment` only renews what the chat has, unless it says `explicitAllow: true`, which the app sends when someone presses Allow. An app from before this change can still allow a waiting message, but not a failed one, until the machine is turned on or the app is updated. Messages that were already waiting run once the chat is allowed or the machine is turned on. Logins and model plans work as before.
