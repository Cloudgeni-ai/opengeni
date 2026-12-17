---
"@opengeni/vaults": patch
"@opengeni/runtime": patch
"@opengeni/tool-gateway": patch
"@opengeni/capabilities": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

New tool results mask passwords in supported database URLs, complete unencrypted PEM private keys and checksummed classic GitHub tokens. OpenAPI text and JSON results, including errors and results returned to Codemode, replace literal echoes of the connector's injected credentials with a marker. Other program values and explicit `secret_get` reads are unchanged. Existing history and the stored command output rollout setting are unchanged.
