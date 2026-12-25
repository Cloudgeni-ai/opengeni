---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A chat no longer shows "Not saved to Skills", "Not saved to workspace instructions" or "Not saved to Knowledge" when an agent tried a change it isn't permitted to make: the person could do nothing about it there. The agent still gets the reason, and tells the person when they asked for the change. The notice stays when Agent learning is off, with the way to the setting. Notices already in older chats disappear too.
