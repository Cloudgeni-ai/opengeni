---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Agents can tell who recorded a meeting when the recorder is a product's end user. `meeting_read` named the recorder only for an Opengeni account, and `meetings_search` never did. Both now return `recordedBy` for every meeting whose recorder has a name: the name on their account or the `displayName` the embedding product sent for its end user, else their member name in the workspace, else that email. It is never an id. The new `readWorkspacePersonNames` in `@opengeni/db` resolves the names in one batch, and `personLabel` (notification and call labels) now uses it too. Notifications and calls from an end user now show the product's display name instead of "A teammate". Notifications and calls from an account show its name before the member name, which is usually the sign-up email.
