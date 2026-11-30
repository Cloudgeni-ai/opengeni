---
"@opengeni/react": patch
---

The web app's sign-in page and new-chat page load much less JavaScript: icons get their own chunk, and the chat's shared code is no longer merged into chunks those pages need (sign-in drops from 1.21 MB to 0.59 MB gzip, new chat from 1.53 MB to 1.17 MB). The build now fails when the sign-in page or the new-chat page would load code they never use. Opening a chat from a link reads the inbox once instead of twice, and the session header reads the chat's last started turn and its model account once instead of twice.
