---
"@opengeni/react": patch
"@opengeni/desktop": patch
---

Links to Opengeni's own pages open where the person already is. A page that calls `configureAppLinks({ open })` (the web app does) opens an app's (Site's) plain click on a link to the page's own origin, or on a `session:`/`meeting:` link, through `open` instead of a new browser tab; the frame only asks, and the page opens it only for that frame's own message while the click is still active, only on its own origin and never for `/api` or `/_og`. A plain click on a chat or workspace link to the same origin in a chat message opens in place too. ⌘/Ctrl/Shift/middle clicks and every other link keep their browser handling. In the desktop app, a new window for one of the account's own workspace pages or chats opens it in the app's window instead of the external browser.
