---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
"@opengeni/worker-bundle": minor
---

A decision card (still behind `decisionCardsEnabled`, off by default) can say what its agent goes on with when nobody answers, and from when (`content.assume`). Then it closes in the new state `assumed`, `card.assumed` says what the agent went with, and the agent is woken. The person can still answer it, and the answer reaches the agent as a correction. An agent can also close a card itself with what it went on with, or take it back with a reason, `card.withdrawnBecause`. Adds migration 2233.
