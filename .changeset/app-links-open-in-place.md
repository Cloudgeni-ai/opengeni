---
"@opengeni/sdk": patch
"@opengeni/react": patch
---

Links to Opengeni's workspace pages and chats open where the person already is, in the web app and in the desktop and mobile apps that show it.

- In an app (Site), a plain click on such a link on the app's own origin, or on a `session:`/`meeting:` link, opens the page in place instead of a new browser tab.
- A plain click on such a link in a chat message does the same.
- The Site only asks. The page acts on a message from that frame alone, and only for a click in it: the frame has focus, or it is the page's only frame and the page itself saw no input.
- One click opens at most one page in place. A refused link opens in a new tab as before.
- Pages outside a workspace (sign-in, consent, passkey), other origins and `//host` paths are never opened this way.
- ⌘/Ctrl/Shift/middle clicks and every other link keep their browser handling, and `@opengeni/react` embeds keep today's behaviour.
- `@opengeni/sdk/app-links` adds `workspacePagePath`, the shared rule for which links open in place.
