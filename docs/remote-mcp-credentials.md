# MCP connection cutover

MCP execution now uses ordinary native connections, including OAuth access and
refresh credentials. Integrating backends provision connections through the
same connection APIs used by interactive clients, under the canonical actor.
Personal selections remain bound to the named user captured by accepted work.

Generic OAuth connectors request `offline_access` when the authorization
server advertises it, alongside the MCP resource scopes. Reviewed provider
profiles retain their exact scope pins. An expired connection without a refresh
token needs a new interactive OAuth grant; refresh cannot manufacture one.

SDK transport teardown warnings use `mcp_cleanup_failed`, separately from
`mcp_transport_failed`. A server that rejects session DELETE (for example, HTTP 405) may still initialize, list tools, and execute tools successfully. Verify
those phases before classifying a cleanup warning as connector unavailability.

## Agent-prepared API-key connections

`custom_mcp_setup_request` can retain a complete **non-secret** configuration:
explicit `ownership` (`personal` or `workspace`), server name, HTTPS endpoint,
fixed headers, and protected fields mapped into headers. For example:

```json
{
  "name": "Records MCP",
  "endpointUrl": "https://records.example.test/mcp",
  "headers": [
    { "name": "X-Client-Version", "value": "2026-01" },
    { "name": "Authorization", "secret": "apiKey", "prefix": "Bearer " }
  ],
  "secretFields": [{ "id": "apiKey", "label": "API key" }]
}
```

Put this object in `mcpSetup`, alongside the matching name and endpoint in the
proposal. The person enters only the missing secret in the inline connection
card. The card shows its ownership and uses native Connect verification and
storage, not an OAuth redirect. It never puts the key into chat, timeline events,
local storage, or React state. Losing actor identity or setup permission removes
unsent fields. The button verifies MCP initialization and tool discovery before
claiming connection success. Rejection keeps the configuration and asks for a
corrected key without saving a partial connection.

An authorized agent that already has the key uses **the same Connect lifecycle**
without posting a card. From a sandbox program, use the deployment-selected
Codemode module and `environmentCodemodeClient().sessionRequest`:

1. POST `/v1/workspaces/site-host/connect/attempts` with `providerId: "mcp-headers"`,
   explicit `ownership`, the `mcpSetup`, a durable `idempotencyKey`, and the
   application's normal `returnUrl` (not visited for key setup).
2. POST `/v1/workspaces/site-host/connect/attempts/{id}/advance` with the returned
   `expectedRevision`, a durable operation `idempotencyKey`, and
   `action: { type: "credentials", values: { apiKey: secretFromAuthorizedStorage } }`.
3. Retain the returned attempt ID and read that exact attempt after a lost response.
   An exact operation replay returns the existing receipt; it does not reconnect
   or probe again. Corrected credentials are a new operation, not a replay with
   changed input. Never print the secret or embed it in a tool invocation, source
   file, error, or command-line argument.

The accepted attempt must have `custom_mcp_setup_request` without an outstanding
review requirement and all three existing delegated permissions:
`connections:read`, `connections:write`, and `capabilities:manage`. These are
intersected with live session selection, capability-family restrictions, the
causal human's current membership, and deployment/organization policy. The
agent principal is not converted to a browser user: personal ownership derives
only from the exact accepted turn's recorded initiating human. Old catalogs
without the permission snapshot do not acquire new authority. Pause, Cancel,
attempt replacement, credential restrictions, and live revocation still fence
the final commit after network verification. No new permission is granted by
knowing a credential or by posting a proposal.

Both paths encrypt the native connection and install its ordinary connection
reference atomically with the completion receipt. `complete` plus
`integrationInstalled` and `mcpCapabilityId` proves setup, not admission to the
current frozen tool catalog. The card attaches the connector through the normal
versioned selection update, preserves other selections, and explains that tools
become available on the next message. If attachment fails after connection,
retry chat access only; do not ask for or submit the saved key again.

Search/reuse existing catalog connections first, including already-authorized
OAuth accounts. Adding another native account is distinct from retrying setup;
`reconnectAccountId` replaces only an explicitly chosen same-scope account with
version checks. OAuth/device consent remains its existing interactive branch
when actually needed. Prepared key setup cannot start OAuth, alter unrelated
credentials, or replace another person's account. No-auth servers use the
existing catalog installation flow, not an empty credential-header setup.

A workspace-owned key setup may take a vault reference instead of the key
itself (a header value such as `Bearer {{secret:Team/Example key}}`): the
connection is then a shared service connection that stores the reference and
reads the value from a workspace or organization vault only when it calls the
tool. Only a workspace admin who may use secrets adds one; a personal setup
can't. See [Shared service connections](secrets.md#shared-service-connections).

