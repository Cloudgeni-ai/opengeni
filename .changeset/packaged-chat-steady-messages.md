---
"@opengeni/react": patch
---

The packaged `SessionConversation` no longer redraws every message already on screen each time it renders, for example while someone types in the composer, when a new message arrives or when the host page renders again.
