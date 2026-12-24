---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/tool-gateway": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
---

A person can change an email before approving it, in workspaces with decision cards. A tool review's `editable` says which fields may change, `sendApprovalDecision` takes the person's version as `edits`, and exactly that version is sent. An approval without `edits` works as before.
