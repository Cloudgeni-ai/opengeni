---
"@opengeni/react": minor
"@opengeni/react-native": minor
---

A message can carry its own hidden model context. The composer's `send`, `sendToQueue`, `sendAlternate` and `steer` accept `(text, { modelContext })` (`ComposerSendOptions`): the context goes with that message only, in place of `sendExtras.modelContext`, and is frozen into it like the composer's extras, so a retry sends the same bytes. It wins over `prepareModelContext`, which is not called for that message. The draft and the host's `sendExtras` are not changed, and a send without options is exactly as before. Host components drawn inside a conversation get the same send from `useConversationSend()` (`undefined` while the chat can't take a message); `SessionConversation` and `NativeSessionScreen` provide it, and a custom `MessageTimeline` can wrap itself in `ConversationSendProvider`.
