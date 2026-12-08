---
"@opengeni/api-router": patch
"@opengeni/config": patch
"@opengeni/db": patch
---

OAuth refresh is now bound to the connection's client registration. Each OAuth connection records which client it refreshes with (new column `connections.oauth_client`, migration 1886): a client the deployment configures, by key, or the connection's own client. A configured client's secret, auth method and token endpoint come from settings and that binding only, so rotating a configured client secret (Slack, Microsoft Dynamics, Fiken, `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` entries) now takes effect without reconnecting. A stored client ID alone no longer selects a configured client. Connect flows still write the earlier copy of a configured client's secret so that the previous release keeps refreshing during a rolling update; refresh no longer reads it, and the next release stops writing it.

After the release has fully rolled out, run `bun run db:backfill-connection-oauth-clients` (counts only) and then with `-- --apply` to record the binding for existing connections and remove the configured secrets copied into them; run it again after the release that stops writing the copy. See "Which client a refresh uses" in docs/remote-mcp-credentials.md.
