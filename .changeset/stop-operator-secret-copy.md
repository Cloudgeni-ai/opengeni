---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

OAuth connect flows (MCP OAuth with a configured client, Integration provider OAuth and Fiken) no longer store a copy of the configured client secret with the connection; refresh reads it from settings through the connection's `oauth_client` binding. Upgrade only from a release that has migration 1886 with the connection OAuth client backfill applied, and run the backfill once more after this release has rolled out to remove copies written in between. `legacyOperatorClientSecretCopy` is removed from `@opengeni/db`.
