---
"@opengeni/worker-bundle": patch
---

A reply is saved to the conversation in the same write that shows it. Before, a worker that stopped right after a reply was shown, before the reply reached the conversation, left a recovered turn that answered a second time. This applies to both the Temporal and the Postgres engine.
