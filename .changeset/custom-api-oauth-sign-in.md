---
"@opengeni/api-router": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/sdk": minor
---

Members can sign in to a custom API (one created from an OpenAPI document or GraphQL endpoint) with their own account instead of pasting a token. A workspace administrator sets up the API's OAuth 2.0 sign-in app once per provider domain: authorization and token URLs, client ID, a client secret that is encrypted and never returned, the scopes, and whether to send the RFC 8707 `resource` parameter (off by default). A member then signs in with an explicit Only me or workspace choice, and the result is an ordinary OAuth Connection that refreshes through the existing token broker with the app's current client: a rotated secret applies without a new sign-in, and removing the app makes members sign in again. New routes: `GET`, `PUT` and `DELETE /v1/workspaces/:workspaceId/integrations/custom-oauth-apps[/:providerDomain]` and `POST /v1/workspaces/:workspaceId/integrations/custom-oauth/start`, with matching SDK functions on the `@opengeni/sdk/custom-api-oauth` entry point, each taking the client first (`listCustomApiOAuthApps`, `saveCustomApiOAuthApp`, `deleteCustomApiOAuthApp`, `startCustomApiOAuth`). Operator OAuth clients in `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` may now set `sendResourceParameter: false` to stop sending `resource` for MCP sign-ins through that client. Nothing existing changes.
