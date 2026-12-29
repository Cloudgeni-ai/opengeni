---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Requests that can never succeed no longer answer a server error: an app file or app webhook of a deleted workspace is a 404, a Slack request that isn't valid UTF-8 is a 400, and HEAD on a session, its events, goal, composer draft or queue is a 405 that names the supported methods.
