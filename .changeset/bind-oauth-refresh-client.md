---
"@opengeni/api-router": patch
"@opengeni/config": patch
"@opengeni/db": patch
---

OAuth refresh is now bound to the connection's client registration. Each OAuth connection records which client it refreshes with (new column `connections.oauth_client`, migration 1886): a client the deployment configures, by key, or the connection's own client. A configured client's secret, auth method and token endpoint come from settings and that binding only, so rotating a configured client secret (Slack, Microsoft Dynamics, Fiken, `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` entries) now takes effect without reconnecting, and connections no longer store a copy of it. A stored client ID alone no longer selects a configured client.

After the release has fully rolled out, run `bun run db:backfill-connection-oauth-clients` (counts only) and then with `-- --apply` to record the binding for existing connections and remove the configured secrets earlier releases copied into them. See "Which client a refresh uses" in docs/remote-mcp-credentials.md.
