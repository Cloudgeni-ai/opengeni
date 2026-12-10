---
"@opengeni/api-router": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/runtime": minor
"@opengeni/worker-bundle": patch
---

Workspace cloud identities are now ready to set up without the API. Workspace admins open Settings > Cloud identities (under Advanced; listed for workspace admins of shared workspaces) to copy the issuer, subject and audience to trust in AWS, Azure or Google Cloud, save the cloud's settings, and verify them in one step. `WorkspaceSettingsSection` in `@opengeni/react` gains `cloud`.

The Azure CLI now signs in by itself with the workspace's Azure identity: agent commands no longer need `az login`. Before each `az` command, a small wrapper signs in with the workspace's federated token when that token has changed, so long sessions keep working after the first token expires. The Azure CLI's sign-in state is kept with the run's credentials outside the workspace folder, so it stays out of workspace archives and directory snapshots. If Azure refuses the sign-in, the command still runs, with Azure's reason; a subscription the identity cannot use leaves the CLI signed out rather than on another subscription. Azure DevOps and local `az` commands skip the sign-in, and on boxes that mount `/tmp` noexec the wrapper runs from `$HOME/.opengeni/run-credential-bin/`. Signing in as another identity with `az login`, or `az logout`, turns the automatic sign-in off for that run. AWS Secrets Manager, Azure Key Vault and Google Secret Manager now show their cloud's mark in Secrets.

`PUT /v1/workspaces/{id}/cloud-identities/{cloud}` without `enabled` (or, for AWS, without `durationSeconds`) now keeps the saved value instead of resetting it, so editing a paused identity no longer resumes it. Send `"enabled": true` to resume.

When a cloud refuses, `POST /v1/workspaces/{id}/cloud-identities/{cloud}/verify` now returns the cloud's reason and the fix without repeating the role, client, issuer, subject and audience, which the settings page already shows. Agent notices and cloud secret store errors keep the full detail. Copy values in `CopyField`'s `field` variant now show one copy icon inside the value instead of a labelled button.
