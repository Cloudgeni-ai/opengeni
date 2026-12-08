---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
---

A connection card's button now says only what it does ("Connect", "Reconnect"), since the card's title already names the service; its accessible name keeps the full "Connect <name>".

Connection cards no longer flash a step that isn't needed, and a chat no longer says it is waiting on you after its connection is done. A card for a server the agent asked to add shows that server's connection card from the first paint when the server is already in the workspace, and a quiet "Checking connection…" while that isn't known yet, instead of "Review server" before turning Connected. A card that finds its setup already finished when it loads (finished in the system browser after the card closed, in another window or on another device) now settles its chat's wait, so the chat stops reading "Waiting on you". The capability continuation request takes an optional `alreadyDone` for this; the server settles only that chat, and only for the person the card asked.
