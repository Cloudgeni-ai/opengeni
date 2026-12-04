---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A background command stop that its compute sandbox's agent never answers no longer wakes that sandbox on every reconciliation pass. A stop may wake its sandbox within 15 minutes of being requested, or while the sandbox has a holder and runs anyway; otherwise it is sent without waking and leaves a sleeping sandbox asleep. When the sandbox wakes again, its pending stops become due at once, so the next pass delivers them while it runs. Previously a sandbox whose agent died with a command stopping on it was woken about every five minutes indefinitely.
