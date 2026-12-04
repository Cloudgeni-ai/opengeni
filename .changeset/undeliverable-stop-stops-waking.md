---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A background command stop that its compute sandbox's agent never answers no longer wakes that sandbox on every reconciliation pass. A stop may wake its sandbox only within 15 minutes of being requested; after that it is delivered without waking, so it reaches the agent whenever the sandbox runs for another reason and otherwise leaves the sandbox asleep. Previously a sandbox whose agent died with a command stopping on it was woken about every five minutes indefinitely.
