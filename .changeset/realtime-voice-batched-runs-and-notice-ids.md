---
"@opengeni/core": patch
"@opengeni/db": patch
---

Several voice requests that reach the server in one sync are each checked against the monthly agent run limit, as typed messages are, so a batch can no longer pass the limit with one check. A live call's wait notices are found only among the notices the server wrote: an entry the call's own client sent with the same id is skipped, so it can no longer hide a notice from the voice or make the call's later syncs fail.
