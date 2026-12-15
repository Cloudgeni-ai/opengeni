---
"@opengeni/react": minor
"@opengeni/react-native": minor
---

Let `useOpenGeniNativeSession` hosts supply `composerOptions.sendExtras` and observe `onSubmitted` so a selection travels with the exact message sent, including when delivery waits for a connection.

On web and native, supply `sendExtras.hostAttachmentId` to keep a refused selection with its message for Retry. Hosts can use this local ID to identify a pending or failed message after a restart and implement `restoreHostAttachment` for safe editing.

Native hosts can opt into `prepareModelContext` to collect an optional paragraph once at submission. The composer confirms the saved message before delivery and reuses its context on retry.
