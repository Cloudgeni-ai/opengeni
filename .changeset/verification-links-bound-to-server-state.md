---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Email verification and organization setup links can no longer be forged by anyone holding a copy of the Better Auth secret.

- A verification link only verifies an account with a stored password, because the link is bound to that password's hash. A link for an account without a password is refused like an invalid one, and no verification email is sent to such an account.
- Organization setup links are now also signed over a random key that each delivery stores in the database. Delivery and invitation ids, which organization admins can see, are no longer enough to build a working link. Links already sent keep working.
- `bun run db:sweep-organization-retention` loads in the API image again: it now builds like the API process, so its image library resolves from the API runtime. The image build now imports every bundled command, so a command that can't load fails the build. `db:assert-runtime-posture` no longer runs when merely imported.
