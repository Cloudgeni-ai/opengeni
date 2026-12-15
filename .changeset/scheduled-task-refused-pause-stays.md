---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/react": patch
---

Pausing a scheduled task now always sticks. When the scheduler refuses the pause for a limit (Temporal `RESOURCE_EXHAUSTED`), the task stays paused and the pause succeeds, and its schedule is updated once the scheduler allows it; scheduled runs already check that the task is active, so nothing runs in the meantime. This holds for pauses by the owner, an admin and the MCP tools, with Temporal and the Postgres orchestrator. A scheduler error other than a refusal or an outage (`scheduled_task_scheduler_error`) is no longer marked `retryable`. In the web app, a failed request that may still have saved (`outcomeUnknown`) says it may have gone through and to reload and check before trying again, a `503` shows the server's own sentence when it has one, and the automation form no longer says it couldn't save when the change may have been saved.
