---
"@opengeni/db": patch
"@opengeni/runtime": patch
---

A workspace can now add more than one identity per cloud: migration 2008 drops the old one-identity-per-cloud indexes (`workspace_cloud_identities_workspace_cloud_uq`, `workspace_aws_roles_workspace_uq`); the default-only indexes keep one default per cloud. Boxes without the Google Cloud CLI get it on the first `gcloud` command when a GCP identity is set: a pinned release archive from Google, checked against its SHA-256, with only the core CLI, installed once per box outside the workspace.
