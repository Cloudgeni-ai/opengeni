---
"@opengeni/api-router": patch
---

When the scheduler does not take an edit, pause or resume, `scheduled_tasks_update`, `scheduled_tasks_pause` and `scheduled_tasks_resume` answer with the same error envelope as `scheduled_tasks_create` (`{error: {code, message, retryable, details}}`, `details.code` `scheduled_task_<reason>`), saying the task was left as it was and whether trying again later can help, instead of the scheduler client's bare error message. A change kept while the scheduler is unreachable carries a receipt warning that it takes effect automatically and should not be repeated.
