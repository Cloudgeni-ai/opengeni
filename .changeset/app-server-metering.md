---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/site-gateway": minor
---

App server code usage is now recorded per workspace and month: `server_run_ms` (wall-clock time the code may have run; a run refused or failed before the gateway ran its code adds nothing), `server_host_calls` and `server_outbound_bytes`. `GET /v1/workspaces/:workspaceId/site-platform-usage` reports them in a new optional `recorded` list (`{ meter, used }`), apart from `meters`, which is unchanged, so older clients show exactly what they did; workspace usage shows them in their own row, "Not charged" in shadow and credits mode. They have no allowance or price, are never charged or refused, and don't count toward the platform brake; who may run server code is unchanged. Migration 2087 adds the counters and keeps them in step when any writer, an older release's included, rolls a workspace's usage into a new month. The API no longer sends an app's code with every run: the gateway keeps the code of recent runs and answers 409 `code_required` for code it doesn't hold, and the API then sends the run again with it (a gateway from before this change gets the code again only after its pre-run 400 `invalid_request`, and with every run for five minutes once that resend ran).
