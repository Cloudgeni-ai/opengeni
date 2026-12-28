---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
---

A session can now have full access in its own workspace only. Changes that stay in the workspace run without asking, and everything that reaches further, gives access or handles a secret still waits for the person's yes. `grantSessionWorkspaceAccess` gives it, and `getSessionAdminAccess` returns it as `workspaceAccess`.
