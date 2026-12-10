---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
"@opengeni/desktop": patch
---

Inbox badge numbers count only what waits on you: questions, approvals, paused goals and connection cards, read or not, so opening the Inbox no longer lowers them. This applies to the web rail, the desktop Dock, the phone's tab bar and its app icon. Unread notes, replies and notices show as a dot on the Inbox in the web rail and the phone's tab bar, with no number. A hidden Inbox entry in the web rail comes back only when something waits on you. `inboxBadgeCount` now returns the needs-you count. The SDK adds `inboxHasUpdates`, `@opengeni/react` replaces `inboxAttentionCount` with `inboxRailBadge` (`{ count, updates }`), and `@opengeni/react-native` adds `nativeInboxHasUpdates`. Which items send a notification is unchanged.
