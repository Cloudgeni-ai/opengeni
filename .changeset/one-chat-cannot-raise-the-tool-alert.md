---
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

One chat calling a tool in a loop no longer raises the alert that tools are failing, and an outage of a single tool server now raises its own alert, also when only a few chats use it. Calls a tool refused as designed, such as an app action nobody signed in can confirm, no longer count as failures.
