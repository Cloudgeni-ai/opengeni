---
"@opengeni/browserd": patch
---

A managed browser on Windows no longer fails with "Current browser is unavailable" because its profile folder has a file ID too large for a JavaScript number, which most folders on an ordinary Windows disk have.
