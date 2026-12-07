---
"@opengeni/runtime": patch
---

A connect timeout to the internal API while a turn prepares its required first-party tools now keeps the same turn recovering until the API answers, as a refused connection already did, instead of failing the chat and pausing its goal.
