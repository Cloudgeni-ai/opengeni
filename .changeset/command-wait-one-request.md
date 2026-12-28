---
"@opengeni/runtime": patch
---

Waiting for a background command of the turn's own sandbox holds one API request for the whole wait instead of a new one every second.
