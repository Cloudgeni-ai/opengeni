---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/observability": patch
---

Distinguish unmet browser visibility waits from controller timeouts in operator telemetry. Failed browser and computer operations now log their reason and hashed workspace and session lookup keys, including for HTTP 200 receipts. Client responses are unchanged.
