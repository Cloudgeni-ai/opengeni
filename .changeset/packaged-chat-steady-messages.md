---
"@opengeni/react": patch
---

The packaged `SessionConversation` no longer redraws earlier messages each time someone types in the composer or a new message arrives. When the host page renders again, they are redrawn only if the host supplies something shown in messages, such as its own renderers, link resolver or `computerConnection`.
