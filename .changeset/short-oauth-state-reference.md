---
"@opengeni/api-router": patch
---

Integration sign-ins now send the provider only a short reference as their OAuth `state`. The full signed state (owner, browser binding, encrypted PKCE verifier, an external user's continuation, scopes, reconnect target) waits encrypted at rest for its normal 10 minutes and is read back by the callback, as the connector (MCP) sign-in already did. Before, the API-integration, Slack install, personal GitHub, social and Fiken sign-ins put the whole state in the authorize URL, which grew to several kilobytes for an embedded product's user reconnecting a Microsoft account, and Microsoft refused it ("AADSTS90015: Requested query string is too long"). CSRF binding, single use, expiry, the expected-principal check and the definition fingerprint are checked exactly as before, and the PKCE verifier no longer leaves the server. A full state issued before this change still completes.
