---
"@opengeni/sdk": patch
---

A workspace still keeps one cloud identity per cloud in this release; several per cloud come in a later release. Settings > Cloud identities offers Add only for a cloud that has no identity yet, and `createWorkspaceCloudIdentity` for a cloud that already has one returns 409.
