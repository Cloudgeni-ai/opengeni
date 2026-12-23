---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

Edge-case dates and cursors get a clear answer instead of a server error. A one-time schedule outside the years 2000 to 2100, which the scheduler can't take, answers 422 and says why, as does a `since` or `publishedAt` outside the years 1 to 9999 on social posts. A very large cursor on an agent's revision list starts at the newest revision. The scheduled-task tools warn when a schedule's time has already passed. The automations panel keeps working for a stored time zone the browser doesn't know. A message whose file is no longer available to the chat now says what to do.
