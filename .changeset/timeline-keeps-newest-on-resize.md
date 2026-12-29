---
"@opengeni/react": patch
---

A chat that follows the newest message keeps following it while its width changes, for example when a side panel slides open. Before, longer lines wrapping could leave the reader well above the newest message, and new text was no longer followed. Someone who scrolls up is still left where they are, now also while the content gets shorter under them.
