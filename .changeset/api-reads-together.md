---
"@opengeni/db": patch
---

Reads marked `sharedRead` start together with their transaction and answer without waiting for its COMMIT, and the reads of one API request share transactions.
