---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/tool-gateway": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

A person can change an email before approving it, in workspaces with decision cards. A tool review's `editable` says which fields may change, `sendApprovalDecision` takes the person's version as `edits`, and exactly that version is sent. `ApprovalSurface` and `ApprovalStrip` offer Edit when the host passes `onApproveEdited`, and `useToolReviewParts` gives a review's content and buttons separately. An approval without `edits` works as before.
