---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
"@opengeni/runtime": patch
"@opengeni/sdk": minor
"@opengeni/worker-bundle": patch
---

When an agent records an answer to a decision card for someone, their Inbox lists it under "Answered for you" with the words it went by, and says so if they were looking at the card. "Take back" makes the card wait for them again and tells the card's own agent to stop. The answer stays on the card, marked, so no agent records it again. Removed from the queue before the agent read it, the message about it takes nothing back: the answer counts again. If something else stands on the card by then, the person hears what, and a refusal says why. `takeBackDecisionCardAnswer` in the SDK does the same.
