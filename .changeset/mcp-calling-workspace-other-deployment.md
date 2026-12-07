---
"@opengeni/api-router": patch
---

An Opengeni workspace connected to another Opengeni deployment's MCP (for example staging connected to production with Opengeni sign-in) now loads its tools. The runtime marks every request to Opengeni with a signed calling-workspace header, and the receiving deployment treated it as one of its own workspaces: when the deployments share a secret it looked that workspace up, found nothing and answered every request, including `initialize`, with a retryable `503`; with separate secrets it would answer `403`. A proof this deployment didn't sign, or one naming a workspace it doesn't have, now means what no header means: an outside client, which the connection's own credential governs. The EU-only checks for this deployment's own workspaces are unchanged and still fail closed when they can't be read. MCP OAuth consent treats another deployment's workspace the same way.
