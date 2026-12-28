---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A Codex turn no longer waits for the provider's model list when every connected account named the turn's model within the last hour. The list is read again beside the turn.
