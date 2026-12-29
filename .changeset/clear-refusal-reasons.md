---
"@opengeni/sdk": patch
"@opengeni/react": patch
---

When a rule stops a request, the page says which rule instead of only that you don't have permission. This covers a new chat or schedule in a Personal workspace after the organization turned those off, approving an action that runs on someone else's own account, an organization that can't run agents after a review, and Console roles and single sign-on settings. `englishErrorMessages` has three new sentences: `personalWorkspacesOff`, `approvalNeedsAccountOwner` and `organizationCannotRunAgents`.
