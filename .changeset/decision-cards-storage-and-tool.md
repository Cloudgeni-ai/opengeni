---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/observability": patch
"@opengeni/react": patch
"@opengeni/sdk": minor
"@opengeni/worker-bundle": patch
---

Decision cards, behind the workspace setting `decisionCardsEnabled` (off by default). An agent posts what it needs from a person as a card with the new `decision_card` tool; the person reads one ordered stack across their workspaces (`client.listDecisionCards()`) and answers there. The answer is an ordinary message into the agent's chat, sent exactly once however often a device retries it. Adds migration 2143.
