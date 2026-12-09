---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/runtime": minor
"@opengeni/sdk": minor
"@opengeni/api-router": minor
"@opengeni/observability": patch
---

Self-hosting is easier to install and run.

- `docs/self-hosting.md` installs Opengeni on one VM (k3s) or an existing cluster in a few commands, with the essential settings, models (OpenAI, Anthropic, Claude on Amazon Bedrock), email, GitHub, sandboxes, upgrade, rollback, backups and troubleshooting.
- The Helm chart adds an opt-in `values.self-host.yaml` profile: set `publicUrl` and the allowed sign-up addresses, and the chart derives the ingress, TLS and URLs and creates every Secret it needs, never overwriting existing keys. Missing required settings stop the install with the setting to fix.
- `OPENGENI_FIRST_ACCOUNT_SETUP_CODE`: while a deployment has no account, email sign-up needs this code, so nobody who learns an allowed address can create the first account before you. The sign-up form asks for it (client config `setupCodeRequired`), and once an account exists it is no longer asked for. The self-host profile generates it and the install prints how to read it.
- `helm test` runs a smoke check that the API, TLS, sign-in, a model reply and a sandbox command work, with PASS, FAIL or SKIP per check.
- `deploy/stacks` adds production values for Temporal, NATS, ingress-nginx, cert-manager and external-secrets.
- Managed email can send through Amazon SES: `OPENGENI_MANAGED_EMAIL_DELIVERY=ses` with `OPENGENI_SES_REGION` and `OPENGENI_EMAIL_FROM` uses the AWS SDK default credential chain, so no email key is stored. Resend stays the default.
- Microsoft sign-in works with a single-tenant Entra app: `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` limits sign-in and SSO admin consent to that tenant. `OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS` offers Entra ID single sign-on to every organization; it is on in the self-host profile and off by default.
- Existing deployments render and behave as before.
