---
"@opengeni/api-router": minor
"@opengeni/config": minor
"@opengeni/core": minor
"@opengeni/observability": patch
---

Self-hosted deployments can send every Opengeni email (invitations, verification, password reset and notices) through their own SMTP relay instead of Resend: set `OPENGENI_MANAGED_EMAIL_DELIVERY=smtp` with `OPENGENI_SMTP_HOST` and `OPENGENI_EMAIL_FROM`. TLS is required and the relay's certificate verified by default (implicit TLS or STARTTLS, with an optional private CA); an unencrypted relay needs an explicit opt-in and cannot use a password. SMTP has no idempotency key, so a send whose outcome is unknown is never repeated automatically: the invitation shows that it needs checking against the relay's log. Resend stays the default and is unchanged.
