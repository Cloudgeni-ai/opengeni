---
"@opengeni/contracts": patch
"@opengeni/api-router": patch
---

A scheduled-task schedule with `daysOfMonth` (or `dayOfMonth`) that restricts the days is now refused with a 400 and a plain message. It used to be dropped, so the task ran every day. A value meaning every day (`null`, an empty list, `"*"`, or all of 1 to 31) is still accepted. Request errors for a scheduled-task create now name the wrong field instead of "Invalid input", and app package installs say why an automation or sync wasn't added.
