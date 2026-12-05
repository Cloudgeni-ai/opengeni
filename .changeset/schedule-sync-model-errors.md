---
"@opengeni/api-router": patch
---

When a scheduled task's schedule cannot be set up, `scheduled_tasks_create`, `scheduled_tasks_update`, `scheduled_tasks_pause` and `scheduled_tasks_resume` return a classified error (`<tool>_scheduler_unavailable` or `<tool>_scheduler_failed`) saying nothing was saved and whether repeating the call is safe, instead of the scheduler client's bare message such as "Failed to describe schedule". A write kept while the scheduler is briefly unreachable carries a receipt warning that it takes effect automatically and must not be repeated.
