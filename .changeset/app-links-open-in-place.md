---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/desktop": patch
---

Links to Opengeni's workspace pages and chats open where the person already is. In the Opengeni web app, a plain click in an app (Site) on such a link on the app's own origin, or on a `session:`/`meeting:` link, opens the page in place instead of a new browser tab, and so does a plain click on one in a chat message. The Site only asks: the page acts on a message from that frame alone, while the frame has the focus and user activation of a click in it. Pages outside a workspace (sign-in, consent, passkey), other origins and `//host` paths are never opened this way. ⌘/Ctrl/Shift/middle clicks and every other link keep their browser handling, and `@opengeni/react` embeds keep today's behaviour. In the desktop app, a new window for one of the account's workspace pages or chats opens in the app's window instead of the external browser. `@opengeni/sdk/app-links` adds `workspacePagePath`, the shared rule for which links open in place.
