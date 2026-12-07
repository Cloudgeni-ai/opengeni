---
"@opengeni/api-router": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/github": minor
"@opengeni/runtime": minor
---

The delegation, Better Auth and GitHub App manifest-state secrets can now be rotated with an overlap. During a rotation, set the value being retired as `OPENGENI_DELEGATION_SECRET_PREVIOUS`, `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` or `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS`, and it is still accepted wherever that secret is verified or decrypted. New values are always signed with the current secret. Unset, nothing changes. See "Rotating signing secrets" in docs/deployment.md for the steps and the effects that remain.

- `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true` keeps Better Auth on versioned secrets; set it from the first Better Auth rotation on. `bun apps/api/dist/process/reencrypt-managed-auth-tokens.js` (in the API image) re-encrypts stored sign-in tokens under the current secret, so the previous one can be dropped.
- Verification functions in `@opengeni/contracts` and `@opengeni/github` (`verifyDelegatedAccessToken`, `openCallingWorkspaceProof`, `verifyCallingWorkspaceProof`, `readSignedState` and related) also accept a list of secrets, current first; a single string works as before.
- The API refuses to start with a `_PREVIOUS` value that has no current value or equals it, with `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` but without `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true`, and while rotating the delegation secret without `OPENGENI_ENROLLMENT_SIGNING_SECRET` and `OPENGENI_STREAM_TOKEN_SECRET`.
