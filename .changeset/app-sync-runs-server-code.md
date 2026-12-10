---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/runtime": patch
---

A shared app data sync can run its own app's server code on the sync's schedule, with no chat. Set the sync's tool to `opengeni/app_server_run` with the request's `path` and `method` as arguments; each run is recorded as an app server run with trigger `sync`.
