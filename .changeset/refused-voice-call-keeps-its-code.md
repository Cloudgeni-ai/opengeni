---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
---

A voice call refused because a usage allowance is used up now gives `failureCode: "allowance_exhausted"` on every try, so an embedding product can show it in its own words. Before, only the call that was running when the limit was reached did; the next try showed the server's English text. The snapshot's `refusal` and the heartbeat's `stop` also carry `scope` and `resetsAt`. The reason a voice model in the list can't be used is shown in the host's words when the host supplies them.
