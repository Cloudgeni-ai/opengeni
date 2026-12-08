---
"@opengeni/api-router": minor
"@opengeni/worker-bundle": minor
"@opengeni/events": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/agent-proto": minor
---

NATS now runs with least privilege. The API, the workers and the artifact outbox dispatcher each sign in as their own NATS user, limited to the subjects they use; only the auth-callout responder may read `$SYS`, and authorization requests are sealed to its curve key (xkey). Machine agents answer control requests through a one-reply NATS response permission instead of a publish grant on every reply inbox, and the API and workers sign the control requests they send to machine agents, which agents verify once a deployment enforces signatures. See "NATS least privilege" in docs/deployment.md for the new secrets and the two-step upgrade.

- New settings: `OPENGENI_NATS_API_USER`/`_PASSWORD`, `OPENGENI_NATS_WORKER_USER`/`_PASSWORD`, `OPENGENI_NATS_ARTIFACT_OUTBOX_USER`/`_PASSWORD`, `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED`, `OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY` and `OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED`. Each component falls back to `OPENGENI_SELFHOSTED_NATS_CONTROL_USER`/`_PASSWORD` while a deployment migrates.
- `@opengeni/events` exports the component permission lists (`NATS_COMPONENT_PERMISSIONS`, `renderNatsAuthCalloutConfig`) and the control-request signing helpers; `EnrollmentCredentials` carries `controlVerificationKeys`.
- Helm: `artifactOutboxDispatcher.natsControlPasswordSecretKey` is replaced by `natsPasswordSecretKey`; new `nats.authCallout.componentUsers`, `nats.authCallout.legacyControlUser`, `nats.authCallout.xkey` and `selfhosted.controlSignatures`.
