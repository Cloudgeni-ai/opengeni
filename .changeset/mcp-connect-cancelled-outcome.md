---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

An MCP connect that ends after its turn was cancelled is now recorded as `cancelled` in `opengeni_mcp_lifecycle_operations_total` and logged at info level, instead of as a `failed` connect with `mcp_connect_failed` and `mcp_transport_failed` warnings, so a person stopping their own turn no longer fires the strict-connect failure alert. Timeouts and transport errors before any cancellation are still `failed`.
