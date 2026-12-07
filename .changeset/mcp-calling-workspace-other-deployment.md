---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
---

An Opengeni workspace connected to another Opengeni deployment's MCP (for example staging connected to production) now loads its tools. The runtime marks every request to Opengeni with a signed calling-workspace header, and the receiving deployment treated it as one of its own workspaces: it found nothing and answered every request, including `initialize`, with a retryable `503`. A proof this deployment can't open, or one naming a workspace whose organization isn't here either, now means what no header means: an outside client, which the connection's own credential governs. The EU-only checks for this deployment's own workspaces are unchanged and still fail closed, including for a workspace it has deleted; an expired proof it signed is still refused with `403`. MCP OAuth consent treats another deployment's workspace the same way. When the check can't be made, the `503` now says what couldn't be confirmed (`details.code: "content_flow_unchecked"`) instead of a generic "temporarily unavailable".

Connection settings now say when a connector's server answered connecting or loading its tools with an error, for example "Couldn’t load its tools: the server had a problem (HTTP 503)." and when it was last tried, instead of a plain Connected. Only the status is kept, never the server's text, and the next successful tool listing clears it.
