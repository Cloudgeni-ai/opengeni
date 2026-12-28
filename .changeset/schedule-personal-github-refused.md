---
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

A schedule that uses its owner's own GitHub account is refused with a clear reason and paused when that account is disconnected or no longer covers what the schedule uses. Before, every occurrence failed after several attempts, the schedule stayed active and its owner wasn't told why.
