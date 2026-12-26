# Shared connection presentation

The console and embedding hosts consume the same React connection surfaces.
The SDK owns presentation and native connection orchestration; the server owns
authorization. See [product integration](product-integration.md) and
[MCP connection cutover](remote-mcp-credentials.md).

## Discovery and management

`ConnectPanel` composes native account inventory, acquisition and setup recovery.
Account management precedes discovery. Terminal attempts leave setup rather than
showing reconnect actions after success. Its optional SDK client resolves names
and authenticated marks by exact catalogue connection ID. Connected accounts are
directly expandable rows without a separate Manage step; disconnect retains
versioned confirmation.

`ConnectionDiscovery` lists native OAuth MCP services and exact active-account
status. Other provider adapters use the native Connect chooser. Unavailable
providers and providers without supported ownership are excluded from chooser
inventory, search and select options. Deployment diagnostics are not a customer
discovery surface. Generic MCP/API acquisition lives in a secondary custom picker.

Hosts may disable custom acquisition with `showCustomConnections` and include
ready native provider adapters with `showProviderConnections`. These are only
presentation switches: the backend must admit its chosen acquisition surface and
supply the matching filtered catalogue. The SDK contains no product-specific
service list. Hosts may compose other capability categories without adopting the
console's entire capabilities page.

## App connect card

Apps (Sites) don't build their own connect screens. The console's app view and
the published-App shell show a platform card, "Connect <tool>" with one button
per connected tool the app declares that the viewer still has to connect or
reconnect, built from `tools/site-setup` (`site-runtime` `tools/setup`) and
the same readiness as `tools/readiness`. In the console its button runs the
ordinary `McpConnectionCard` connect or reconnect dialog; on a published app
it opens the app in the console with `?connect=<key>`, which opens that
dialog. Account choice stays in the call's own confirmation. Apps can read
and drive it with `site.connections`; see "Connect card" in
[the published Sites API reference](site-runtime-api.md).

Card states for a declared tool:

- **Ready**: the viewer has an account, or the workspace has a shared one,
  including a shared service connection (a shared key from a vault). No item.
- **Connect** / **Reconnect**: one button, as above.
  A connector that takes an API key keeps this button for each person's own
  use (their tool calls and personal syncs, which never use a shared key).
- **Add a shared key for <tool>** (`sharedKey: "add"`): an extra item when the
  app's shared syncs wait on a connector that takes an API key, and the
  viewer is a workspace admin who may use secrets. The button opens a dialog
  to pick a workspace or organization
  vault and an item (and the header, defaulting to the connector's own or
  `Authorization: Bearer`), then connects it for the workspace with the
  item's reference ([Shared service connections](secrets.md#shared-service-connections)).
- **Ask an admin to connect <tool>** (`sharedKey: "ask_admin"`): the same
  connector for anyone else, shown as text with nothing to click; on a
  published app it has no `openUrl`.

## OAuth details and conversation use

`McpConnectionCard` without a session ID configures only a connection: it never
reads a session or selects tools.
`SessionMcpCapabilityCard` supplies a session target to that same implementation.
Console OAuth setup and embedded service discovery share it; existing console
management and non-OAuth adapters remain distinct surfaces. Initial detail reads
use an effect-lifetime fence independent of the action lock, so development
remounts cannot suppress replacement initialization.

`SessionCapabilityFrame` owns the in-chat recommendation shell and protected
dialog focus. Recommendations resolve against the live catalogue, use the native
Connect controller and exact host return URL, and require backend-verified
completion. An isolated provider window is reserved before discovery; successful
authorization attaches the capability while preserving existing selections.
An agent-proposed remote MCP endpoint uses this frame for a human-editable URL
review form; submitting it adds a catalog entry only after the authenticated
human's ordinary Capabilities permission check. The existing catalog card then
owns credentials, enablement and conversation tool attachment.
Personal accounts belong to the authenticated sender; sharing a conversation
does not delegate account access. No separate conversation consent is required.
Completion derives from live credentials and tool selection, never a browser
success flag.

