---
"@opengeni/worker-bundle": patch
---

A finished child chat now reports its result to the chat that started it as soon as its own commands have ended. Before, the result could wait up to a few minutes while the child cleaned up credentials on a sandbox that no longer answered. When Opengeni compute has no room to wake a sandbox, it now says so at the end of the wait, so the turn waits for room at once. Before, it answered that the sandbox was unavailable: the wake was asked several more times, and the turn could be recorded as failing to reach the sandbox.
