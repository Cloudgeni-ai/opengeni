---
"@opengeni/react": patch
---

The packaged `SessionConversation` no longer redraws earlier messages each time someone types in the composer or a new message arrives. When the host page renders again, they also stay as they are, unless the host supplies something used in messages (such as its own renderers, link resolver or `computerConnection`) or passes new callbacks each time.