Once a chat card's setup is verified (in-card connect or API key, an existing
connection used here, a personal account allowed here, or the OAuth return
handled by `finishMcpCapabilityOAuthReturn` and
`completeSessionCapabilityOAuth`), the client calls
`continueAfterCapabilitySetup`. The API checks that the agent's latest card for
that capability is in this chat, that the capability is now usable here, and that
the caller is the person whose request it was. If that person has written since the
card, their message carries on and nothing is sent. In a workspace with decision
cards on, setup finished on a card less than a day old wakes the agent anyway: it may
have answered that message before setup was done, and would otherwise wait for news it
never gets. The API then records one `capability_setup_completed` internal
update, deduplicated on the card event, which wakes the agent to continue
without the person having to say they are done. Failed or cancelled setup
never calls it, and its result never affects the setup the person finished.
Hosts with their own card flows call `client.continueAfterCapabilitySetup` after
verified setup; older servers answer 404, which the shared helper ignores.

Tool selection lives in `packages/react/src/session-capability-policy.ts`.
`sessionAuthRecommendation` matches recovery notices by exact native server or
connection identity; `SessionConnectionRequest` exposes it to embeds. Missing or
ambiguous matches never choose another account by provider domain.

Account choices narrow the authenticated sender's own accounts; they never grant
access. Multiple matching accounts require an explicit choice. Background work
inherits captured initiating-user authority. Authenticated catalogue marks use
`client.downloadCatalogAsset`; passive downloads are bounded and reject arbitrary
URLs.

## Shared conversation controls

`conversationTimeline` owns queue and optimistic-message reconciliation.
`SessionChrome` presents queue and goal signals with grouped activity.
`ChatComposer.footer` replaces normal controls inside the native controller;
annotations, draft recovery, attachments, keyboard delivery and confirmation stay
shared. Host translations are message overrides, not a separate locale subsystem.

`SessionCommands` supplies the shared background-command controller and panel.
Mount it only in the open activity drawer. It accepts the hook's explicit
client/workspace override and does not fetch history. Keep command and connection
setup implementations outside the initial session bundle.
## Duplicate OAuth accounts

All MCP OAuth callbacks use the shared owner/resource policy in
`apps/api/src/integrations/oauth-account-identity.ts`. Connect never implicitly
selects the first credential for a provider domain. Explicit reconnect binds the
exact connection and MCP URL. Callbacks serialize the workspace, owner and exact
resource bucket before inspecting or writing connections.

Authenticated verification adapters declare their identity metadata tuple
(including a tenant when identities are tenant-scoped); display names are never
identity. A repeated Connect for an active verified account returns its existing
ID without rotating credentials, resetting approvals or rewriting accepted work.
Changed permissions or an inactive account require explicit reconnect. A known
identity cannot change during reconnect.

OAuth and MCP do not require an account-identity endpoint. The policy never
treats opaque tokens, unverified JWTs or missing identity as proof that two
accounts are the same. A reviewed verification adapter can enable distinct
accounts without changing the persistence policy.

### How accounts are identified

Identity comes from the first of these that applies to the connection:

