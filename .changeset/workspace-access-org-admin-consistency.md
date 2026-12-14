---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/react": patch
---

An organization owner or admin has the same rights on a workspace's Who has access page whatever their own role in that workspace.

- They can change their own workspace role, like anyone else's. Their organization role keeps them in control, so this can't lock them out. Removing yourself, and taking the last workspace admin's admin role away, stay blocked for everyone.
- They see and handle requests from Slack to use the workspace, which the page offered but the API refused with a red error. If those requests can't be shown for lack of permission, the section stays hidden instead of showing an error.
- `@opengeni/contracts` exports the shared rule (`administersWorkspaceThroughOrganization`, `changesOwnWorkspaceAccess`, `grantManagesWorkspaceMembers`) that the API enforces and the apps read.
- Installations whose database roles are created after migrations now let the app check and change workspace members. Before, every role change on that page was refused there.
