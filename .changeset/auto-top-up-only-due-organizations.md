---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Automatic top-up can check only the organizations that need it, so a low balance no longer waits longer as the number of organizations grows. It starts working once a later release grants the API access to the new list; until then every organization is checked in turn, as before. Installations whose runtime database role also owns the database functions use the list at once. Who is charged, and how much, does not change.
