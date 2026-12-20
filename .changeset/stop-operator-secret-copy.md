---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

OAuth connect flows (MCP OAuth with a configured client, Integration provider OAuth and Fiken) no longer store a copy of the configured client secret with the connection; refresh reads it from settings through the connection's `oauth_client` binding. Upgrade from a release that has migration 1886 (as the production baseline does): a release from before it refreshes only from that copy, so it must not serve alongside this one. The connection OAuth client backfill is optional: connections it never bound keep refreshing as before, and running it (it is idempotent) removes the secret copies older releases left in stored credentials. `legacyOperatorClientSecretCopy` is removed from `@opengeni/db`.
