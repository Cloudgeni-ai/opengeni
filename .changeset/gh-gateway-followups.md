---
"@opengeni/runtime": minor
"@opengeni/core": minor
"@opengeni/api-router": patch
---

gh on a Connected Machine keeps acting as the person for as long as a command runs, such as `gh run watch`. The machine's gh proxy renews the command's pass at the new `POST /v1/github/personal/gateway/pass` route while the command runs; the gateway renews only a valid pass for an attempt and connection that are still current, so renewal ends with the chat turn that started the command. Renewed passes stay in the proxy's memory.

A `run_on` command carrying the person's Your GitHub to a machine whose connector has no gh proxy now runs with gh blocked, instead of letting gh use the machine's own login, and its result's `githubNote` says to update the connector. Commands without Your GitHub are unchanged.

The gh version check no longer fails a command closed when gh can't start or fails (a broken version manager shim, a `gh.ps1` the execution policy refuses): such a gh can't use the command's login, so the proxy starts and the command keeps its tokens. On Windows, the proxy's directory gets an owner-only access list and its sockets are created non-inheritable.

- `@opengeni/runtime`: Connected Machine sessions take `githubGatewayRequired`, and exec results report `ghWithoutProxy`.
- `@opengeni/core`: `RunOnResult.githubNote` and `GH_BLOCKED_ON_OLDER_CONNECTOR`.
