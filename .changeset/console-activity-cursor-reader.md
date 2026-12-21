---
"@opengeni/db": patch
---

Console now reads active session and end-user counts and the last activity time from the same event cursor as the session list, so they stay current when an event no longer updates the session row.
