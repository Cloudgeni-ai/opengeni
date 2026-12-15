---
"@opengeni/contracts": patch
"@opengeni/api-router": patch
---

A scheduled-task schedule with `daysOfMonth` (or `dayOfMonth`) is now refused with a 400 and a plain message. It used to be dropped, so the task ran every day. `null` or an empty list is still accepted. Request errors for a scheduled-task create now name the wrong field instead of "Invalid input".
