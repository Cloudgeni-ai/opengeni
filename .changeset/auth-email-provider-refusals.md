---
"@opengeni/api-router": patch
"@opengeni/observability": patch
---

Managed auth emails the provider does not accept no longer turn into a 500. A signed-out `send-verification-email` answers exactly like an address without an account, so it no longer reveals that an unverified account exists. A signed-in request gets `422 EMAIL_UNDELIVERABLE` when the provider refuses the address, `503 EMAIL_DELIVERY_UNAVAILABLE` (with `Retry-After` when the provider throttled) or `502 EMAIL_DELIVERY_FAILED` with `Retry-After` when the outcome is unknown. A Resend refusal of the `to` field is classified `recipient_refused` and not retried (account deletion no longer retries its confirmation for it), the refused field is logged as `providerErrorField` from an allowlist, and the built-in sender hint appears only for sender or domain refusals. Resend and SES (AWS endpoints, including VPC interface endpoints) no longer send to reserved documentation and test domains (RFC 2606, RFC 6761). SMTP and the local in-memory capture are unchanged. Structured logs now keep `providerErrorField` and `reservedRecipientDomain`. The web resend-verification message no longer promises delivery.
