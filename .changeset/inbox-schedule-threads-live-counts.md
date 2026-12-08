---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": patch
"@opengeni/desktop": patch
---

The inbox counts the same everywhere and follows changes live. `GET /v1/inbox` adds `attention: { needsYou, updates }`, items add `needsYou` and, for a schedule's current note, `thread` (how many earlier notes it replaced and the newest of them). The SDK exports `inboxAttention`, `inboxResponseAttention`, `inboxBadgeCount` and `inboxEntryNeedsYou` (also as `@opengeni/sdk/inbox-attention`), and the workspace live stream adds `workspace.inbox.changed`, sent to the inbox's owner whenever it changes. The web rail, the desktop Dock and the phone's badge now count with one rule, and a schedule's repeated notes collapse into one current note with one phone notification. Existing fields keep their meaning.
