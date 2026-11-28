---
"@opengeni/api-router": patch
"@opengeni/config": patch
"@opengeni/observability": patch
---

A managed email (sign-up verification, password reset, invitation, notice) that fails or has an unknown outcome now logs one structured error with its kind, errorClass, the provider's HTTP status and error name, and the sender domain, never the recipient, link, token or API key. Better Auth's error line now names the errorClass too. The API also warns at startup when `OPENGENI_RESEND_API_KEY` is set outside local/test while the sender is still the built-in default `Opengeni <auth@mail.opengeni.ai>`, which Resend refuses on any account that has not verified that domain; set `OPENGENI_EMAIL_FROM` to a sender on a domain verified in your Resend account. `DEFAULT_MANAGED_EMAIL_FROM` is exported from `@opengeni/config`.
