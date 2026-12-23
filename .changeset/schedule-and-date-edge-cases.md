---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/orchestrator": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

Edge-case dates and cursors get a clear answer instead of a server error. On Temporal, a one-time schedule outside the years 2000 to 2100, which it can't take, answers 422 and says why; the Postgres scheduler still saves it. A `since` or `publishedAt` outside the years 1 to 9999 on social posts also answers 422. A very large cursor on an agent's revision list starts at the newest revision. The scheduled-task tools warn when a schedule has no run left. The automations panel keeps working for a stored time zone the browser doesn't know. A message whose file is no longer available to the chat now says what to do, and its failed turn records the code `file_unavailable`.