## Discovery bounds

Tool discovery shares a 4,096-entry allowance across the prepared catalog. One
provider may use that allowance; there is no separate 1,000-tool cutoff. Re-listing
replaces the provider's prior contribution rather than counting it twice. The
runtime still bounds each definition to 128 KiB, each provider list to 4 MiB,
and the aggregate to 16 MiB. It does not truncate an oversized list or silently
select a subset. A best-effort provider whose discovery fails contributes no
tools for that turn; successful authentication alone does not prove that its
catalog was admitted.
Connector-permissions discovery and explicit tool-name updates use the same
count allowance, so an admitted catalog can be managed without a lower cutoff.
Duplicate names and repeated pagination cursors remain rejected.

## Account parameters

Some servers require an identifier on most tools that the connected account
already fixes, such as the Atlassian site (`cloudId`). The runtime fills it in
(`packages/runtime/src/mcp-account-parameters.ts`). Each server adds only
declarative data, keyed by exact MCP URL like the account identity verifiers:
the parameter name, a read-only tool on the same server that lists the
account's values, and the fields holding each value and its label. Nothing
adds connector-specific prompt or tool-instruction text.

When the server lists that lookup tool, every tool that required the parameter
lists it as optional, with the same generic note on every server. A call that
leaves it unset (missing, empty, or a phrase with spaces, which no identifier
contains) gets the account's only value. If the account has several values, the
call isn't sent and needs no approval: the model gets a recoverable error
listing each name and id, recorded as not executed. Codemode gets the same text,
and the HTTP tool gateway returns it as a 422 with details code
`account_parameter_choice_required`. A phrase value that matches
one of those names case-insensitively picks it. Any other supplied value,
including one padded with whitespace, is sent unchanged, and a parameter the
tool already treats as optional is left alone. The values are looked up once
per attempt by the wrapper around the physical server, with a 10-second limit
that the caller's abort also ends. A failed or empty lookup sends the call on
unchanged, so the provider's own error reaches the model, and the lookup isn't
retried for a minute. Tools in recoverable operations, which dispatch exactly
one physical call, keep their schema and are never filled.

## Attached accounts

An enabled native connector can attach multiple authorized connections, including
workspace-owned connections and the current sender's personal connections. The
public `connectionAccounts` input contains connector/account pairs, not owners,
tokens, or delegation grants. Repeated connector IDs are valid when the account
IDs differ. An explicit set narrows that connector; an omitted set selects its
eligible accounts. The web composer keeps these controls inside Connectors and
blocks an explicit empty selection until an account is attached or the connector
is disabled.

A new message (a follow-up or a session's first message) is sent without a
picked account that stopped working since the sender's account list was
loaded, for example one whose sign-in expired and could not be refreshed
(`needs_reauth`, `revoked` or `error`). The pick is never replaced: that
connector keeps only the sender's other picks that still work, and with none
it runs without an account for the turn. The left-out pick is recorded in the
turn's internal `connectionAccountGaps` metadata, logged, and an expired
sign-in posts the account's reconnect notice on the chat. The turn's account
intent keeps every pick, so work continuing it narrows the same way. A pick the
sender can't see (an unknown, deleted or another person's account), one that
names another connector's account (whatever its status), or one for a connector
the turn doesn't use is still refused with the typed 422
`connection_account_selection_unavailable`. Personal GitHub and social account
picks keep their strict contract, because a repository or post can't be
attached without that account. The web composer keeps showing a lapsed pick as
"Reconnect required" and still sends.

The chat account list only controls attachments. Adding or connecting accounts
uses the connector's Capabilities page or a prepared inline Connect card.

### Where your own logins work

A personal (Only me) login belongs to its owner across the organization, but it
works for their messages only where they turned it on:

- Always in their Personal workspace.
- In a shared workspace when they turned it on there. A login starts on in the
  workspace it was added from. Connecting the same account again, or
  reconnecting it, from another shared workspace turns it on there too.
- Under each of the viewer's own logins, a connector's Capabilities page lists
  **Where it works**: every workspace they belong to in the organization, with
  a switch for each. The Personal workspace is always on. A workspace where
  they may not add their own things shows the switch off with the reason; a
  login that is on can always be turned off.
