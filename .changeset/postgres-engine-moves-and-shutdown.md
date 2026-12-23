---
"@opengeni/orchestrator": patch
"@opengeni/api-router": patch
---

Moving chats to the Postgres engine keeps going when some of them are still running or fail, and asks a running chat again if the first request was lost. A control worker that is shutting down keeps its chats until their current step has ended. A sandbox environment verification that died with its worker can be started again.
