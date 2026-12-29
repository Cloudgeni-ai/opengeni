---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

On Android, a voice call no longer ends after about half a minute with another app open or the screen off. The app's timers now keep running during a call or a recording, so the call keeps telling the server that it is still going.
