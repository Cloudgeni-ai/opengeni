---
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/react": patch
---

An automation shared with the workspace that continues an Only me chat of its owner now runs on the owner's private events (such as their Only me meetings) in that chat, as the run's dispatch already allowed, instead of skipping them when it claims them. When an automation whose chat is shared leaves its owner's private events out, the owner now gets one notice on its chat per streak, naming no event and saying how to include them, instead of only a skipped run in its history.
