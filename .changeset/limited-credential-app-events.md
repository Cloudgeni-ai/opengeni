---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

An automation started by app data that was written with a personal key or connected agent limited to selected workspaces no longer uses a chat's full access. That includes data written through app server code, data syncs and app webhooks such a credential starts, makes or changes, and work that such a data sync's tool call starts. Signed-in people, credentials for every workspace, and existing app webhooks and data syncs are unchanged.
