---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
---

App server code invoked by a sync can use `env.syncRunId` to deduplicate retries. Each execution still has its own `env.runId`. Page requests and manual server calls are unchanged.
