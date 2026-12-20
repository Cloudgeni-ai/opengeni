---
"@opengeni/runtime": patch
---

Wait for a compute sandbox's confirmed remote disk fetch before treating its agent as offline. Concurrent operations share the wake and start only once the agent answers.
