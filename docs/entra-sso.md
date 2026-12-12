# Microsoft sign-in and Entra ID single sign-on

Customer guide: [docs-site/guides/microsoft-entra-sso.mdx](../docs-site/guides/microsoft-entra-sso.mdx).
Operator setup: [Sign in with Microsoft](deployment.md#sign-in-with-microsoft).

## Microsoft sign-in

Better Auth's built-in `microsoft` provider, through one multi-tenant Entra app
(any tenant and personal accounts, `tenant=common`), in
`apps/api/src/auth/microsoft-sign-in.ts`:

- With `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` the app is single-tenant:
  sign-in and admin consent use that tenant's endpoints, and ID tokens from
  any other tenant are refused. Before setting or changing it, turn off
  Require SSO in organizations connected to another tenant: their members
  could no longer sign in, and turning SSO on again is refused until they
  reconnect.
- The app authenticates with a certificate (RS256 client assertion with an
  `x5t#S256` header); a client secret is accepted as a fallback.
- `getUserInfo` replaces Better Auth's decode-only default: the ID token is
  verified against Microsoft's keys, our audience, and an issuer naming the
  token's own `tid`.
- The account is keyed `tid:oid`, never by email (the nOAuth class of bugs).
- The email counts as verified when Entra says the domain is verified for the
  tenant (`xms_edov`), or, for a member without a mail address, from their
  UPN. For personal accounts Microsoft confirmed the address, except in a
  domain an organization's SSO lists, which only that tenant vouches for.
  Never for guests (`acct=1`). Account linking is unchanged: an unverified
  email never links to an existing account.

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

SSO is an Enterprise offering: an organization can connect only once an
operator puts it on the operator-only `enterprise` plan
(`entraSsoOfferedToOrganization`), or the deployment offers it to every
organization (`OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS`, set by the chart's
self-host profile). A connected organization keeps seeing the page so it can
turn SSO off or disconnect.

Connecting (`apps/api/src/routes/entra-sso.ts`) is admin consent followed by an
authorization-code sign-in (PKCE, nonce) in exactly that tenant. The signer
must be a Global or Privileged Role Administrator (`wids`); their token reads
`/v1.0/organization` verifiedDomains from Graph. The HMAC-signed state binds
step, organization, admin and tenant; each callback step re-checks that the
browser is still that organization admin.

Sign-in (`apps/api/src/auth/entra-sso-sign-in.ts`) runs in Better Auth's
session-create hook, which every sign-in method passes through:

- Require SSO refuses (`SSO_REQUIRED`) any session for a covered email that is
  not a Microsoft sign-in from the tenant, except the emergency owner's
  password or passkey sign-in while they are still an active owner. A
  Microsoft identity from another tenant is refused before it is linked.
- A person paused by the daily check gets back in only through a fresh
  Microsoft sign-in in the same tenant (the OAuth callback; Console and app
  handoffs never count). The emergency owner's password or passkey sign-in
  is exempt, so they can get back in when the tenant cut everyone off.
- After that fresh sign-in from the tenant at a covered domain, the person is
  recorded for the daily check and, unless they have a pending invitation,
  joins the organization as a member (an invitation from the connecting admin,
  else the last admin who changed the settings, else the emergency owner,
  else any current owner or admin of the organization's workspaces, who is
  then recorded; accepted as the person). An admin who opens the SSO settings
  when none of the recorded ones is still an admin is recorded too.
  An invitation an admin sent to their verified email before they had an
  account counts as pending, and keeps its role. A self-hosted deployment's
  default organization ([deployment.md](deployment.md#one-organization-for-everyone-who-signs-in))
  adds people through this same join.

Turning Require SSO on deletes that domain's sessions not created by the
tenant's Microsoft sign-in (`auth_sessions.microsoft_tenant_id`) and revokes
the MCP OAuth tokens of covered people who haven't signed in through the
tenant, except the emergency owner's. Their personal API keys are refused at
use (`entraSsoApiKeyRefusal`). While it is on, only owners change SSO, and
connecting a different tenant is refused.

The daily check (`apps/api/src/auth/entra-sso-recheck.ts`) runs in the API every
five minutes over due people (25 per pass, taking turns across tenants, with a
one-hour lease). It redeems the person's stored refresh token in their tenant.
`invalid_grant`, `consent_required`, or an AADSTS code for a deleted or
disabled app or user (700016, 7000112, 50057, 50034, 50053) or revoked
sessions pauses them. Conditional Access or MFA asking for the person (for
example 50076, 53000, 53003) counts as confirmed: the account is active and
the policy applies at their next interactive sign-in. A pause deletes their
sessions, revokes their MCP OAuth tokens and refuses their personal API keys
with 403 until a Microsoft sign-in clears it. Microsoft refusing Opengeni's
own sign-in app credentials (`invalid_client`, `unauthorized_client` without a
refusal code, or 7000215, 7000222, 700027, 700024) stops the pass with an
error log and never counts against people. Any other error retries with
backoff (1 to 12 hours); after 72 hours without a confirmation the person is
paused too. Each check is
fenced by a generation that every SSO sign-in advances, so a late refusal
never pauses someone who signed in meanwhile.

## Choices to revisit

Kept isolated so they can change without touching the rest:

- Enterprise-only: `entraSsoOfferedToOrganization`.
- Conditional Access at the daily check counts as confirmed (`classify` in
  `entra-sso-recheck.ts`).
- Require SSO scope is the whole email domain (`findEntraSsoPolicyForEmail`).
- Emergency access is the owner who turned Require SSO on, with password or
  passkey (`admitEntraSsoSession`).
- Check cadence is one day (`recordEntraSsoSignIn`, `settleEntraSsoCheck`).
