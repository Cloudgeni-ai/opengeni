---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
---

An automation that continues a chat can now interrupt it: with Interrupt (`steersAnyTurn: true` beside `overlapPolicy: "steer"`), a run reaches the chat at its next step whoever started what it is doing, like an agent's steer. The work so far is kept and running tool calls finish. It needs permission to control the chat, checked when it is saved and for each run; a run that may not interrupt waits for the turn, and `steerOutcome` on the run says why. Existing automations and the default keep their behaviour.