- When a chat asks for a connector whose login is off here, or a connector not
  set up in this workspace yet for which the person has one login of their own
  (on here or not), the Connect card offers it with one click ("Use it here")
  instead of a new sign-in. That sets the connector up for each person's own
  account when it isn't yet, and turns the login on here only when it is off.
  Where other people could use a shared connection, the card first asks who
  can use it, and offers the login once the person chooses "Only me".
- In a chat shared with the workspace, the owner sees one quiet line above the
  composer, "N personal connections in this chat", counting the accounts that
  are on. It opens a menu that says people in the workspace see what the agent
  does with them, with one switch per account. Off turns every connection of
  that account off in this workspace; on turns it back on with the same grant
  as **Where it works**. An account connected more than once is listed once.
  A row turned off stays in the menu until the chat is left. It never blocks a
  turn.

Turning a login on is the owner's standing `connection.use` grant for that
workspace (`always`, `workspace_shared`); it is not a per-chat approval. Other
people's messages never use someone's own login. Logins that are off in a
workspace are not attached to turns there, so the agent sees the connector as
not connected and offers the Connect card. Accepted turns keep the accounts
frozen at acceptance. Personal GitHub keeps its own per-chat repository choice.

Editing a queued message keeps its accepted accounts only when its own sender
resubmits it. When anyone else (another member, a workspace API key) edits and
sends it, it becomes the editor's own message: it runs as the editor, with the
editor's own logins and allowance, never the original sender's.

