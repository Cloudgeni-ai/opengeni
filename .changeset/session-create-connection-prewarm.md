---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Creating a session (`POST /v1/workspaces/:workspaceId/sessions`) answers sooner when the API's database pool has few open connections. After the session was committed, the response reads ran together and each one that found no idle connection waited for a new connection to open (83 to 109 ms on production traces), which made that last step take about 165 ms. The route now asks the pool, after its checks and before the create, to have those connections open (12 for a full Session response, 7 for the compact one, never past the pool maximum), so they open while the create runs; locally, with an 80 ms connection open, the step fell from 129 ms to 40 ms and the whole request from 371 ms to 300 ms. The response, the checks and their order, and what is stored are unchanged, a pool that already has enough is left alone, and the pool is asked for no more than a full response uses at its widest, so a response that reads less can leave a few connections open until the idle timeout closes them. Traces gain an `api.session_create.connection_prewarm` span, and `@opengeni/db` exports `prewarmDatabaseConnections`.
