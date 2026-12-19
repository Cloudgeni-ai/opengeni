---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
---

A voice call no longer picks up a request the person stopped. When the chat's last turn was stopped, the call's startup context ends with a short note saying so, after the replayed conversation. A GPT-Live delegation that carries no request (no relay text and nothing the caller said since the last one) no longer starts an agent turn: the bridge answers the voice silently that nothing was handed over. On OpenAI and Azure GPT-Live, a delegation that arrives before the caller has said anything waits briefly (up to 3 seconds) for the caller's words before it is passed on.
