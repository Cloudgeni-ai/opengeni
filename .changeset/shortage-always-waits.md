---
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

A turn that finds no subscription capacity now always waits for it. Before, a turn could fail instead when one of its sub-agents was still stopping, or when four accounts had run out while it worked. The limit on failing accounts now counts from the model's latest answer instead of over the whole turn. An attempt that ends without finishing its turn is no longer counted as a crashed worker: the turn is tried again after a short, growing pause, and fails with the new code `attempt_returned_exhausted` after ten such attempts in a row.
