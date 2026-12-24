---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
---

Machine terminals and desktops renew their stream token on the open connection, without a reconnect. `renewViewerStreams` returns new tokens for the streams a viewer has open, after the same access check as opening them. A client that renews says so with `renewsStreamTokens` when it attaches, and the relay then ends a connection whose token was not renewed. Clients that do not send it keep today's behaviour. The terminal and the desktop renew separately, so one that is refused does not end the other. Reconnect on a machine's desktop now also calls `DesktopViewer`'s `onWarm`, so the host attaches again when the stream has ended.
