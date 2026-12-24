---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Secrets saved for one task in a private Slack chat belong to that chat's owner, removing a 1Password connection also unlinks its vaults wherever it is removed, a personal GitHub feed stops when its owner has left the workspace, and a Slack file upload refused just before it is posted can be sent again.
