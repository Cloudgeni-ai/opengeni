# Deployment and operations: rules

Read this before you change this area. Background: `docs/deployment.md`.

## Rules

When working on production deployment, Azure/AWS/GCP deployment, Helm, Terraform, conformance checks, preview environments, observability, or cloud-provider-agnostic infrastructure, treat the source as authoritative: deployment contracts in `packages/deployment`, the Helm chart under `deploy/helm/opengeni`, Terraform roots under `deploy/terraform`, stack wrappers under `deploy/stacks`, and operator docs in `docs/deployment.md`.

Use official upstream charts/operators or managed services for production platform services. Opengeni's chart should own Opengeni API, web, worker, migrations, and integration resources. Built-in Postgres, Temporal, NATS, and Garage/MinIO templates are disposable conformance fixtures for local, CI, and smoke verification only; do not present them as lightweight production alternatives.

Keep provider resource inventories, cleanup notes, cloud account identifiers, private endpoints, generated credentials, kubeconfigs, Terraform state, plans, local tfvars, service-account keys, and access keys in private operator-controlled storage outside the repository.

Managed production package availability is reconciled automatically after the
runtime becomes healthy; it does not wait for later acceptance. See
`reconcile-production-packages.yml` and `docs/deployment.md`.

## Email delivery

`OPENGENI_MANAGED_EMAIL_DELIVERY` selects one standalone email provider: Resend, Amazon SES, or plain SMTP to the operator's own relay (`apps/api/src/auth/managed-email-smtp.ts`). SMTP has no idempotency key, so its transport declares `idempotency.unkeyed` with zero retention and every delivery ledger treats its `outcome_unknown` as final until a person reconciles it. Only a send where no message byte left the process, or where the relay answered the complete message with 4xx/5xx, is `failed`; message bytes sent without a reply is `outcome_unknown`. Never give the SMTP transport a retention window, classify a connection lost after message bytes left as `failed`, add a pool or an automatic resend, or log the relay's reply text, the recipient or the password. Zero retention without `unkeyed` still means "cannot send" (no provider, delivery disabled). See `docs/deployment.md`, "Email delivery over SMTP".
