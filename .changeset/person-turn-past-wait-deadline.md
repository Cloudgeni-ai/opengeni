---
"@opengeni/db": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/api-router": patch
---

A `wait_for_input` deadline that fires after a person's message was answered no longer tells the agent that nothing newer arrived. The `session_wait_timeout` input then says when the person wrote, when the answer turn finished, not to repeat that answer, and to recheck only what the wait was for; its payload carries `answeredPerson` (`turnId`, `messageAt`, `finishedAt`). Without such a turn the input is unchanged. The wait itself still stays held through a person's turn, so the deadline still wakes the agent once to recheck. The `wait_for_input` description now says so.
