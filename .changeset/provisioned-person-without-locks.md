---
"@opengeni/db": patch
---

With local access, simultaneous requests no longer wait for each other while access is resolved. Every request locked the same person's Personal workspace and organization membership until its transaction ended; a person who is already set up is now checked without locks.
