---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Messages sent from the phone without a connection wait on the device and go out once each, in order, when the connection is back, also after the app restarts or while the chat is closed. `useComposer` gains an `offlineSendQueue` option (off by default, so the web composer behaves as before) and pending messages report why they wait in `waiting` (`"connection"` or `"earlier"`); `listPendingComposerSendTargets` and `subscribeComposerSends` let a host send for chats no screen has open. `useOpenGeniNativeSession` turns the queue on by default, `OpenGeniNativePendingSends` sends for closed chats, and the native timeline shows "Waiting for connection" or "Waiting to send" under such a message and Edit, Retry and Remove on a failed one. A `NativePersistenceAdapter` may now list its keys (`keys()`, implemented by `createHydratedPersistenceAdapter`).
