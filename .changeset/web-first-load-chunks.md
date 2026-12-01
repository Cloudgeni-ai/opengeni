---
"@opengeni/react": patch
---

The web app loads faster: icons get their own chunk, so the sign-in page loads about half the JavaScript (1.28 MB to 0.67 MB transferred), and a workspace starts loading its shell, page and chat code together instead of one after another, then fetches the chat's code in the background so opening a chat from the list doesn't wait for it. The build now fails when the sign-in page, the new-chat page or a directly opened chat would load more code than they use. Opening a chat from a link reads the inbox once instead of twice, and the session header reads the chat's last started turn and its model account once instead of twice, including for chats served through a subscription account.
