---
"@opengeni/vaults": patch
"@opengeni/runtime": patch
"@opengeni/tool-gateway": patch
"@opengeni/capabilities": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

Restore the previous tool output behavior so agents can edit development configuration without automatic credential-format masking. This also withdraws the added OpenAPI credential-echo masking. Existing saved-secret redaction remains in place. Previously stored output is unchanged.
