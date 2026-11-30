# Microsoft sign-in and Entra ID single sign-on

Customer guide: [docs-site/guides/microsoft-entra-sso.mdx](../docs-site/guides/microsoft-entra-sso.mdx).
Operator setup: [Sign in with Microsoft](deployment.md#sign-in-with-microsoft).

## Microsoft sign-in

Better Auth's built-in `microsoft` provider, through one multi-tenant Entra app
(any tenant and personal accounts, `tenant=common`), in
`apps/api/src/auth/microsoft-sign-in.ts`:

- The app authenticates with a certificate (RS256 client assertion with an
  `x5t#S256` header); a client secret is accepted as a fallback.
- `getUserInfo` replaces Better Auth's decode-only default: the ID token is
  verified against Microsoft's keys, our audience, and an issuer naming the
  token's own `tid`.
- The account is keyed `tid:oid`, never by email (the nOAuth class of bugs).
- The email counts as verified only for personal accounts, when Entra says the
  domain is verified for the tenant (`xms_edov`), or when the tenant's
  organization turned SSO on for that domain. Never for guests (`acct=1`).
  Account linking is unchanged: an unverified email never links to an
  existing account.

## Entra SSO

State lives in three authentication-tier tables (migration
`1703_microsoft_sign_in_entra_sso`, `packages/db/src/entra-sso.ts`). They
force row security with explicit open policies: sign-in reads them before any
tenant context exists, so the access layer scopes every read and write.

- `entra_sso_connections`: one per organization; the tenant (unique), its
  Entra-verified domains, `enabled`, `require_sso` and the emergency owner.
- `entra_sso_domains`: the covered domains, each owned by one organization.
- `entra_sso_users`: people who signed in through an organization's SSO, with
  their next daily check and pause.

Connecting (`apps/api/src/routes/entra-sso.ts`) is admin consent followed by an
authorization-code sign-in (PKCE, nonce) in exactly that tenant. The signer
must hold an Entra admin role (`wids`); their token reads
`/v1.0/organization` verifiedDomains from Graph. The HMAC-signed state binds
step, organization, admin and tenant; each callback step re-checks that the
browser is still that organization admin.

Sign-in (`apps/api/src/auth/entra-sso-sign-in.ts`) runs in Better Auth's
session-create hook, which every sign-in method passes through:

- Require SSO refuses (`SSO_REQUIRED`) any session for a covered email that is
  not a Microsoft sign-in from the tenant, except the emergency owner's
  password or passkey sign-in.
- A person paused by the daily check can sign in only with Microsoft.
- After a Microsoft sign-in from the tenant at a covered domain, the person is
  recorded for the daily check and joins the organization as a member
  (an invitation from the connecting admin, accepted as the person).

Turning Require SSO on deletes that domain's sessions not created by the
tenant's Microsoft sign-in (`auth_sessions.microsoft_tenant_id`), except the
emergency owner's. While it is on, only owners change SSO.

The daily check (`apps/api/src/entra-sso-recheck.ts`) runs in the API every
five minutes over due people (25 per pass, `SKIP LOCKED` with a one-hour
lease). It redeems the person's stored refresh token in their tenant.
`invalid_grant`, `interaction_required` or `consent_required` pauses them:
their sessions are deleted, MCP OAuth tokens revoked, and personal API keys
refused with 403 until a Microsoft sign-in clears the pause. Any other error
retries an hour later.

## Choices to revisit

Kept isolated so they can change without touching the rest:

- Available to every organization: `GetEntraSsoResponse.available` is
  configuration-only.
- Require SSO scope is the whole email domain (`findEntraSsoPolicyForEmail`).
- Emergency access is the owner who turned Require SSO on, with password or
  passkey (`admitEntraSsoSession`).
- Check cadence is one day (`recordEntraSsoSignIn`, `settleEntraSsoCheck`).
