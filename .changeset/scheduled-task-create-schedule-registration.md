---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

Creating or editing a scheduled task no longer answers success when the scheduler refused its schedule. When Temporal refuses the schedule for a limit (`RESOURCE_EXHAUSTED`, for example a rate or schedule-count limit), the change is undone and the API answers a retryable `503 upstream_unavailable` that says nothing was saved (`details.code` `scheduled_task_scheduler_refused`); the MCP `scheduled_tasks_create` tool returns the same error. Other scheduler failures keep their `500` but now say whether the change was saved (`details.code` `scheduled_task_scheduler_error`, with `outcomeUnknown` when it could not be undone). A scheduler that is unreachable or times out is still not treated as a rejection: the task is kept and its schedule is registered once the scheduler answers. A new task's schedule registration is now saved together with the task, so a create whose request stops before registering the schedule (a lost answer or a stopped API process) is still registered by the scheduled-task lifecycle pump, with both Temporal and the Postgres orchestrator.
