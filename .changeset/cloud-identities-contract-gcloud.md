---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/sdk": patch
---

A workspace can now add more than one identity per cloud: migration 2008 drops the old one-identity-per-cloud indexes (`workspace_cloud_identities_workspace_cloud_uq`, `workspace_aws_roles_workspace_uq`); the default-only indexes keep one default per cloud. Settings > Cloud identities offers Add on every cloud again, and `createWorkspaceCloudIdentity` for a cloud that already has an identity adds another instead of returning 409. Migration 2008 must run only after every running binary includes #8881 (release 6.54.0 or later), so upgrade through that release rather than skipping it. Boxes without the Google Cloud CLI get it on the first `gcloud` command when a GCP identity is set: a pinned release archive from Google, checked against its SHA-256, with only the core CLI, installed once per box outside the workspace. When several first `az` or `gcloud` commands start together, the ones that wait now take the other's result, including a failed install, instead of downloading again.