- The OAuth profile's own adapter: Slack, Gmail and Google Calendar.
- A reviewed adapter for the exact MCP URL in `accountIdentityVerifierFor`
  (`apps/api/src/integrations/oauth-profiles.ts`):

  | Service | Read | Identity | Label |
  | --- | --- | --- | --- |
  | Google Drive | Drive About | `googleDriveEmail` | email |
  | Atlassian v2 (`/v2/mcp?tools=all`, `/v2/mcp`) | `https://api.atlassian.com/me` with the MCP token | `atlassianAccountId` | email, name |
  | Atlassian v1 (`/v1/mcp/authv2`, `/v1/mcp`) | `atlassianUserInfo` tool (v1 `account_id` or v2 `data.accountId` shape) | `atlassianAccountId` | email, name (v1 shape only) |
  | Linear | `get_user` with `query: "me"`; optional `get_workspace` | `linearUserId` | email, name, workspace |
  | Notion | token response `workspace_id` and `user_id`; else a person from `notion-get-self` | `notionWorkspaceId`, `notionUserId` | email, name, workspace |
  | Asana (`/v2/mcp`) | `get_me` tool | `asanaUserId` | email, name |
  | Stripe | `get_stripe_account_info` tool (`account_id`, `display_name`; older `id` Account shape too); optional `stripe_api_read` `GetAccount` for the same account | `stripeAccountId` | email, account name |
  | Sentry (`mcp.sentry.dev/mcp`) | `whoami` tool; optional `find_organizations` | `sentryUserId` | email, name, organization (the session's, else the only one listed) |
  | Apollo (`mcp.apollo.io/mcp`) | `apollo_users_api_profile` tool (current-user profile) | `apolloUserId` | email, name |

- Generic OpenID Connect, when nothing above applies and the authorization
  server advertises `openid` in its `scopes_supported`. The sign-in then asks
  for `openid` (and `email` when advertised) on top of its normal scopes, with
  a fresh `nonce`; an empty scope request is left alone, and the scopes are
  never added where the server doesn't advertise them. The server's
  `jwks_uri` and `userinfo_endpoint` come from its metadata or, when only its
  OpenID configuration lists them, from `/.well-known/openid-configuration`
  (read once, bounded, and only if it names the same issuer). A token response
  `id_token` is used when its signature (asymmetric algorithms only), issuer,
  audience (our client id), expiry and nonce verify; otherwise userinfo is
  called with the access token. The identity is the issuer-scoped `sub`
  (`oidcSubject`); `email` and `name` are only labels. The connection records
  `accountIdentityMethod: "oidc"`. Today this covers PostHog, Zapier, Vercel,
  Mobbin, PagerDuty and Dropbox. Linear also offers OpenID Connect but keeps its
  reviewed `get_user` adapter, so its identity keys stay the same.

Identity reads run after the normal tool verification with the new token,
within a short budget that keeps time for saving the connection. OpenID Connect
identity is read even when the tool verification fails, since it doesn't
depend on the MCP server. Every read is
non-fatal: a failure leaves the identity unknown and is logged with a
secret-free reason (`tool_missing`, `tool_error`, `timeout`, `budget_exhausted`,
`invalid_identity`, `userinfo_http_<status>`, `id_token_<reason>`). A reconnect
of a verified account whose identity cannot be read is refused as unconfirmed
(`account_identity_unavailable`), not reported as a different account.

Some MCP URLs reach the same accounts (`accountMcpUrlGroup`, for example
`https://mcp.stripe.com/` and `https://mcp.stripe.com`). Connections through any
of them count as the same resource for duplicates and share one lock.

### One account per person when a service can't identify accounts

Services with no identity source (HubSpot among the
catalog's, and any custom MCP without OpenID Connect) follow a one-account
rule, enforced in `decideOAuthAccountConnection`:

- Each person sees at most one connection to the resource: a second one in
  the same owner bucket is refused.
- A personal connection is refused while a shared (workspace) one exists, and
  a shared one is refused while the person adding it has their own.
- Different people may each have their own personal connection, because each
  only sees their own. If a shared connection is then added, both stay, and
  they are labelled "Yours" and "Shared".
- Reconnecting an existing connection is unaffected.

The refusal reason is `account_limit_one`: "This service doesn't tell us which
account you signed in with, so you can connect one account. Disconnect it to
use a different one." A service that can identify accounts but whose read
failed this time answers `account_identity_unavailable` instead. Callbacks lock
the shared bucket and the requester's personal bucket, in that order, so
concurrent personal and shared connects cannot both pass.

Connections made before identity existed for a service have none. Adding
another account alongside one is refused with `account_reconnect_required`
("Reconnect your existing account once, then add another."); a reconnect
records its identity.

### What people and agents see

Connection lists (`GET .../connections`) add `accountIdentity` to OAuth MCP
connections: `verified` (the account is known), `reconnect` (the service
identifies accounts but this connection must be signed in again once) or
`single` (the one-account rule applies). The connector page uses it to hide
Add account and show the matching sentence instead, and to offer Reconnect on
an account that needs it.

Each listed connection (and `GET .../connections/:id`) also carries
`accountLabel`: who it is signed in as (the user's email or name, plus its team
or workspace), or `null` when no user is named (a team alone is not an
account). It is read from metadata the same readers already receive and never
falls back to a name the person gave the connection. OAuth and Nango sign-ins
record that metadata from the provider at connect or refresh time; a connection
created directly through the API carries whatever identity its creator
supplied, exactly as the client-side account rows already show it. It is
display only, never proof of identity or used to select credentials. Older
connections stay `null` until reconnected; nothing calls providers to fill it.

Account rows and pickers mark each account "Yours" (the viewer's own) or
"Shared" (the workspace's), with "From <workspace>" when it was added
elsewhere. Agents see each account route as `<connector> — <account> · Yours`
or `· Shared`, so a personal and a shared connection never read the same.

`<account>` follows one rule for people and agents
(`connectionAccountLabel` in `packages/contracts/src/connection-account-label.ts`):

1. the account the provider identified (email, account or workspace name);
2. otherwise the name the person gave the connection (see below);
3. otherwise `<domain> account` (the connector name in the UI).

When two of one connector's accounts with the same scope would still read
the same, `distinctConnectionAccountLabels` adds when each was connected
("· Connected Oct 25"), then the time ("· Connected Oct 25 14:05 UTC" for
agents, local time in the UI), and only if that still ties, the first six
characters of the connection ID. Agents' labels are computed over every
account of the server the turn could use, before an explicit selection or pin
narrows them, so an account keeps the same label whichever accounts a turn
attaches. Accounts that already differ keep their label unchanged.

Existing duplicate records are not deleted or rebound by this flow. Their
accepted session/schedule references and approval policies remain intact.
Account lists and pickers show available provider names, workspace names,
emails and the person's own names; internal IDs and hashes appear only as the
last tiebreaker above.

### Naming a connection

API-key and custom-header connections carry no identity: a key doesn't say
which account it belongs to. So two keys for the same server, with different
access, would otherwise both read `<domain> account · Yours`. A connection
therefore has an optional `label`, a name its owner chooses ("Team inbox",
"Read-only key"):

- Set it when connecting (`label` on `POST .../connections`, or the optional
  "Name" field in the key form and in Connect's credential step).
- Change or clear it later with `PATCH .../connections/{id}` and
  `{ "label": "…" }` or `{ "label": null }`, or with Rename on the connector
  page. A rename carries no other change (combining it with others is a 422);
  it honours `expectedVersion` and changes neither the version nor the
  connection's authority, because it changes no credential or access.
- It is stored in its own column, so reconnecting or replacing a key keeps it.
  It is trimmed, control characters become spaces, and it is at most 80
  characters; blank means no name.
- A verified provider identity always wins over a name, so a name can never
  make one account read as another. Rename is offered only where the service
  gives no identity. The name is display only and never selects credentials.

A new or changed name reaches agents from the next turn: accepted turns keep
the labels they were built with, so earlier requests are never rewritten.

### Why an account can be missing from a session

A personal account works in the workspaces where its owner turned it on
("Where it works" on the connector page). A session only binds accounts that
are turned on in its workspace, so an account connected elsewhere and not
turned on here has no route and no label in that session's tools, even when
its owner has several accounts of the same service. Turning it on there adds
it from the next turn.
