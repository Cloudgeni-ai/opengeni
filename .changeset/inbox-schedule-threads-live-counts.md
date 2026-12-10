---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": patch
"@opengeni/react-native": minor
"@opengeni/desktop": patch
---

The inbox counts the same everywhere and follows changes live. `GET /v1/inbox` adds `attention: { needsYou, updates }` (over items and notices; billing notices are not counted), items add `needsYou` and, for a schedule's current note, `thread` (how many earlier notes it replaced and the newest of them). The SDK exports `inboxAttention`, `inboxResponseAttention`, `inboxBadgeCount` and `inboxEntryNeedsYou` (also as `@opengeni/sdk/inbox-attention`), and the workspace live stream adds `workspace.inbox.changed`, sent to the inbox's owner whenever it changes and after a lost connection; the web app, the desktop app and the mobile app (while in front) re-read on it (`useNativeInbox` takes `liveWorkspaceId`, and its data carries `readStartedAt`, so the phone only clears notifications that reached it before the read). The web rail, the desktop Dock and the phone's badge count from the same shared rule and keep their meaning (the Dock counts what needs you; connection cards now count as needing you), and a timed or manual schedule's repeated notes collapse into one current note, and an unchanged repeat of the last unread alert sends no phone notification (a read or time-sensitive repeat still alerts). On iPhone a schedule keeps one notification; on Android the app clears a schedule's older notifications when it next reads the inbox. A late note from an older, overlapping run is kept under the newer one, silently; event-triggered runs stay separate alerts. Existing fields keep their meaning.