A waiting action runs on the accounts its message froze, whoever decides it,
so approving an action that runs on someone's own login is that person's
decision alone. Anyone who can control the chat may decline it, and actions on
workspace logins keep their ordinary rules. The owner's own requests count as
the owner: their signed-in session, their personal API key and a token issued
on their behalf (`asUser`). Another member, a workspace API key with no person
behind it, or someone else's Slack click gets `403` with
`details.code: "APPROVAL_REQUIRES_ACCOUNT_OWNER"` (and `details.accountOwnerLabel`
when known; the SDK's `isApprovalRequiresAccountOwnerError` checks it), whose message names the owner when known
("Only Alice can approve this action, because it runs on their own account.").
A tool review tells each viewer the same: `approvedBy: "account_owner"` with
`accountOwnerLabel` and only `reject` for everyone else, and
`approvedBy: "you"` for the owner in a chat shared with the workspace.

The same list serves a person's own logins, model subscriptions and machines:
`GET /v1/workspaces/:workspaceId/own-resources/reach?resourceKind=&resourceId=`
returns each workspace with `on`, `alwaysOn` and `canChange`, Personal first,
and `PUT` on the same path with `{ resourceKind, resourceId, on }` turns it on
or off in the path's workspace. For a machine that is on, `GET` also gives
`chatsUsingIt: { count, working }`: the caller's chats there that lose it when
it is turned off, and how many are working on it now. It is absent when they
can't be counted. `resourceKind` is `connection`,
`subscription_connection` or `connected_machine` (the machine's enrollment id).
Anything that isn't the caller's own answers `404`; turning a login or plan off
in its owner's Personal workspace answers `422`.

**My things** (account menu, or Settings under Your account) lists all of a
person's own logins, plans and machines in the organization together, each
with where it works, and opens the same switches.
`GET /v1/workspaces/:workspaceId/own-resources` returns that list: logins, then
plans, then machines, each with the same workspace rows as the reach endpoint.

Logins that existed before this rule start on in every shared workspace their
owner belonged to, so nothing that worked stops working.

One account is one login. Before connecting reused an existing login, turning a
connector on in a second workspace could save a second login to the same
account, with its tool choices split between the two. Migration
`1226_merge_duplicate_personal_logins.sql` merges those: logins of the same
person to the same server (exact MCP URL, provider, authorization server and
client) whose service verified the same account identity (Slack, Gmail, Google
Calendar, Google Drive and Atlassian) keep one login. The kept login is a working
one with the most scopes; another merges into it only when the kept login has
every scope it has. Its tool choices join the kept login's (strictest wins),
the kept login is turned on wherever it was, schedule pins and connector
references move to the kept login, and it is revoked with
`metadata.mergedIntoConnectionId`. A login whose identity is unknown, or that an
event trigger, vault, Knowledge sync, Site tool allowance or API Integration
depends on, is left for its owner to remove. Accepted turns and their audit
records keep the login they ran with.

The OAuth client is not part of an account's identity: the authorization
server's issuer and the verified identity are. A deployment that replaces its
registered client (for example its Google client) therefore still recognises a
login made with the earlier client as the same account: connecting again
reuses it, and reconnecting it is not an account mismatch. Migration
`1362_merge_duplicate_personal_logins_across_oauth_clients.sql` applies 1226's
rules without the client, merging the Slack, Gmail, Google Calendar, Google
Drive and Atlassian duplicates saved under different clients before this rule
(the services whose verified identity 1226 reads). Of two working logins it
keeps the one that refreshed most recently, since that proves its client still
works; a login a Slack agent depends on is also left in place.

A service's account check (its reviewed identity verifier) is read once more
when the first read times out or fails briefly, within the same bounded
budget, so one slow answer doesn't save a login without its account. Before a
new, verified account is refused as `account_reconnect_required`, the person's
live logins of that service whose account was never confirmed (at most three)
are checked again with their own saved sign-in, and each confirmed account is
recorded on its login; the connection is then decided from the stored logins
as before, so a login that still can't be confirmed keeps the refusal.

Google accounts also have a stable account ID. Gmail, Google Calendar and
Google Drive sign-ins record Google's OpenID subject as `metadata.googleSubject`
beside the verified email. They ask for `openid` as well as the service's
scopes (`openid` is not saved as a grant, so logins saved before it was asked
for still cover a new sign-in). The ID is read from the ID token Google returns,
verified with Google's published keys, or else from Google's tokeninfo for the
new access token; either is accepted only when its `aud` or `azp` is this
deployment's client. When both
logins have it, the ID alone decides: an account whose address changed (a
renamed Workspace user or domain) reconnects its existing login, and an address
now held by another Google account is a different account. Reconnecting names
the account to Google by its ID (`login_hint`) once it is recorded. If the read
fails, reconnecting a login that has an ID is refused as
`account_identity_unavailable` (its email alone no longer proves the account),
while other checks use the email as before. A login saved before the ID was
recorded is matched by its email, and reconnecting it records the ID; connecting
again when that reuses the login writes nothing. Nothing is backfilled, and no
other signal (such as a
send-as address, which proves only that someone once verified it) stands in for
the ID, so a login whose address changed before it recorded the ID is removed
and added again.

The database holds the same rule for every backend. A writer that verified
which provider account a connection is stores `connections.account_identity_key`
(`connectionAccountIdentityKey`: SHA-256 of the integration and the account),
and migration 1481 allows one live (not revoked) row per organization, owner (a
person, or a workspace for a shared connection) and key. OAuth MCP logins use
the provider, issuer, resource group and Google's account ID when recorded,
else the verified identity; Nango connections use the Nango integration and
the verified account; provider OAuth (personal GitHub and others) uses the
workspace, provider family and provider principal. A racing or legacy writer
that would add a second live row for the account fails as
`account_already_connected` instead. Connections whose account is not verified
(API keys, Fiken, vaults, auto-connected logins) have no key and keep their
per-writer rules. Rows saved before the key get it when they are next
connected or reconnected, and a credential replaced by a writer that sets no
key (a pasted token, an auto-connect) loses it, so it neither keeps the
account's slot nor vouches for that account later.

Reconnecting the same account into its row is not an authority change: when
the update carries the row's own key and its new grant includes every scope
the row had, `authority_generation` stays, so a turn accepted on the row
keeps using it with the new token. A row saved before keys existed counts
when the writer derives the same key from the stored row's own verified
account (`previousAccountIdentityKey`). A different account, fewer scopes, a
writer without a key, a revoke or a status change still advance it. The MCP
key includes the authorization server issuer and the identity the provider
verified (its account ID when recorded); if either changes between connects,
the key changes and that one reconnect advances the generation.

Provider OAuth keys are per workspace (the workspace is part of the key), as
those connections are. Reconnecting picks the live row of the provider
principal before any revoked duplicate.

### Shared provider grants

Some providers end a whole grant (one provider account and one OAuth client)
when any one of its refresh tokens is revoked or refused: Google ends Gmail,
Drive, Calendar and a Google Integration together when they use the same
client, in every workspace and organization. `OAUTH_GRANT_FAMILIES`
(`packages/db/src/oauth-grant-siblings.ts`) lists these providers: their token
endpoint origins, provider domains, `providerFamily` and the verified metadata
keys of the account ID and email. Siblings are matched by family, client and
account, never by provider domain or `account_identity_key` (which is per
integration).

- **Disconnect** destroys the stored tokens in the revoke write. Only after it
  commits, and only when migration 1611's deployment-wide check answers that no
  other live (not revoked) connection anywhere may hold the grant (the same
  family, the same or an unknown client, and not provably another account;
  unknown identity counts as the same account), does
  `apps/api/src/integrations/oauth-grant-revocation.ts` call the provider's
  RFC 7009 revocation endpoint. The check returns only yes or no, and the
  decision is logged without tokens. While the check is not granted, or when it
  fails, the grant is kept.
- **A refused refresh** (`invalid_grant`) of such a provider looks up every
  other active connection that may hold the same grant: the same token
  endpoint, the same known client and the same account (Google's account ID
  when both have one, else the email), at most 100. One token's refusal
  doesn't prove the grant ended (a password change, the per-client token cap
  or an unused token's expiry ends only that token), so the broker then
  refreshes each one with its own token under its own refresh lease and
  version check, detached from the failing request. Only a connection whose
  own refresh is refused moves to `needs_reauth`, through the normal path
  (provider adapter, or the generic transition with
  `SHARED_GRANT_REFUSED_ERROR`), and its owner is told once without a turn,
  since no chat of the refused connection carries another owner's notice. A sibling that still works stays connected with fresh tokens.

Migration 1611 creates both definers withheld from the runtime role (the
previous release rejects a grant on a definer it doesn't know). Migration 1680
grants them once that release is the previous one, and pins the families they
accept in SQL: the family arguments must be exactly the Google family, so an
EXECUTE holder can't match connections by metadata keys it chooses. Adding a
provider family therefore takes a migration that pins it first. Rows with no
stored account identity stay conservative: they block a revoke and are never
marked. A self-hosted install whose runtime role owns the functions (it ran the
migrations itself) already holds EXECUTE, so both checks are active there as
soon as 1611 runs.

An exact `connectionRef.connectionId` remains pinned to that account, including
custom API instances. Multi-account selectors are unpinned; the explicit
`accountSelection: "all_eligible"` mode cannot be combined with a connection ID,
host authority, or account-specific selected resources. Existing exact
configurations are not silently converted to selectors.
Legacy unpinned selectors retain their existing eligible-account behavior.
New catalog OAuth/API-key enables explicitly select this mode. Reconnects retain
an existing selector or exact pin; adding an account never silently converts an
existing exact installation into a selector.
Slack's reviewed Web API bridge retains the official MCP catalog/OAuth identity
and native accepted-account authority. It requires actual reported user scopes,
normalizes legacy comma-packed grants, and uses scope-filtered discovery rather
than authenticating to Slack's hosted MCP endpoint. The shared database quota and
bot context limits are described in [Slack](slack-bot.md#unlisted-pilot-and-rollout).

The dedicated Slack account setup enables a previously disabled stock Slack
capability with this selector after successful account connection. Bot setup and
reconnects of already-enabled capabilities do not rewrite their bindings.

Admission resolves credential-free `mcpAccountBindings`. Each binding retains its
canonical connector ID for policy and a stable account-qualified runtime route
for execution, alongside its exact native connection reference and readable
account label. Personal bindings additionally retain the verified sender;
workspace bindings never acquire a personal owner. The account-qualified routes
are separately visible to tool discovery, so selecting a tool also selects its
account. Missing or revoked accounts do not fall back to another identity.

Creating a session revalidates inherited workspace account identity. Agent-created
work copies its parent turn's accounts, and a shared account among them may have
disappeared, need reauthorization, or have changed authorization generation since.
The new session then runs without that connector, the same way the parent's own
turn skips it, and keeps every other account. Nothing is refreshed, added or
substituted, and personal accounts keep their own fence. Only an account that
lapses concurrently, between this check and the session insert, is still refused
by the fence: the first-party tool returns
`session_create_connection_selection_unavailable` with `retryable: false`; HTTP
creation returns `SESSION_CREATE_CONNECTION_SELECTION_UNAVAILABLE` (409).
Unknown database failures remain generic.

Initial turns and follow-up messages resolve the same executable connector
policy before freezing accounts. Workspace-default connectors participate even
when absent from the stored creation snapshot; explicit lists and connector
exclusions still limit the accepted accounts.

Starting voice freezes eligible accounts under the authenticated request's
authority on its durable lease. Live delegations and the final transcript
handoff copy that exact snapshot, including after automatic lease expiry.
Historical leases remain unmodified; new connections do not widen an existing
call's authority. Physical provider use still checks live membership and
connection revocation.

Each accepted turn also records its account intent: whose personal accounts it
may use (the person who sent it, or nobody for work without a person behind it)
and which accounts that person explicitly picked. Work that continues a turn,
such as a goal continuation, a wait wake-up, a command or child result,
informational input delivered into it, or a compaction-only turn that compacts
after it, carries the same intent and resolves it again when it is claimed,
exactly as that person's next message with the same picks would be resolved
now (a compaction-only turn has a few exceptions of its own, described under
manual compaction in `docs/context-compaction.md`). A reconnected or newly
connected account is therefore used, and a revoked one is not. A picked account that can no longer
be used is never replaced by another account: the connector keeps the person's
other picks that still work, as a new message would. A connector whose picks
all stopped working (`needs_reauth`, `revoked` or `error`) stays in the
continued turn with no account bound; one whose picks can no longer be found
or used for another reason (for example the account was deleted) is left out
of it. Each left-out pick or connector is recorded in
the turn's internal `connectionAccountGaps` metadata. A carried intent that names someone other than the continued turn's
person resolves shared accounts only. A child session carries its parent turn's
intent, so its own continuations resolve for the parent's person. Messages and
Steers from another agent still act with the sender's accepted accounts, and a
scheduled occurrence keeps the accounts it was accepted with. Turns accepted
before account intent existed have none, and work continuing them keeps copying
their exact accounts.

The accepted binding set is still frozen per turn and follows queued work and
scheduled occurrences. New empty sets mean no authenticated account routes;
historical absent/null sets retain the legacy execution path. Scheduled tasks
never save resolved accounts: each fresh occurrence resolves the execution
owner's current accounts when it is accepted, and that accepted set is then
fixed for the occurrence and its retries. Delivery copies the exact accepted
receipt even if a shared account has since lapsed. Credential resolution and
provider requests still reject an inactive or different account generation;
the stale receipt cannot block later inputs or authorize a replacement account.

**Risk:** a turn without a binding set (absent or null, from before bindings were
recorded, and work that continues such a turn) has no fixed account. Each call
uses whichever eligible account is connected when it runs, so connecting a
different account changes the account that turn's remaining calls use. Send a new
message after changing accounts to get a turn with fixed ones.

Only a person can pin accounts
(`pinnedAccounts`) on a schedule that starts its own session; a pin narrows
only its own connector. Removing an MCP tool also removes its pins. Pins for
unselected tools are rejected. When a pinned account can no longer be used, the
occurrence runs without that connector and records it in `degradedAccounts`;
it never retries another identity. With `pinnedAccountsRequired` the
occurrence is refused with `connection_account_unavailable` instead.

A connector configured for a turn that runs without its tools is never
silently missing. The turn's own input carries one notice naming each such
connector with a plain reason category: not in this turn's registry
(`not_available`), no account accepted with the turn (`no_account`, for
example a personal sign-in not yet usable in the workspace after a membership
change), accepted accounts that no longer fit its setup
(`account_setup_changed`), or a superseded sign-in (`unsupported_sign_in`).
An account whose address (`provider_domain`) changed after the message was saved
is such a case: the message still starts, and only that connector is left out
until the next message a person sends.
Tool search and tool listing report the same connectors in
`unavailableSources`, beside connectors that fail to connect or list at run
time; a setup refused a credential there says why (for example an expired
sign-in or a personal sign-in not usable in this workspace) instead of a bare
HTTP 401, for remote and built-in connectors alike. An account's entry starts
with its connector and account name, since its route id says neither. A setup whose address gave no answer says which way (this deployment
could not find the address, its network rules do not allow it, or the
connection was refused or timed out), that it is not a sign-in problem, and
that every turn tries the address again; a server that answered keeps its HTTP
detail. The notice is a new item of the current turn and never changes text
an earlier request sent. Connectors the agent configuration excludes are not
reported.

An account whose refresh grant the provider rejected (status `needs_reauth`)
is named, not hidden. The turn that first finds it broken posts one inbox
notice to the person who started that turn, deduplicated per connection. The
turn notice lists accounts that need reconnecting with the day they stopped
working, and `capability_catalog_search` returns them in `setup.reconnect`.
`capability_authorization_request` with that `connectionId` (chosen
automatically when exactly one account fits) posts a card that reconnects the
same account rather than a fresh Connect, which the already-connected account
would refuse. An account added in another workspace is reconnected there.

A connector's own server can refuse the credential too, and nothing but a new
one fixes that. One refusal can still be a passing fault, so the first, when a
turn connects or lists its tools, is only saved as a setup diagnostic with its
time. A second one at least ten minutes later, with no working setup in
between, moves the account to `needs_reauth` in the same way: no later use
sends the credential, and the person is told once
(`packages/db/src/connections/credential-refusal.ts`). This counts as a refusal:

- **401** for a key, or for an OAuth token that has no refresh token. An OAuth
  token with one is refreshed instead, and only the refused refresh stops the
  account.
- **403 for a key, when the answer says the key isn't accepted**: an
  `invalid_token` challenge, or a short text that names the key or token
  (`packages/runtime/src/mcp/credential-refusal.ts`).

A 403 that says anything else (nothing at all, a firewall's HTML page, a limit,
a blocked address, a missing scope) and every 5xx or timeout keep the account
in use, as does any answer to one tool's call. So does a key read from a vault:
it can be replaced there without this connection changing.

This never stops a connection an embedding product set up, since its users have
nowhere to reconnect it. Only one that a signed-in person added and last saved,
in a workspace that isn't a product's, can stop. Credentials the host resolves
itself, or sends with a session, never reach this code.

Only the credential decides whether an account needs reconnecting. When this
deployment refuses the connector's address or cannot find it (DNS answers that
the host does not exist), setup keeps the account `active` and saves one of
the safe `MCP_DESTINATION_CONNECTION_ERRORS` diagnostics in `last_error`,
guarded by the exact version it resolved and without advancing the authority
generation. Connect refusals, timeouts and 5xx answers change nothing at all.
Every later setup tries the address again, and the first one that gets any
HTTP answer from it clears the diagnostic. Connection settings show the
diagnostic beside the account. Migration 1698 moved the accounts an older
release had put in `error` for these two diagnostics back to `active`.
Later workspace participants cannot borrow the
prior sender's personal accounts. Results posted in a shared session remain
visible to that session's participants.

Dedicated first-party surfaces, such as personal GitHub repository access and
Google Drive publication, retain their existing specialized selection contracts;
they accept at most one account per specialized surface. Generic MCP account
attachment does not broaden those permissions.

The current-human HTTP/SDK and public MCP gateways project these same stable
account-qualified routes from the viewer's live eligible connections. A Site's
retained identities intersect this projection exactly; canonical connector IDs
never substitute for a requested account. Service gateways expose workspace
accounts only. Generated API adapters retain each route's exact connection and
live authority generation. Gateway requests rebuild the projection, and provider
requests still revalidate the bound connection.

The former host-specific credential callback is removed from API and worker
startup and from the core package. The direct workspace tool gateway also uses
the native connection engine. Host-provenance references are rejected; their
opaque IDs are never treated as native connection IDs.

The host binding/delegation/resolver HTTP routes and corresponding SDK methods
are removed. `OPENGENI_HOST_MCP_CREDENTIAL_RESOLVERS_JSON` no longer configures
the runtime. Do not register a callback or copy a host binding into a native
connection reference. Provision an ordinary connection and select it explicitly.

Existing session attachments are not implicitly migrated by account selection.
An authorized host can replace their saved binding in place using the
[standalone native-account replacement](session-mcp-servers.md#standalone-native-account-replacement)
operation, retaining the session's history and files. This requires a quiescent
session and exact destination/version preconditions; accepted work is unchanged.

See [product integration](product-integration.md),
[connection authority](design/connection-authority-delegation.md), and the
[architecture map](architecture.md) for native ownership and execution behavior.

## Which client a refresh uses

Every OAuth connection records the client its refresh authenticates with, in
the server-written `connections.oauth_client` column
(`packages/db/src/connection-oauth-client.ts`):

- **A client this deployment configures** (`{"source":"operator"}`: Slack,
  Microsoft Dynamics, Fiken, personal GitHub, or an entry of
  `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON`). The connection names the client
  by key, with its client ID and the token endpoint the connect flow used.
  Every refresh reads the current secret and auth method from settings, never
  from the stored credential, so a rotated secret takes effect without a
  reconnect, and sends them only to the recorded token endpoint (and, for a
  provider with a fixed token endpoint origin, only there). A client that is
  no longer configured fails the refresh as temporarily unavailable; a
  replaced client ID needs a reconnect.
- **The connection's own client** (`{"source":"connection"}`: dynamic client
  registration, a client ID metadata document, a client the person entered, or
  a credential saved directly), with the client ID and token endpoint the
  credential had when it was bound. Refresh uses the client ID, secret, auth
  method and token endpoint stored with the connection. It never uses a
  configured client's secret, and a stored value that equals a configured
  client's ID or secret is never sent as a secret.
- **A custom API sign-in app** (`{"source":"custom_api_app"}`: a member's
  sign-in to a custom API, docs/capabilities.md, "Custom API sign-in"). The
  connection names its workspace's app for its own provider domain
  (`custom_api_oauth_apps`), with the app generation, client ID and token
  endpoint the sign-in used, and stores no client secret. The token endpoint
  is in the binding only: the credential's `token_endpoint` is the non-URL
  `opengeni:custom-api-app`, and the binding is matched against the
  credential alone, never metadata. A release from before this binding (a
  rollback, an older worker in a rolling deploy, or a self-hosted API updated
  before its worker) parses no binding, falls back to the connection's own
  client, and stops at that value before any request (a stored value wins
  over metadata there too). It leaves the connection active (refresh failed,
  not needs-reauth) instead of sending the refresh token without the app's
  secret, or to a `tokenEndpoint` written into metadata, and the next release
  that knows the binding refreshes it normally. A new sign-in carries no
  client ID or token endpoint over from the connection's metadata. Every refresh reads the app's current
  secret and auth method under the refresh lease, so an administrator's
  rotation takes effect without a new sign-in. Refresh fails closed, before
  any request, once the app is removed (even if it is set up again, which
  gives it a new generation) or names a different client ID or token
  endpoint: the provider refuses the old refresh token anyway, so the
  connection moves to needs-reauth and the member signs in again. The access
  token already issued stays usable until it expires. HTTP Basic client
  authentication form-encodes the client ID and secret first (RFC 6749
  section 2.3.1); a refresh asks again for the scopes the server granted at
  sign-in (`refresh_scope`), not only the scopes the API document declares
  and never more than were granted.

A client ID alone never selects a configured client. Callers cannot choose the
binding: only the server's own connect flows record a configured client or
a custom API sign-in app, and
an OAuth credential saved or replaced through the generic connection APIs is
always the connection's own client.
Every process that refreshes connections (API and worker) needs the configured
clients' settings; the stock Helm chart gives both the same secret.

Connections saved before this column existed have no value. Until the backfill
below records one, refresh decides such a row the same way the backfill does: a
configured client only when the stored token endpoint lies at that provider's
fixed origin, or, for clients without one, when the stored secret is that
client's current secret; otherwise its own client. A binding whose client ID or
token endpoint no longer matches the stored credential (a release from before
the column replaced the credential) is decided the same way, and the backfill
records the new decision. A stored value that is absent is no mismatch for a
configured client's binding, nor a stored token endpoint of
`opengeni:custom-api-app` for a custom API sign-in app's.

Connect flows store no copy of a configured client's secret. Releases before
migration 1886 refreshed only from such a copy, so the release that added the
column still wrote it. A release that stores no copy therefore must not serve
alongside a release from before migration 1886; the rolling release's previous
release (the pinned production baseline) already has it. The backfill is not
needed for refresh: a row it never bound still holds the copy its release
wrote, and refresh decides it from that as described above.

After a release with migration 1886 has fully rolled out (no older API or
worker still serving), run the backfill with the API's settings and the
migration owner's database URL. It binds every OAuth connection and removes
the configured client secrets stored in credentials, so they no longer sit in
the stored credentials and every refresh need not decide the row again. Run it
again after the release that stopped writing the copy has rolled out, to
remove the copies written in between. Skipping it loses no connection; it only
leaves those copies in place. Without `--apply` it only reports counts, including
`unprovenConfiguredClientIds`: connections whose stored client ID equals a
configured client's but which nothing ties to that client. It is idempotent.

```bash
OPENGENI_MIGRATIONS_DATABASE_URL=<migration owner URL> bun run db:backfill-connection-oauth-clients
OPENGENI_MIGRATIONS_DATABASE_URL=<migration owner URL> bun run db:backfill-connection-oauth-clients -- --apply
```

## Native instance registration

This heading is retained for historical deployment links. Migration 0463 and its
corrections are historical schema steps, not instructions to register a resolver
with the current API. Existing migration bytes and historical records are not
rewritten by the runtime cutover.

## Remaining cleanup

Internal host compatibility types and persistence remain pending removal.
The unused host credential broker and its callback-only tests are removed;
native physical-request authorization has its own runtime regression test.
The unused DB registration/resolver adapters and automatic child, causal and
scheduled host-authority capture are also removed. External identity-link
capture remains independent and retains its lifecycle tests. Historical inbox
records still participate in batching comparisons but create no new host
authority. Historical tables and applied migrations are not deleted here.
Public session/task admission no longer captures host selections and rejects
the retired selection field. Remaining internals do not restore the removed
worker or gateway callback execution paths. This is not a claim that every old schema object has already
been removed.

The former host-admission rollout flag is also removed. Host-owned references
are rejected at startup and on capability/session admission; setting the old
environment variable cannot reactivate that execution path.

An external credential supplier may later be supported as an adapter behind the
same connection model. That optional adapter is not implemented by this cutover
and must not recreate a separate registry, ownership or selection framework.
