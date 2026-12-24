# Capability Catalog

Opengeni exposes a workspace-level Capabilities control-plane read model for external MCP/API integrations, Skills, and Plugins. Capability is a UI and discovery umbrella, not one runtime type or one generic enable/disable lifecycle.

Adding integrations is member work: installing and removing Plugins and API
Integrations, adding custom MCP catalog entries, turning on any catalog
integration that is not on yet (with a personal or a shared account), and
configuring an installed integration's facets and sources need
`connections:write`, which ordinary Members hold, or `capabilities:manage`
(`INTEGRATION_SETUP_PERMISSION` and `canAddIntegrations` in
`packages/contracts/src/personal-integration-setup.ts`). A member's add is
create-only: it never changes an installation that is already on, turns back
on one an admin turned off, rewrites or shadows an existing catalog entry, or
picks a server's tool ID, and the organization's integration policy (its
allowlist, and `personalIntegrationSetup: "admins"`) still decides.
What stays integration administration (`capabilities:manage`): connector and
session-MCP tool permissions (Allow/Ask/Block), `autoApprovedTools` and any
explicit MCP `requireApproval` other than `true`, changing an integration that
is already set up (updating a plugin or a custom API to a new revision,
reconnecting or rebinding a shared account, or turning a server back on), and
turning one off for everyone.
A member removes only what they added themselves: a plugin
(`capability_plugin_installations.installed_by_subject_id`, which an update
hands to whoever updated it), an API integration account, or a source or
setting (`integration_facet_bindings.created_by_subject_id`, which adding a
removed one back hands to whoever adds it). Anything an admin, another person
or no recorded installer added is removed only by integration admins, who
remove anything (`canRemoveIntegration` in `packages/core/src/access`); a
member's other removal gets the usual `capabilities:manage` 403. The plugin,
API integration and facet lists return `canRemove` for the caller, and the UI
offers Remove from it; an API integration the organization serves here is
`canRemove: false`, since it is managed in the organization's settings. A
custom MCP server added in the workspace is removed with
`DELETE …/capabilities/:id/installation`, which deletes its installation and
keeps its catalog entry, connected accounts and tool rules. A member removes
one they turned on, while it is on
(`capability_installations.installed_by_subject_id`, which turning it on again
or changing it hands to whoever did so); one an admin or another person turned
on, one with no recorded installer and one an admin turned off stay with
admins. `GET …/capabilities` returns `canRemove` on each item for the caller.
An integration admin deletes a custom MCP server that is not on, such as one
whose first Connect failed and so has no installation, with
`DELETE …/capabilities/:id`: its catalog entry and any installation go;
connected accounts stay. `canRemove` is true for admins on such a server.
Turning a server off for everyone (`POST …/capabilities/:id/disable`) stays
with admins; servers a plugin brings go with their plugin, a server the
organization serves here is turned off here instead (`canRemove: false`), and
servers configured in settings aren't removable. Shared-workspace admins
satisfy it through the existing admin wildcard; a managed human receives it
directly for their private personal workspace without receiving the broader
member-management or API-key-delegation powers of `workspace:admin`.
Workspace Skill authoring, review, install, import and removal instead require
`documents:manage`, which ordinary Members hold: workspace Skills are shared
team content.

The catalog merges:

- immutable, reviewed curated skill-library entries (`source: "library"`)
- external MCP servers managed through `OPENGENI_MCP_SERVERS`
- manual remote MCP entries added through the API or web app
- reviewed integrations.sh snapshot imports stored as global `source: "registry"` catalog rows
- public remote MCP servers discovered from the official MCP Registry

Native Opengeni product surfaces are deliberately absent from the installable catalog. The internal `opengeni`, `files`, and `docs` MCP carriers, Documents, Scheduled Tasks, GitHub repository resources, Sandbox Environments, and Sandboxes remain available through their owning runtime and product surfaces; they are never manufactured as enabled catalog rows. Agent discovery may return a separate native connection recommendation, such as GitHub owner consent, without adding that recommendation to the workspace catalog.

Every catalog item includes a typed `lifecycle` projection and a bounded list of supported `actions` (`install`, `connect`, `configure`, `update`, `repair`, `disconnect`, `uninstall`, or `inspect`). The legacy `enabled` fields remain a compatibility projection while clients migrate; provenance such as `built_in` never implies lifecycle state. External configured MCPs are reported as deployment-managed and inspect-only.

1Password is a built-in connection, not an imported registry row. It appears in
the default Connections list and agent search even before an account is connected.
Its catalog and chat setup actions open Secrets, where a person enters a service
account token, selects ownership, and chooses vaults and their access modes.
Chat setup opens in a new tab to preserve the conversation. It never uses generic
MCP enablement; catalog imports and production data repairs are not required.

## Runtime Behavior

Fresh native connection setup uses the current actor's Connect catalog readiness
for the deployment and workspace. Pending or failed checks do not offer setup;
existing account management remains available. The stock Figma remote connector
is withheld until Opengeni receives approved-client access: Figma permits only
clients in its [MCP catalog](https://www.figma.com/mcp-catalog/), as described in
its [access documentation](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/).
Existing enabled connections and manually configured endpoints retain their
ordinary management and authority boundaries.

Remote MCP capabilities with a streamable HTTP endpoint are executable. Enabling a remote MCP first performs an MCP initialize/list-tools probe. If the probe succeeds, Opengeni stores a `capability_installations` row and the API/worker merge that row into the runtime MCP server list for new sessions, follow-ups, and scheduled tasks. A workspace may store `sessionToolDefaults` for sessions and scheduled sessions created without an explicit `tools` key. Workspaces without that override include available configured and enabled capability MCP servers by default. An existing exact override remains exact; `inheritConnectedMcpServers: true` additionally includes current and future connected MCP servers while preserving the selected built-in `files`/`docs` defaults. The web editor preserves built-in overrides when changing connector defaults. An explicit tools list (even an empty one) is taken verbatim. If the probe fails, the API returns `422` and the capability stays disabled, so a stale, down, or auth-only endpoint never breaks agent turns at runtime.

Tool selection is durable session state. The composer’s **+ → Connectors** menu
contains connected apps, with available connections on by default. A normal
session stores excluded connector ids while continuing to inherit the workspace
connector inventory, so disabling one app does not freeze all future connections.
Existing explicit, inherited-fixed, and legacy session policies remain exact;
the next attempt reads the persisted policy. Follow-up Send and Steer requests
do not carry a private one-turn tool list.

Built-in runtime tools are not exposed as granular workspace preferences. They
follow the existing deployment and workspace policy; removing the settings UI
does not rewrite stored restrictions. **Settings → Agent learning** owns scoped
knowledge retention and instruction/skill improvement defaults, independently of
tool availability and action approvals.
**Settings → General → New session defaults** controls whether workspace defaults automatically
include connected apps or retain an exact connection list. Connector changes
preserve the existing built-in defaults and temporarily unavailable selections.
These controls set defaults for new sessions; they do not revoke an existing
session's stored tool selection. Workspace-default sessions also refresh the
connected-app inventory at each attempt, while session exclusions and exact
session restrictions remain authoritative. The public API remains exact: an explicit
session policy may omit `files`. The mandatory internal `opengeni` carrier is
never presented as an app.
Provider-native web search remains available independently of this MCP policy.
Its search, open-page, and find-in-page response items settle from their own
provider status and render before the answer they informed; they do not wait for
a separate function-tool output event.

MCP tool refs are strict by default. A newly submitted bare `{ "kind": "mcp", "id": "docs" }` must name a server configured for this deployment, and a runtime connect/list failure fails closed when the turn demands that server's catalog or a tool. Startup eagerness is independent: only an exact session ref with `"eager": true` makes connection and schema admission a first-model-request barrier. A client can mark a ref `{ "kind": "mcp", "id": "context7", "optional": true }` to make it portable: if the deployment does not configure that server the ref is skipped during validation, and if the server is configured but unavailable at runtime it is skipped for that turn with a warning. Persisted refs have a separate turn-time safety rule: if a previously valid server is later disconnected, disabled, or removed from the runtime registry, Opengeni preserves that selection in the session's effective-policy audit projection but omits it from executable tools for the turn. The model receives a bounded system notice naming the unavailable server and must not claim to have read or updated it, so one disappearing integration cannot trap every later chat turn in an `Unknown MCP server id` failure loop.

An optional connection-backed MCP whose credential is unavailable during
`initialize` or `tools/list` is setup availability, not proof that the user
asked to use that integration. Opengeni skips it without emitting a
conversational `tool.auth_needed` card. A concrete `tools/call` authentication
failure still emits the actionable event with its tool name, and historical
tool-less setup events remain available to debug/audit projections rather than
the chat transcript.

The deployment-provided `codex_apps` registry follows the same durable policy
only when connected apps are enabled and the workspace has one explicit,
currently authorized Apps credential designation. Workspace-default sessions
receive it as an optional MCP. Explicit and inherited fixed policies include it
only when selected. No designation means no Apps server and no credential
fallback. Apps authentication is independent of the inference model,
subscription, quota, allocator, rotation, pin, lease, and cooldown, and it never
widens the model-visible tool policy. Runtime authorization is rechecked before
each Apps request; ownership and mutation rules are detailed in
[`mcp-surfaces.md`](mcp-surfaces.md).

### Personal workspace extension

A Personal workspace extends its owner's organization for that one person. In
the owner's Personal workspace, agents and the Connections page also get the
MCP connectors behind the owner's own active **Only me** (subject-scoped)
connections made in other workspaces of the same organization. Nothing is
copied: `personalWorkspaceExtensionMcpServers`
(`packages/core/src/domain/personal-workspace-connectors.ts`) derives them on
every catalog read, session create, approval-policy read and worker claim.

- A curated catalog connector uses its catalog definition; the origin
  workspace's installation config does not follow. A custom MCP uses the
  origin workspace's enabled capability whose connection reference matches the
  connection, including that workspace's tool settings for it (allowed tools,
  timeout, caching and approvals). Workspace-held credential headers and
  host-authority references never follow; the carried server always binds the
  owner's own subject-scoped account.
- It applies only in the subject's canonical Personal workspace, only to that
  subject's own active subject-scoped connections in the same account, and only
  while the owner is still a live member of the origin workspace (rechecked
  each time, so removing the connection or the membership leaves nothing).
  Workspace-scoped connections and other people's connections never follow.
- Personal's own installation of the same capability, enabled or disabled,
  wins. The organization integration policy must allow each connector under
  the key the owner's own setup of it in Personal would check: a dedicated
  adapter's key (`gmail`, `google-drive`, `google-calendar`, `slack-personal`)
  for those curated connectors, `custom:mcp` for other catalog connectors, and
  `custom:mcp` (plus any dedicated key) for workspace-defined custom servers.
  Shared workspaces are unchanged.
- The Connections page lists a carried connector as connected, labelled
  **From <workspace>**; it is managed in the origin workspace. Its owner can
  still set its approvals in Personal, stored for the Personal workspace like
  any of its own connectors.
- When the owner's account behind it stops working (`needs_reauth`, `error`
  or `revoked`), the catalog keeps listing it, through the listing-only
  `includeLapsed` opt-in, as not runnable (`runtime.available: false`,
  readiness `attention`), so it shows as needing reconnecting rather than
  vanishing, and is never a default tool or offered as ready. Nothing runs or
  binds it. A new chat or tool-policy change that still names it is accepted
  and keeps it chosen but not run until it is reconnected; a new chat's first
  turn records an `account_inactive` gap for it. Any other unknown connector id
  is still refused.

API Integrations follow the same rules
(`personalWorkspaceExtensionApiIntegrations`): a curated definition (for
example Outlook, OneDrive or Teams) or a workspace's own OpenAPI or GraphQL
service installed in the origin workspace is carried when its instance is
bound to one of the owner's own active **Only me** accounts there. An API
Integration holds one instance per account, so Personal's own instances sit
beside carried ones; only an instance Personal already has for the same
account, or a server id it already serves, wins. The policy key is the curated
definition's id, or `custom:<protocol>` for a workspace-authored one. The
integrations list (`GET /v1/workspaces/:id/integrations`) marks a carried
instance with `personalExtension`; the Connections page labels its account
**From <workspace>** and leaves Reconnect, Remove and its settings to that
workspace.

MCP event sources are not carried yet.

## Changing a custom server's address

An integration admin moves a custom MCP server added in the workspace with
`POST …/capabilities/:id/address`, from the server's page or as an app action.
It stays the same connector: its id, tool names, tool choices, installer,
on/off state and connection ids are kept, and chats use the new address from
their next turn. (Creating it again instead gives new tool names and drops
every tool choice.) The request names the address the caller saw
(`currentEndpointUrl`); if the server has moved since, it gets a 409. The new
address is checked before anything is saved, and everything is saved in one
transaction (`moveWorkspaceMcpAddress`).

A saved credential reaches a new host only when the admin chooses it:

- A key follows a new path on the same scheme, host and port. For anything
  else the request sends `keepSavedSignIn: true` or a new key in `headers`,
  and is refused (422) without either.
- A shared OAuth sign-in is kept only with `keepSavedSignIn: true`. Otherwise
  the same connection needs signing in again, and its stored credential stays
  bound to the old address, so it can't be sent to the new one.
- An admin never moves people's own sign-ins. Each person signs in once at the
  new address, and that renews their existing connection when they sign in
  from the workspace it was added in, with the same account or at a server
  that can't tell accounts apart. Another account becomes a new connection.

The earlier addresses are recorded by the server in the catalog item's
metadata (`previousEndpointUrls`, which a client can't set). The first one
stays the key of tool choices for a server that has no connection. Services
with their own connector or sign-in, servers from a plugin, and a shared
connection that two connectors use are refused.

### Organization connectors

An organization owner or admin can add an MCP connector once for the whole
organization and choose where it works, instead of each workspace setting it
up. Each organization connector is either a reviewed catalog connector or a
custom remote MCP server (name and streamable HTTP endpoint), and stores how
turns sign in to it:

- `each_person`: everyone connects their own account to the server's OAuth,
  as with a workspace connector enabled for personal accounts. Google's MCP
  servers only allow this.
- `auto_connect`: everyone has their own account, but Opengeni connects them
  the first time they use it, with no sign-in screen: the organization's
  Opengeni issuer signs an ID-JAG for them and the app, which trusts that
  issuer, issues their token. Only for MCP servers whose authorization server
  accepts the JWT bearer grant, checked before adding
  (`checkOrganizationConnectorAutoConnect`) and tested with
  `testOrganizationConnectorAutoConnect`. See
  [Integrations design § 5.5](integrations-design.md#55-auto-connect-opengeni-as-the-id-jag-issuer).
- `organization_key`: request headers held by the organization, probed and
  then stored encrypted exactly like
  [credential headers](#credential-headers). The API returns header names only.
- `none`: a server that needs no credentials, probed when added.

The sign-in mode is fixed once added; remove the connector and add it again to
change it. Availability uses the same reach as organization model keys:
`allowedWorkspaceIds: null` means every shared workspace, a list means only
those shared workspaces, and `allowPersonalWorkspaces` separately decides
whether members' Personal workspaces get it. A list may only name this
organization's shared workspaces (`422` otherwise).

In a workspace it reaches, an organization connector behaves like an enabled
connector of the workspace's own. It appears once in the catalog with
`lifecycle.managedBy: "organization"`, the detail **From your organization**
and `metadata.organizationConnector` (`id`, `generation`, `login`, `source`).
Agents get it in name order among the workspace's own connectors, with the
same server ID a workspace setup of the same connector would have, so tool
names don't change when a connector moves between the two. A catalog connector
keeps its catalog approval floor; a custom one has none, as for a workspace's
own custom server. When a person shares their own login made through it, that
login carries into their Personal workspace like any other
([Personal workspace extension](#personal-workspace-extension)).

An owner or admin moves a custom server to another address in place with
`POST /v1/organizations/:organizationId/connectors/:connectorId/address`
(see [Changing a custom server's address](#changing-a-custom-servers-address)).

The workspace's own installation of the same capability, on or off, always
wins:

- A workspace manager (`capabilities:manage`) can turn it off for that
  workspace with the ordinary disable action. That stores a turned-off
  installation marked as the override; the catalog then shows the connector as
  available, **Turned off in this workspace**. An enable request with an empty
  body turns it back on by removing the override.
- An admin's enable request that brings its own setup (connection reference,
  headers, config or metadata) for a catalog connector creates the workspace's
  own installation, which then replaces the organization's in that workspace.
  A custom organization server has no definition outside the organization's,
  so that is refused with `409`.
- Anyone connecting their own account to an `each_person` connector (a
  subject-scoped OAuth reference to the same provider, with no pinned account
  or resources) uses the organization's setup; an admin doing so creates no
  workspace installation either.
- A member's personal setup (`connections:personal`) never adds a workspace
  installation over the organization's and never turns back on one an admin
  turned off here.

Administration is organization-level and needs no workspace:

| Route | SDK method |
| --- | --- |
| `GET /v1/organizations/:organizationId/connectors` | `listOrganizationConnectors` |
| `POST /v1/organizations/:organizationId/connectors` | `createOrganizationConnector` |
| `PATCH /v1/organizations/:organizationId/connectors/:connectorId` | `updateOrganizationConnector` |
| `DELETE /v1/organizations/:organizationId/connectors/:connectorId` | `deleteOrganizationConnector` |
| `POST /v1/organizations/:organizationId/connectors/api-integrations/preview` | `previewOrganizationApiIntegration` |
| `PUT /v1/workspaces/:workspaceId/integrations/:capabilityId/organization` | `setOrganizationApiIntegrationHere` |

A create request names exactly one of `capabilityId` (catalog), `custom` or
`apiIntegration` (below), plus `login`, `headers` (only with an MCP
`organization_key`), optional `allowedTools` and `availability`. A change sends
`expectedGeneration` with any of `availability`, `allowedTools`, `status`
(`active` or `disabled`), `headers` (MCP organization key only, probed again)
and `apiKey` (API integration organization key only); a stale generation
returns `409`. Removing a connector stops it in every workspace at once.

#### Organization API integrations

An organization connector can also be an
[API integration](#protocol-neutral-api-integrations) (`kind: "api"`): a custom OpenAPI or
GraphQL API, or a reviewed definition the organization's policy allows. The
admin previews it first with the same sources a workspace previews
(`previewOrganizationApiIntegration`, which may take an `apiKey` used only to
read an API that needs one to describe itself), then adds it with
`apiIntegration: { source, expectedRevisionId, expectedContentSha256 }`. The
source is compiled again and must still be the previewed revision (`409`
otherwise); the compiled revision is stored, so every workspace it reaches runs
exactly what was reviewed. How turns sign in must fit how the API
authenticates: an API with no authentication takes `none`, an OAuth API takes
`each_person`, and a key or HTTP API takes `each_person` or `organization_key`
(`422` otherwise). An organization key is `apiKey`: placements (header, query
parameter or cookie, with an optional prefix such as `Bearer `) stored
encrypted, decrypted per request and sent only to that API, never refreshed or
retried when rejected. With `each_person`, a turn runs it through the
person's own active Only me connection to the API's provider, of the kind its
authentication takes; without one, the person's turns don't get its tools.
The connector's `apiIntegration` summary returns the protocol, how the API
authenticates and its tools; keys are never returned.

In a workspace it reaches, it lists among the workspace's API integrations
under the instance key `organization` (reserved: a workspace install,
uninstall or uninstall preview with that key returns `409`), marked with
`organizationConnector` (`connectorId`, `login`, `auth`, `enabledHere`). A
workspace manager turns it off for that workspace, or back on, with
`setOrganizationApiIntegrationHere`; one turned off still lists, with
`enabledHere: false`. A workspace's own instance of the same capability wins
there. Adding one checks the organization integration policy with the
definition's key for a reviewed definition, or `custom:openapi` /
`custom:graphql`; a restricted policy narrows an `auto` source to the custom
protocols it allows. Storage is the same `organization_connectors` table
(migration `1199_organization_api_integrations.sql` adds `kind`, and `1200_validate_organization_connector_kind.sql` validates its check).

Only signed-in organization owners and admins, and agents acting for one,
manage organization connectors; the database checks the person's live
organization role in every change. Organization API keys are refused (`403`).
Adding one, or saving one that stays on, is an acquisition under the
[organization integration policy](organization-integration-policy.md) with
the `custom:mcp` key, as for a workspace's own MCP setup; an organization key's
headers also follow the EU-only content-flow rules. Storage is
`organization_connectors` (migration `1175_organization_connectors.sql`), with
row security serving each workspace exactly the connectors that reach it.

In the app, owners and admins manage them under **Organization settings >
Integrations > Connectors**: add one from the catalog or by server address,
choose how people sign in and where it works, turn it off everywhere, change
where it works, replace its organization key or remove it. In a workspace, the
connector's page shows **Turn on for this workspace** when a workspace manager
turned it off there; members without `capabilities:manage` are told to ask a
workspace admin.

### Credential headers

MCP servers that require request headers (for example an `Authorization` bearer token) are enabled by passing the headers in the enable request:

```bash
curl -X POST "http://127.0.0.1:8000/v1/workspaces/$WORKSPACE_ID/capabilities/mcp%3Asecure-mcp/enable" \
  -H 'content-type: application/json' \
  -d '{"headers":{"Authorization":"Bearer <token>"}}'
```

The probe runs with those headers, and on success the values are stored encrypted (AES-256-GCM under `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`, like hosted vault values) on the installation. At runtime the worker decrypts them and sends them only to that MCP server. The API never returns header values - installation responses expose the stored header names only. Re-enabling without a `headers` field reuses the stored credentials; passing `headers` replaces them.

Registry entries that declare required headers are tagged `requires-credentials` and cannot be enabled until the declared headers are supplied.

Header values given here are stored as written: a `{{secret:…}}` reference is not resolved. To keep a server's key in a workspace or organization vault, connect it as a shared service connection instead (an admin's **Add a shared key**, or the connect flow with ownership `workspace`); Opengeni stores the reference and reads the value only when it calls the tool. See [Shared service connections](secrets.md#shared-service-connections).

The generic `capability_catalog_items` and `capability_installations` tables are
MCP-only. Skills, Plugins, and Integration Definitions are projected
from their dedicated authoritative ledgers, and their mutations use their
type-specific preview/install/configure/uninstall flows. Clients must not infer
one universal Enable action from catalog membership.

### Protocol-neutral API Integrations

Reviewed first-party local bridges implement the shared static contract in
`packages/capabilities/src/mcp-bridge.ts`. They expose a strictly validated
descriptor with 1-32 exact HTTPS destinations.

The descriptor identifies catalog identity, actual complete Connection/host/no
credential authority, tool-surface class, destinations, and safe-read-only
replay policy, but grants no authority. Generic static-adapter selection rejects
ambiguous matches and keeps provider matching out of the catalog importer,
OAuth client/profiles, and web row/page components. Google Drive uses a reviewed
hybrid descriptor: official remote MCP tools plus
Opengeni REST extensions under one selected personal Connection. OpenAPI and
GraphQL Integrations retain their local MCP adapters and do not claim this
reviewed bridge descriptor. Compiler-wide OpenAPI destination governance remains
separate work. See
[`design/first-party-mcp-bridges.md`](design/first-party-mcp-bridges.md).

OpenAPI 3.0/3.1 and GraphQL endpoints use an immutable preview-before-install
flow. Curated Integration Definitions cover Microsoft
Outlook Mail/Calendar/Contacts, OneDrive, SharePoint and Teams; Gmail and Google Drive use catalog MCP
connections. For other APIs, a general OpenAPI URL, GraphQL endpoint,
or auto-detected URL creates a workspace Definition through the same contracts. Preview performs
bounded, pinned source discovery, compiles stable tool identities and safety
metadata, reports the required authentication without returning credentials,
and returns the exact revision id and SHA-256. Install re-fetches the source and
returns `409` if either immutable fact changed, so unreviewed tools are never
installed from a stale preview.

The Microsoft Graph definitions read one commit-pinned copy of Graph's OpenAPI
document (`MICROSOFT_GRAPH_OPENAPI_PIN`, a msgraph-metadata commit URL plus its
SHA-256), never the moving upstream branch, so their tools change only when the
pin is reviewed and moved; a document whose digest differs is refused. `bun
scripts/graph-openapi-pin.ts` checks the pin, and `--diff <commit>` prints, per
definition, the reviewed operations a candidate lacks and the operations
entering or leaving each generic path scope. Each definition offers a reviewed
operation allowlist with hand-written names and descriptions (an allowlist entry
may name its own `operationId` and `requestPath`; path parameters follow the
request path). A definition may also opt in to `genericPathScope`: three more
tools find operations under its path prefixes in the pinned document and call
one by its concrete path, one tool for GET (read) and one for other methods
(change, Ask by default). The path must match an in-scope operation segment by
segment, each value is encoded into its segment, and the call takes the same
credential, redirect and response handling as any reviewed tool. Outlook Mail,
Calendar, Contacts and OneDrive opt in with their earlier prefix scopes.

Authenticated Integrations require an existing active Connection for the exact
provider domain. The selected Connection's Personal/workspace ownership and
required scopes are checked during install; caller-supplied ownership cannot
relabel it. Connections remain independently managed and are never deleted by
Integration uninstall. Direct, Plugin and migration ownership records
share the normalized component ledger, so uninstall preview identifies whether
the runtime adapter will actually disappear. Mutation uses the Plugin
installation version as an optimistic-concurrency fence.

The Capabilities page exposes this lifecycle as **Connect custom API**. The
default path accepts one URL or domain and detects OpenAPI or GraphQL; advanced
controls allow an explicit OpenAPI document/base URL or GraphQL endpoint/name.
Detection is non-mutating. If discovery reports authentication, the dialog
defaults to creating a new Personal or workspace Connection and also offers
only compatible active existing Connections for the exact domain and
ownership. An authenticated GraphQL preview is then retried through that exact
Connection. The final review shows the immutable digest, tools, safety and
approval policy, warnings, ownership, and account label before install.

Installed custom APIs appear as ordinary rows in the Connectors section's
Custom APIs list rather than the legacy generic “Add custom” catalog dialog.
Multiple named instances of one definition
remain independent (for example, `Linear - Finance` and `Linear - Sales`), with
their own Connection, stable runtime identity, selected tools, status, update
review, reconnect action, and instance-scoped removal. Updating preserves only
previously allowed tools that still exist; newly discovered tools are opt-in,
and an explicit empty selection is never interpreted as all tools. Readiness is
derived from the persisted authentication scheme: a no-auth API can remain
ready even when an optional Connection is attached, while authenticated APIs
never claim readiness when Connection data is unavailable.

API-key Connections may store bounded, validated header, query, and cookie
placements. The broker resolves those placements only for the exact provider
destination and local HTTP API adapter; query/cookie material fails closed for
remote MCP transport. Duplicate destinations, forbidden transport headers,
cookie injection, control characters, and oversized values are rejected before
the request URL or headers are mutated.

Curated API Definitions use one signed PKCE flow:

- `POST /v1/workspaces/:workspaceId/integrations/oauth/start`
- `GET /v1/integrations/provider-oauth/callback`

The start request names the Integration Definition and ownership and may name an existing
Connection for reconnect/incremental consent. Ownership is optional on the wire,
but a new Connection whose provider allows both ownerships must state one: an
omitted value is a 422 rather than a silent choice, because defaulting to
`personal` inverts the documented default and defaulting to `workspace` would
share a newly connected mailbox with the whole workspace. A reconnect keeps the
existing Connection's ownership. Requesting `personal` requires an authenticated
human — an API key, the `configured:` key, a service principal, or an agent
attempt is refused with a 422 rather than owning a personal Connection. Clients
are selected from
`OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` by authorization-server URL. The
retired native Drive source callback cannot establish new connections. Gmail
and Drive MCP use the separate `/v1/integrations/oauth/callback` flow and
the Google issuer entry; their scopes require their own applicable verification.
A Google Web application client must include its client
secret; a public client may explicitly use `tokenEndpointAuthMethod: "none"`.
Callbacks consume single-use state, recheck the start's Connect permission
(`connections:personal` for your own account of a reviewed definition,
otherwise `connections:write`), verify the
provider principal, require every Definition scope, preserve an existing refresh
token when the provider omits a replacement, and CAS-update or duplicate-safe
create the normal encrypted Connection. Emulator-backed tests are merge proof;
provider-live consent remains a separately labeled operational check.

In the web app, curated Definitions enter that flow with no account-naming
form: every curated Definition today is oauth2-only and already reviewed
(Official), so starting or adding an account is a single click that redirects
straight to the provider's own consent screen - that screen is the disclosure,
not a local step. `apps/web/src/components/capabilities/use-api-integration-accounts.tsx`
mints and preserves the exact instance key across a failed-start retry; the API
finishes the installation in the OAuth callback, and the account then shows in
its provider row's Connected accounts block. A local step exists only for an
*uncurated* Connector whose `oauth2` is not yet reviewed: one line naming the
domain, rendered by the shared `quick-connect-dialog.tsx` described above.

#### Custom API sign-in

A custom API (one created from an OpenAPI document or GraphQL endpoint) can
also let each member sign in with their own account instead of pasting a
token. A workspace administrator (`capabilities:manage`) sets up one OAuth 2.0
authorization-code app per API provider domain in `custom_api_oauth_apps`
(migration 2076, FORCE RLS): the authorization URL, token URL, client ID,
client secret, token-endpoint client authentication
(`client_secret_post`, `client_secret_basic`, or `none` for a public client),
the scopes to ask for, and whether to send the RFC 8707 `resource` parameter
(off by default). The secret is encrypted with the deployment's environments
key and is write-only: responses carry only `hasClientSecret`, an edit that
omits it keeps the stored one for the same client ID, and a new client ID
needs a new secret. Saving or removing an app is an admin act that asks a
browser administrator to confirm with a passkey where the deployment requires
it (admin step-up). Edits and removals compare the version the administrator
read; a removed app stays as a tombstone without its secret, so a version read
before the removal never matches an app set up again later. Saving refuses HTTP outside local and test deployments,
IP literals in private ranges, and local host names unless the deployment
allows private network targets (`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS`
or its host list); a public name that resolves to a private address is refused
again when the token request is made. Provider domains of built-in
integrations are reserved. The organization's integration policy must allow
custom APIs.

A member then starts a signed PKCE sign-in for that domain with an explicit
ownership (an omitted ownership on a new Connection is a 422), and only an
authenticated human may own a personal Connection. The start stamps the signed
`personalOwnerVerified` claim and binds the browser; the callback, shared with
curated definitions at `/v1/integrations/provider-oauth/callback`, re-checks
the start's owner through `requireConnectOwnerAuthority` before the code is
used and again before the Connection is written, consumes single-use state,
and refuses a start whose app changed in between (`client_unavailable`),
checking again with the app row locked `FOR SHARE` in the transaction that
writes the Connection, so an edit or removal during the token exchange voids
the sign-in. The result is an ordinary encrypted `oauth2` Connection
(`metadata.credentialRole: "custom_api_oauth"`) bound to the app
(`oauth_client` source `custom_api_app` with the app's `generation`,
docs/remote-mcp-credentials.md, "Which client a refresh uses") without a copy
of its secret, and with the token URL only in that binding (the credential's
`token_endpoint` is the non-URL `opengeni:custom-api-app`), so a release that
predates the binding never attempts its refresh (see there). Refresh uses the
existing token broker with the app's current
client, the scopes the server granted at sign-in (`refresh_scope`: the token
response's `scope`, or the requested scopes when it omits one, as RFC 6749
section 5.1 reads; it wins over the API document's declared scopes on the
install's reference and never asks for more than was granted) and, when
enabled, its `resource`. A reconnect whose token response carries no new
refresh token keeps the earlier one only for the same app generation, client
ID and token URL, the same ID-token account, a Connection still `active` (a
broker that stopped it after a definitive `invalid_grant` holds a refused
token), an earlier `refresh_scope`
that covers every scope granted now (RFC 6749 section 6 refuses a refresh that
asks for more), and the same `resource` sent on refresh (RFC 8707 section 2.2
lets a server limit a refresh to the resources first granted); otherwise the Connection is saved without one, and the callback
returns `renewal=unavailable` so the web app tells the member they will sign in
again when the access token expires. A new sign-in to an account the same
owner already connected (same ID-token account) continues on that Connection as
a reconnect, under the same rules, instead of adding a second one, but only
when the new grant keeps every scope that Connection holds (an install may need
them); a narrower grant leaves it untouched and fails with `narrower_grant`,
and a grant that would leave a renewable Connection without a refresh token
fails with `renewal_not_granted`. Only an explicit reconnect may narrow it or
drop its renewal. Such
Connections carry the live-account identity key, so the owner holds at most one
per verified account. Scope values split on spaces only, at
sign-in, in the app form and on refresh, since RFC 6749 section 3.3 allows a
comma inside a scope name. HTTP Basic client authentication
form-encodes the client ID and secret first (RFC 6749 section 2.3.1). Only
this flow writes the `custom_api_oauth` role: the generic connection APIs
refuse it on create and refuse to change such a Connection other than a
rename, so a reconnect always goes through the sign-in and its same-account
check. When the token response includes an ID token, its
tenant and object ids (or issuer and subject) label the account and guard a
reconnect against a different account (`account_mismatch`); they are never
authority. The Connection is then chosen for an install as any other, and a
personal one runs only through the turn's frozen delegation snapshot. Install
still requires every OAuth scope the API document declares among the
Connection's granted scopes (the token response's `scope`, or the requested
scopes when it omits one), so the app's scopes should name them the way the
sign-in server reports them.

Rotating an app's secret reaches every existing Connection at its next
refresh, without a new sign-in. Removing the app, or changing its client ID or
token URL, stops new sign-ins and makes every existing Connection's next
refresh fail closed before any request: the Connection moves to needs-reauth
and the member signs in again once an app is set up. Setting an app up again
after a removal gives it a new `generation`, so even the same client and token
URL never revive a sign-in made with the removed app. An access token already
issued keeps working until it expires.

This is per-member authorization-code sign-in with refresh, not an on-behalf-of
token exchange (such as Microsoft Entra ID's OBO flow): each member consents in
a browser once, and Opengeni never exchanges a member's Opengeni sign-in for an
API token.

In the web app, the **Connect custom API** dialog's authentication step offers
**Sign in** when the API declares OAuth (or before it can be read, a bearer
token) and its domain has an app, beside the paste-a-token fields. Sign-in
opens in a separate window and the dialog picks up the Connection that exact
sign-in created (the window reports its own attempt's result on a same-origin
`BroadcastChannel`, so another member's sign-in to the same API never counts,
and a window that cross-origin isolation severed from its opener still
reports), keeping its preview and tool choices. The dialog waits until the
result arrives, the member cancels, or ten minutes pass. An administrator sets up or changes the app from
the same step.

- `GET /v1/workspaces/:workspaceId/integrations/custom-oauth-apps` (`workspace:read`)
- `PUT /v1/workspaces/:workspaceId/integrations/custom-oauth-apps/:providerDomain` (`capabilities:manage`; `expectedVersion` to edit)
- `DELETE /v1/workspaces/:workspaceId/integrations/custom-oauth-apps/:providerDomain?expectedVersion=` (`capabilities:manage`)
- `POST /v1/workspaces/:workspaceId/integrations/custom-oauth/start` (`connections:write`)

Example: an API protected by Microsoft Entra ID.

1. In the Entra admin center, register an application for Opengeni (single
   tenant is enough). Under **Authentication**, add a **Web** redirect URI equal
   to the `redirectUri` the list endpoint returns (also shown in the dialog):
   `<OPENGENI_PUBLIC_BASE_URL>/v1/integrations/provider-oauth/callback`.
2. Under **Certificates & secrets**, create a client secret.
3. Under **API permissions**, add the API's delegated permission, for example
   `api://<api-application-id>/access_as_user`, and grant admin consent if the
   tenant requires it.
4. In Opengeni, set up sign-in for the API's domain with the authorization URL
   `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/authorize`, the
   token URL `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token`,
   the client ID and secret, `client_secret_post`, and the scopes
   `api://<api-application-id>/access_as_user offline_access openid profile`.
   Leave the `resource` parameter off: the v2 endpoints take the API from the
   scope, and a `resource` that disagrees with it is refused.

The normalized rows store the protocol-compiled revision, tools, Integration
and API Facets, Facet installations, and owners under FORCE RLS. They are the
only Integration Definition installation authority; generic API catalog and
installation projections are not written. At turn start, active installations are projected as
ordinary MCP servers and backed by an in-process local adapter. This preserves
the existing bounded lazy tool search, exact session policy, child and schedule
inheritance, approval/action policy, frozen Connection resolver, cancellation,
and auth-needed paths without sending MCP traffic to the provider API.

Safe OpenAPI reads and GraphQL queries may refresh an OAuth credential and retry
exactly once after a provider `401`. A mutation is never replayed after the
provider accepted the request path: Opengeni refreshes only for a future call
and reports the current outcome as unknown. Credential-bearing redirects remain
disabled and provider response bodies remain bounded.

The owning endpoints are:

- `GET /v1/workspaces/:workspaceId/integrations/definitions`
- `GET /v1/workspaces/:workspaceId/integrations`
- `POST /v1/workspaces/:workspaceId/integrations/preview`
- `POST /v1/workspaces/:workspaceId/integrations/install`
- `GET /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/uninstall-preview`
- `DELETE /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey`
- `GET /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets`
- `GET /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/browse`
- `PUT /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/source`
- `PUT /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey`
- `POST /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/pause`
- `POST /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/resume`
- `DELETE /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey`

One immutable Integration definition may have many active instances. Each
instance has a stable `instanceKey`, human-editable display name, collision-free
runtime MCP id, exact Connection/configuration, optimistic version, and owner
ledger. This supports two Gmail accounts, two Linear workspaces, or several
resource-scoped configurations without copying the schema or overwriting a
sibling. A personal instance's Connection may be rebound only by its exact
subject, and the replacement Connection must retain that same subject; workspace
administration alone never transfers it. Reconnect and uninstall operate on the
exact instance; the underlying Connection and shared definition survive unless
separately removed.

Provider adapters may also publish immutable generic facet definitions for
Inbound Triggers, Delivery Destinations, and Identity Links. Gmail and
Outlook expose mail or calendar trigger/delivery facets and connected-account
identity. Integrations give agents tools and access; they never import provider
content into Knowledge. Recurring work is an ordinary agent schedule that uses
the integration's tools. In the web app these live in
`apps/web/src/components/capabilities/integration-facets-panel.tsx`, mounted
per account entry inside the integration page's **Connected accounts** section
through the lazy `integration-account-facets.tsx` boundary. The panel is
scoped to exactly one `capabilityId`/`instanceKey`/`instanceVersion` and is
omitted entirely for a definition that publishes no facets. These definitions
are adapter-owned and cannot be invented or
rewritten by a browser request. Operators configure only a definition's bounded
schema on one exact Integration instance, inheriting that instance's exact
Connection and Personal/workspace authority. Configure, pause, resume, and
remove use caller UUID idempotency plus exact binding-version OCC. The public
projection includes the effective owner ledger plus an exact `directlyOwned`
decision for the requested capability/instance/facet identity; clients must not
infer current control from the presence of some unrelated `direct` owner. A
Plugin-, migration-, or other-direct-owned binding is read-only in the
direct Integration controls. Removing a direct owner reports when another
owner retains the binding instead of presenting the shared facet as deleted.
The projection reports only whether a provider cursor exists; page tokens,
delta links, and other cursor contents remain private durable state.
Integration definition upgrades migrate same-key facets without losing
configuration, cursor, lifecycle status, evidence timestamps, or owner edges,
and reject an upgrade that would silently remove a configured facet.

The Knowledge Source facet kind (`knowledge_source`, for example the former
Drive and OneDrive `drive-content` facets) was removed with integration
Knowledge sync; migration 1275 deleted its stored definitions and bindings. The
kind stays in the public SDK enum until the next major, and the facet browse
and source routes answer 410. Recurring Drive or OneDrive work uses an ordinary
agent schedule with the account's tools. See [Google Drive](google-drive.md) for the
Drive MCP connection and its access limits.
Generic browser editing refuses required object or array fields unless a
provider-specific flow owns them, so OneDrive and future rich schemas cannot be
submitted as silently incomplete primitive config.

The Definition inventory returns only safe public metadata (id, label, provider
family/domain, protocol, summary, requested scope names, and immutable facet
schemas/capability facts). Deployment OAuth client identifiers, secrets, and
provider cursors never cross this boundary. `/capabilities` renders that
inventory as exactly one provider row per integration, with every named account
instance folded into that row's **Connected accounts** block; “+ Add account”
always creates a new Connection/binding instead of replacing a sibling.

X and Reddit use the same multi-account model through a
first-party social provider adapter. Their catalog cards are
`provider_integration` projections derived from every visible Personal or
workspace `social_connections` row, not from one preferred singleton. The safe
summary publishes provider-specific connected, needs-reauth, disabled, and
total counts without Connection UUIDs. The detail view then lists exact visible
accounts for the selected ownership, with independent status, disconnect, and
add/reconnect actions. Mixed healthy and repair-needed accounts keep the card in
`needs_attention` without hiding the healthy rows.

New X and Reddit policies use provider-scoped first-party tool identities
(`x_*` and `reddit_*`). Each tool binds the provider namespace and requires an
exact matching connection before provider I/O; aggregate
`social_connections_list`, `social_posts_recent`, and
`social_daily_analysis_context` remain available for cross-provider analysis.
Legacy generic live/write `social_*` aliases remain compatibility-only during
rolling migration. The public capability kind remains the compatible `api`
contract value while item metadata and the web label identify the surface as an
Integration.

The web route keeps orchestration separate from catalog presentation.
`capability-catalog-sections.tsx` owns the typed discovery controls, Enabled
section, Browse states, registry fallback, and incremental window sentinel;
provider, source-package and connection workflows remain in their owning
components/hooks. The whole workspace-scoped data load lives in
`use-capabilities-catalog.tsx`, which fences every response on the exact client
and workspace it was requested for, so switching workspaces mid-flight can never
populate the new workspace with the previous one's connections, definitions, or
installed instances. Browse renders at most 48 catalog tiles initially and
advances in bounded windows near the scroll edge. Logos stay lazy, the custom-API
wizard and the per-account facets panel are code-split,
and filtering/searching remains client-local and deterministic after the single
catalog projection arrives - including the Custom APIs list, which answers the
same query as every other connector instead of ignoring it. Browser acceptance
exercises a delayed 5,000-row response, proves the initial window bound, and
checks responsive filtering alongside 320/375/768/1280/1440 light/dark,
forced-colors, reduced-motion, keyboard, coarse-pointer, and Axe states.

### Plugin packages

A Plugin is a bounded JSON manifest that groups existing safe component
lifecycles. Schema version `1` accepts at most 64 uniquely keyed components:

- a public `skills.sh` or GitHub Skill URL;
- a protocol-neutral API Integration source; or
- the id of an MCP server already configured by the deployment.

Plugins never embed arbitrary MCP endpoints, deployment header credentials, or
Personal Connection identifiers. A configured MCP with static headers or a
subject-scoped Connection cannot be auto-activated through a Plugin. An
authenticated API Integration instead names a normal active Connection through
the request's per-component `bindings`; the Connection remains independently
owned and is never deleted by Plugin uninstall.

Preview fetches the manifest and every referenced source through the existing
bounded pinned transports, resolves Skills to immutable commits, compiles API
Integrations to immutable revisions, and returns an exact component bill of
materials. Each BOM digest includes the component's immutable source facts, not
only its display metadata. Install repeats resolution and rejects manifest or
component drift with `409`, so a stale preview cannot authorize changed code,
tools, scopes, or deployment MCP configuration.

Install and update use a caller-supplied idempotency key plus an optimistic
installation-version fence. The durable operation journal checkpoints each
completed component. Until every component is present, the top-level Plugin is
`needs_attention` and none of its otherwise unowned child components enter the
runtime. Retrying the exact request with the same idempotency key resumes the
operation; reusing the key for a different request is rejected. Workspace-local
component advisory locks make concurrent Plugins converge on one child
identity. Multiple owners may share the same exact version, but a divergent
version is rejected while another direct, Plugin, or migration owner is
still pinned to the current version.

An update records a new immutable Plugin version, computes added/removed/
changed/unchanged component keys, and removes stale ownership edges only after
the replacement BOM completes. Uninstall preview returns named component impact:
`name`, `disposition` (`removed`, `retained`, or `inactive`), `retentionReasons`,
`remainingOwners` (`kind` and a scope-visible display `name`), and a visible
canonical `skillId` for Skills. `retainedByOtherOwners` remains the physical
ownership projection, including pending/repairing owners; it does not imply
runtime availability. Reasons are `other_owners`, `customized`, `re_scoped`, or
`registry_unavailable` (conservative retention when the head is not visible).
Owner names are resolved only within the current workspace; unavailable names
use a generic label, never another workspace's identity.

Preview and cleanup use the same Skill release classifier. Removing the last
source owner deactivates an untouched, source-managed workspace Skill, but keeps
customized or re-scoped active Skills and their history. `removed` means removal
from active use, not erasure of registry history. An already inactive Skill is
reported as `inactive`. `retainedComponents` in the removal result includes
customized/re-scoped Skills as well as physically shared components.

Installed previews include an opaque `previewToken`. Clients should send it as
`expectedPreviewToken` alongside `expectedInstallationVersion` and
`idempotencyKey` on DELETE. The backend locks child installations and visible
Skill heads, fences facet/owner changes, compares live ownership and Skill
revision/scope/status to the preview, and holds those locks through release.
Conflicting ownership writes use a nonblocking lock so they cannot introduce a
cross-owner lock-order cycle. Contention or changed impact returns HTTP
409 with `{ code: "plugin_uninstall_preview_changed", message, preview }`; review
the refreshed preview before confirming again. A rejected comparison performs
no removal and does not consume the idempotency key. Exact successful retries
replay the original receipt. Older callers may omit the token, but still receive
live classification and safe customization preservation; an installation-version
fence alone does not prove they reviewed the current Skill impact.

Cleanup carries the exact head set locked before comparison; it never widens
that set when another subject moves a previously private Skill into workspace
scope. Discovering a newly visible head aborts removal before acquiring that
head's lock or deactivating it, and returns the same refreshed-preview conflict.
The failed transaction contains no committed ownership or idempotency changes.

Uninstall removes only this Plugin's ownership edges and disables orphaned child
installations. It never disconnects or deletes a Connection, erases Skill history,
or adds service/API-key/agent authority to remove source-bound Skills. Removing
those sources continues to require the existing trusted human-session actor.

The owning endpoints are:

- `GET /v1/workspaces/:workspaceId/plugins`
- `POST /v1/workspaces/:workspaceId/plugins/preview`
- `POST /v1/workspaces/:workspaceId/plugins/install`
- `GET /v1/workspaces/:workspaceId/plugins/:pluginKey/uninstall-preview`
- `DELETE /v1/workspaces/:workspaceId/plugins/:pluginKey`

The list projection returns only top-level installed Plugin packages, never the
internal Plugin records that back direct Skills, Integrations, or MCP
components. It contains metadata and immutable/version facts only: Plugin key,
version, source URL, manifest digest, installation version, component count,
status, and timestamps. The SDK mirrors these as `listInstalledPlugins`,
`previewPlugin`, `installPlugin`, `previewPluginUninstall`, and
`uninstallPlugin`.

## Curated skill library

The default sandbox carries no Terraform, Checkov, social-marketing, or other domain methodology guidance. Those Skills live in the immutable curated library under `packages/runtime/src/curated_skill_library/` and stay uninstalled until explicitly installed through the normal Skill lifecycle. `packages/runtime/src/skill-library.ts` is the canonical list of reviewed entries: Azure Verified Modules, Checkov, Document Parsing, Refactor Module, Social Media Marketing, Terraform Search and Import, Terraform Stacks, Terraform Style Guide, and Terraform Test. The Document Parsing entry duplicates the bundled `document-parsing` guide that sessions already receive by default.

Uninstalled entries are not advertised in Skill search: `skill_search` returns no library results (its `library` array stays empty for older clients). The capability catalog still lists each entry as `skill:<id>`. An entry is installed through the human endpoint below or the agent `skill_install` tool with `library:<id>`.

- `id` is stable (`skill:azure-verified-modules` in the catalog).
- `metadata.libraryId`, `metadata.version`, `metadata.contentSha256`, `metadata.sourceCommit`, `metadata.sourceUrl`, `metadata.provenance`, `metadata.license`, `metadata.documentationUrl`, `metadata.compatibility`, and `metadata.upgrade` make provenance inspectable. `contentSha256` is a canonical whole-artifact digest over sorted normalized relative paths and the exact bytes of every recursively materialized regular file, not only `SKILL.md`.
- Entries are immutable. A changed artifact is a new version and hash. The human install endpoint requires the exact reviewed version and whole-artifact hash and returns `409` if the reviewed artifact changed; the agent `library:<id>` source installs the entry's current reviewed version.
- Installing a library Skill stores the exact files plus canonical version/hash/provenance in the normalized Plugin/Skill-Facet ledger. It does not attach vault items, credentials, MCP servers, tools, cloud permissions, tenant access, or model routing. The installed Skill joins the workspace Skill index like any other workspace Skill and is read server-side through `skill_read`.
- Installation loads the library artifact and verifies its whole-artifact hash; a missing entry, unavailable artifact, or hash mismatch fails closed and never substitutes a different version. Turns then read the installed revision's exact files from the Skill ledger, not from the runtime library.

Install the exact reviewed catalog version and hash:

```bash
curl -X POST "http://127.0.0.1:8000/v1/workspaces/$WORKSPACE_ID/skills/library/azure-verified-modules/install" \
  -H 'content-type: application/json' \
  -d '{"expectedVersion":"1.0.0","expectedContentSha256":"<reviewed-sha256>"}'
```

The resulting catalog row reports an installed lifecycle. Updating requires the
previewed installation version, and uninstall removes only the direct owner;
the Skill remains active when a Plugin still owns the same exact
artifact.

### Skill source precedence

The runtime keeps these sources inspectable and separate:

1. active workspace Skills, with direct, Plugin, or curated-library provenance;
2. inline per-session Skills;
3. repository-local Skills discovered at their real mounted path; and
4. native tool-bound Skills, included only when their required executable tools
   are present in the frozen attempt catalog.

The effective runtime selection reports source, version, hash, and reason
without exposing secrets.

Self-hosted/Connected Machine deployments may omit the curated artifact from their runtime image. Such a deployment omits the entry from discovery and cannot activate it; it does not download, substitute, or silently route the turn to Azure-hosted inference.

### Compatibility and migration

Skill-library installation is workspace-scoped through the authoritative
Plugin/Skill-Facet installation. Existing session rows do not contain a
per-session library pin, so resumed and newly created sessions use the
workspace's active exact-pinned Skill installations plus their
session/repository sources. This deliberately removes the former
deployment-default domain Skills rather than silently retaining methodology a
workspace never selected. A future per-session pin migration can preserve
historical library context for long-lived sessions if product requirements call
for that stronger continuation guarantee; it must use the same immutable
id/version/hash records and must not broaden authorization.

### Remote Skill imports

Workspace administrators can preview and install a Skill from a public
`skills.sh` URL or a GitHub repository/deep-folder URL. Preview resolves the
repository to an immutable commit, walks only the selected tree, rejects
symlinks, submodules, traversal, invalid UTF-8, duplicate paths, missing
frontmatter, and bounded-size violations, then returns file digests without
returning file contents. Install repeats source resolution and requires both
the previewed commit and whole-artifact SHA-256 to match; source drift is a
`409` and never installs unreviewed bytes. Preview also reports whether that
exact Skill is already installed and its current installation version.
Updating an installed direct Skill requires that optimistic-concurrency
version; omission is rejected and a stale version returns `409`, so two
administrators cannot silently overwrite each other's accepted source
revision.

GitHub reads are anonymous unless the deployment sets
`OPENGENI_SKILL_IMPORT_GITHUB_TOKEN`, which moves them from GitHub's shared
per-IP limit to the token's own. The token is only sent to `api.github.com`,
and with it every read first confirms the repository is public, so a token that
can see private repositories still imports only public Skills.

A deployment can turn public Skill search and import off with
`OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false`. The search, preview and install
routes then answer `404` without contacting `skills.sh` or `api.github.com`, a
Plugin with a Skill component is refused the same way and is left out of Plugin
discovery and the agent's `capability_catalog_search` unless the workspace
already installed it (a Plugin with only MCP servers is still offered),
`/v1/config/client`
reports `publicSkillSources: false`, and the web app hides the public catalog
and the import from a URL. Skills written or uploaded directly and the
built-in library are unaffected. See
[Outbound lookups](deployment.md#outbound-lookups).

The authoritative persistence model stores the immutable Plugin version, Skill
facet, exact text files, workspace installation, and component owners under
FORCE RLS. Runtime materialization revalidates the stored artifact and digest
before adding it to the same lazy `.agents/` Skill index as other active
workspace components, session, repository, and native tool-bound Skills. Uninstall is previewed and
optimistic-concurrency fenced: removing the direct owner retains the Skill when
a Plugin still owns it, and only the final owner removes it from later
turns. Migration `0233_skill_and_integration_authority_cutover.sql` preserves
exact active curated selections in this ledger, deletes every generic Skill
projection, and constrains the generic catalog/install tables to MCP rows.

The owning endpoints are:

- `GET /v1/workspaces/:workspaceId/skills`
- `POST /v1/workspaces/:workspaceId/skills/library/:libraryId/install`
- `POST /v1/workspaces/:workspaceId/skills/preview`
- `POST /v1/workspaces/:workspaceId/skills/install`
- `GET /v1/workspaces/:workspaceId/skills/:capabilityId/uninstall-preview`
- `DELETE /v1/workspaces/:workspaceId/skills/:capabilityId`

Configured MCP endpoint URLs are visible in the catalog. Do not put tokens or other secrets in `OPENGENI_MCP_SERVERS` URLs.

## API

List the merged catalog:

```bash
curl "http://127.0.0.1:8000/v1/workspaces/$WORKSPACE_ID/capabilities"
```

Search the official MCP Registry for public remote MCP servers:

```bash
curl "http://127.0.0.1:8000/v1/workspaces/$WORKSPACE_ID/capabilities/discovery/mcp-registry?query=social&limit=20"
```

This is the only request Opengeni makes to the registry, and only when someone
searches it. A deployment can turn it off with
`OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false`: the route then answers an empty
`items` list without contacting the registry, and the web app stops offering
the search. The stored catalog is unaffected. See
[Outbound lookups](deployment.md#outbound-lookups).

Add a public remote MCP server to the local catalog:

```bash
curl -X POST "http://127.0.0.1:8000/v1/workspaces/$WORKSPACE_ID/capabilities" \
  -H 'content-type: application/json' \
  -d '{
    "id": "mcp:example-mcp",
    "kind": "mcp",
    "source": "manual",
    "name": "Example MCP",
    "endpointUrl": "https://example.com/mcp",
    "category": "marketing",
    "tags": ["social", "analytics"]
  }'
```

Enable it:

```bash
curl -X POST "http://127.0.0.1:8000/v1/workspaces/$WORKSPACE_ID/capabilities/mcp%3Aexample-mcp/enable" \
  -H 'content-type: application/json' \
  -d '{"config":{},"metadata":{"enabledBy":"operator"}}'
```

If the MCP endpoint initializes successfully, the enabled MCP is returned by the workspace capability catalog and can be selected as a session tool in the web app. Configured MCP servers still come from `/v1/config/client`. If the probe fails, the API returns `422` and the capability remains disabled.

## Web Flow

The **Capabilities** page is the one setup page, with three tabs:
**Connections**, **Skills** and **Ready-made**
(`apps/web/src/components/capabilities/setup-tabs.tsx`). Each tab is its own
address: `/plugins?section=skills|ready-made` (no `section` is Connections).
Ready-made also takes `?kind=agent|app|skill` to show one kind. Older `?section=plugins` and `?section=gallery` links
open Ready-made, and `/capabilities` links keep working. Knowledge keeps its
own page (`/state`). The simplified interface's Capabilities page shows only
connections.

Every tab lists what you have first, then suggestions, in the same row
(`CapabilityCatalogRow`): logo or initial, name, one line and one action.
Rows you have show a status line in place of the description, with whose it
is where that is known ("Installed · Workspace", "Installed · Yours"), and no
glyph unless they need attention (`ConnectionInstalled`).

**Ready-made** lists ready-made agents (`packages/core/src/agent-templates`)
and reviewed library skills (`GET /v1/workspaces/:workspaceId/skills/library`,
SDK `listLibrarySkills`, every installable library skill with `enabled` once
added; the capability catalog lists only added ones), grouped by each item's own `team` (an agent
template's `team`, a library skill's `metadata.team`), alphabetically, with
items without one under **More**. One click adds an item through the same
paths as elsewhere: `createAgentFromTemplate` and `installLibrarySkill`. An
added item opens instead. Ready-made apps are on the Apps page
([app packages](app-packages.md#ready-made-apps)).

The **Connections** tab has two top-level sections: **Integrations** and
**Connectors**, both connections - something that holds an identity in another
product. Bundles (named collections of tools and instructions) show on
**Ready-made**.

The heading outline says the same thing: one `<h2>` per section. The Featured strip, the discovery controls, **Enabled**, **Custom
APIs**, and **Browse** all render *inside* the Connectors `<section>` element,
and Enabled and Browse are `<h3>`s under it - they are views of Connectors, not
surfaces of their own.

**Integrations** are built and run by Opengeni: Slack, GitHub, Outlook Mail,
Outlook Calendar, Outlook Contacts, OneDrive, SharePoint, and Microsoft Teams. These integrations receive
events, post as Opengeni, or hold their own identity in the other product.
Google Drive and Atlassian connect only through their hosted MCP servers; the
removed native source connections are not shown. Every integration's page renders through the same component
(`apps/web/src/components/capabilities/integration-page.tsx`) fed by one plain view-model
(`integration-view-model.ts`); one adapter hook per provider
(`use-slack-integration.tsx`, `use-github-integration.tsx`,
`use-outlook-mail-integration.tsx`, `use-outlook-calendar-integration.tsx`,
`use-outlook-contacts-integration.tsx`, `use-onedrive-integration.tsx`,
`use-sharepoint-integration.tsx`) maps
that provider's data onto the view-model and picks the content for the
viewer's role. There is exactly one row per provider, never one row per
account and never a separate control center: the shared multi-account layer
(`use-api-integration-accounts.tsx`) folds every curated `IntegrationDefinition`
instance a provider has (Outlook Mail/Calendar/Contacts, OneDrive and SharePoint) into that
one row's rolled-up state. The page contains no provider-specific
branch; every account/provider difference lives in the adapters.

GitHub's Options block includes the attempt-frozen action approval policy for
each available acting identity. `Create and update work`, `Submit reviews`, and
`Merge pull requests` each select Ask every time, Allow, or Block. They are
separate so autonomous pull-request creation never implies autonomous review or
merge. Your GitHub also has `Settings and deletions` (API group `sensitive`,
default Ask): what agents do with `gh` and Git that is hard to undo, such as
repository settings, secrets, environments, deletions and tag or
default-branch changes (see [`personal-github.md`](personal-github.md)). The
workspace app has no such group, and setting it for the app is a 400. The
stock UI reads and writes the public GitHub action-policy endpoints;
it does not mutate connector-policy rows directly.

- Connections, Skills, and Plugins share `CapabilityCatalogRow` from
  `@opengeni/react/connect`: icon, name, short description, and a decorative
  plus for available or quiet check for added. The whole row is one button;
  clicking the name or glyph opens that capability's own page (with a back
  link), not a dialog or side sheet. There is no separate glyph action. Normal state text is
  available to assistive technology; warnings, pending review, and unavailable
  states remain visible. Type, provenance, and component counts belong in
  details, not in the catalog description. A provider with several modes
  (for example, Slack bot or personal account) opens
  a provider page listing each mode, and each mode opens its own page. Hosts provide explicit health state;
  display labels never determine credential authority.
- The integration page (`integration-page.tsx`, rendering the same view-model
  the sheet used) has sections in fixed order, empty sections omitted: About,
  Where work starts, Access, **Settings**, Your data, then a collapsed
  **Technical details**. Connection facts sit in the aside card; **Access** is the scoped
  resources (channels, repositories, folders, projects and spaces) with
  exactly one edit affordance - for a multi-account provider this block
  becomes **Connected accounts**: one entry per account, keyed on its own
  `instanceKey` so a status change never remounts the row and steals focus,
  with a status dot (`ok`/`warn`), optional meta text, its own inline
  per-item actions (`Reconnect` only when that account is unhealthy,
  `Remove` always, confirmed before it destroys anything), and its
  per-instance **Facets** panel (below) expanded in place under the entry.
  A `+ Add account`
  edit-link sits in the block header;
  **Settings** holds the options as switches (and, where a setting is a choice, a compact
  select); tool names are a flat, purely informational, monospace list inside
  Technical details of
  the tool/function names the connection actually publishes (no toggles, no
  per-tool detail), populated only from an already-available cheap source
  (a stored allowlist) and omitted entirely when unavailable; header actions
  come from a closed set: `Reconnect` and `Disconnect` in the ⋯ menu when connected,
  `Reconnect` as the primary button when broken, `Connect <name>` when not connected,
  or a locked sentence when the viewer cannot change anything (a multi-account
  row with at least one account also uses the locked sentence, pointing the
  viewer at the Connected accounts block above instead of an ambiguous
  whole-row Reconnect/Disconnect). The locked sentence defaults to "A
  workspace admin looks after this integration. You do not need to connect
  anything."; an adapter may supply a truthful variant when the account
  needs its owner to reconnect. Provider limited-use
  disclosures (Google's OAuth disclosures) render in the fixed **Your data**
  section, and the connect/publish affordances reference them via
  `aria-describedby`.
- Role changes content, never layout. Anyone with connection management
  permission (`connections:write` or workspace admin) sees the Slack bot
  (installation facts, what Opengeni can see, and install/reconnect/disconnect);
  the reaction shortcut, knowledge destination, and decision publication options
  stay admin-gated on that page. Everyone else sees their own personal
  Slack account. Nobody is offered both. Deep provider dialogs (the reaction conversation
  picker and the Slack decision-publication settings) open from the Access block's
  single edit affordance or an option's action link.
- Adding an account to a multi-account provider (Outlook or OneDrive) is a zero-dialog, straight OAuth redirect - every
  curated `IntegrationDefinition` today is oauth2-only and already reviewed,
  so there is no account-naming form first. The one shared
  `quick-connect-dialog.tsx` component exists for the two authKind cases that
  do need a screen (`api_key`: one field, no scope bullet list; unreviewed
  `oauth2`: one line naming the domain), and is reused by account actions.
  Gmail and Google Drive use catalog Connectors rather than API integration definitions.

**Connectors** are MCP servers from the catalog, plus workspace-defined Custom
APIs (OpenAPI/GraphQL) - there is no third bucket. The existing `authKind`
field (`"none" | "oauth2" | "api_key" | "unknown"`) already carries every
behavioral difference the connect flow needs, so Custom API connectors use the
same single-row setup treatment as any other Connector.
Connection setup defaults to workspace ownership, with personal defaults for
mail, calendar, contacts and drive integrations. Both **This workspace** and
**Only me** remain selectable when the provider supports both. Gmail and
official Drive MCP connections are personal-only. The shared setup dialog explains that workspace
sharing uses the account or credentials the human authorizes. It stores
API-key credentials under each field's **wire header name**, never its human
label. Connecting does not silently install bundled Skills.
Inside that section a **Featured** strip of tiles driven by curated
`metadata.curation.featured` leads, followed by the searchable long tail: the
enabled catalog strip, then a **Custom APIs** list of already-installed
workspace-defined instances (`CustomApiSection`), then the Browse grid. The
enabled strip carries only `mcp`/`api` rows, so its one remove affordance is
**Disconnect**; removing a Skill lives in the Bundles section.

The Connectors search and kind filters are scoped to Connectors. The catalog is
narrowed to `kind: "mcp"` and `kind: "api"` items once
(`isConnectorCatalogItem` in `packages/react/src/app/lib/capabilities.tsx`) before the
Featured, Enabled, Browse, and count projections are derived, so no Skill,
or Plugin row can appear in any of them and the chip counts describe what
that grid can actually show. `CAPABILITY_FILTERS` therefore offers exactly
`All`, `MCP servers`, and `APIs`. Skills and Plugins have their own
search in the Bundles section below.
Catalog rows omit routine badges and technical metadata; provenance remains
available in details. Every tile uses the same single-action shared row as an
Integration, Skill, or Plugin. Custom API
*creation* (paste an OpenAPI/GraphQL source URL, preview, pick tools,
authenticate, create) stays its own multi-phase wizard
(`custom-api-setup-dialog.tsx`, reachable from the Custom APIs list's own
**Connect custom API** button) - that is a fundamentally different "define a
new connector from a spec" flow, not a catalog connect. Once created, a
custom API instance is an ordinary row
fed directly from `listApiIntegrations` filtered to
`definitionProvenance === "workspace"`, not a `CapabilityCatalogItem`; this is
a deliberately narrower fold-in than making custom APIs first-class catalog
citizens, to avoid touching unrelated `kind: "api"` catalog-builder behavior.

Open the **Capabilities** view in the web app to:

- filter and search the local catalog
- add and enable public MCP Registry results
- add and connect manual MCP integrations through the MCP-only catalog form
- detect, review, authenticate, and install custom OpenAPI or GraphQL APIs
- manage multiple named custom API instances, updates, reconnects, and removals
- import GitHub/skills.sh Skills through immutable file/commit review, then update or remove the direct owner under an installation-version fence
- install Plugin manifests through immutable manifest/component review, bind each credentialed component to one exact active Connection, inspect update diffs, and remove only Plugin-owned components
- select enabled custom MCPs in the agent composer

**Bundles** are Skills and Plugins: installable guidance and tools, distinct
from live Connections. The catalog uses the same row and detail page patterns
as the rest of Capabilities, with search and installed-state chips.
Curated Skills identify their reviewed library source; imported Skills and
Plugins show immutable source provenance. Unknown provenance is not guessed.

Imported Skills and Plugins open their own page with pinned identity, update
review, and removal actions. Catalog Skills open the catalog item page. Viewers see
the permission explanation instead of inactive administration buttons.

Skills and Plugins are excluded from Connector projections. Dialog inputs and
errors survive closing and reopening; mutation retries retain their exact
idempotency key. Changed Connection bindings require a new preview. A failed
Connection-list request is not treated as an empty inventory. Import and removal
dialogs open over the detail page, so only one modal is active.

The official MCP Registry is public metadata. Evaluate any server and its endpoint before enabling it in a workspace with sensitive data.

## Agent discovery and in-session authorization

Ordinary new sessions include two first-party Opengeni tools:

- `capability_catalog_search` searches the same merged workspace catalog as the
  Capabilities page. It returns bounded, secret-free descriptors and a live
  setup state; it never returns credential instructions, tokens, or raw catalog
  metadata. Search is deterministic, excludes untrusted registry rows, and
  prefers exact, enabled, verified, and built-in matches. It tolerates near
  spellings with a bounded edit-distance tier on names, provider domains, and
  tags (ranked below exact, prefix, and substring hits and flagged
  `approximate`), and matches workspace or operator entries without a provider
  domain by their endpoint's registrable domain. A miss never returns a bare
  empty result while the catalog has entries: `suggestions` lists the closest
  names so the agent checks them before saying an integration does not exist.
  Agents should search
  by the outcome they need (for example, `GitHub repositories`, `product
  analytics`, or `Slack notifications`) rather than guessing an MCP endpoint.
- `capability_authorization_request` posts one `tool.auth_needed`-style card to
  the current session for an exact catalog result. Calling it does not install,
  enable, connect, or grant anything. The exact turn attempt fences the event,
  and the signed-in human must confirm the provider domain and complete setup.
  Every result says whether a card is in the chat (`cardShown`, with its
  `eventId`). `tool_search` posts the same card itself, through this tool,
  when a search clearly names one integration the person can connect (see
  `docs/mcp-surfaces.md`, "Human integration setup in chat").
- An integration whose connections each need a value first (for example one
  environment's address) declares those connect-time inputs in
  `@opengeni/contracts/capability-connect-inputs`. Its catalog match lists
  them as `setup.connectInputs`, and its card asks the person for them, filled
  in with any `inputs` the agent passed that follow the entry's rule. The card
  adds the connection with `connectFor`, and the API applies the same rule.
- `custom_mcp_setup_request` posts a human review card for a remote HTTPS MCP
  endpoint not yet in the workspace catalog. The agent may propose a name and
  exact URL, but cannot register or contact the server. The signed-in human
  reviews/edits the address and creates a catalog entry with the ordinary
  `connections:write` permission; credential setup, enablement, and session
  tool selection then use the existing protected flows. Search the catalog
  first; API/GraphQL definition import remains its separate preview wizard.

The recommendation card resolves the catalog again at click time. A removed or
changed item is never authorized from stale event data. Compact cards keep the
provider identity visible while the first Connect action opens the same
centered setup frame used by Capabilities. Supported credential forms and
reviewed Skill setup stay in that dialog, with focus restored to the chat
opener on close. Reassurance and the action share the bottom
row on desktop and stack on mobile; verified completion uses the application's
neutral theme tokens. OAuth-backed MCPs use the normal provider redirect and
return to the same session, enabling the capability against the exact new
connection. API-key values go only to the protected connection API, never into
the event or model-visible tool result. Provider-specific prerequisites retain
their existing protected setup paths and permission checks.

The GitHub App card is the one card that can also add something to the chat:
after the workspace binding exists it lists the shared repositories, and **Use**
sends an ordinary human message carrying the composer picker's repository
resource through the same Send endpoint and validation. See [GitHub App workspace bindings](github-app.md#using-a-repository-from-the-conversation-card).

The deployment's reviewed API integrations (Outlook Mail, Outlook Calendar,
Outlook Contacts, OneDrive, SharePoint and, where the Teams rollout allows it,
Microsoft Teams) are also search results for agents, as `api:integration:<definition id>`
entries tagged only with names that mean Microsoft (Outlook, Hotmail, MSN,
Exchange, OneDrive, SharePoint, Teams), so generic requests such as "send an email" or
"schedule a meeting" keep finding Gmail or Google Calendar. They are offered
only when the definition is available in the workspace and the deployment's
OAuth client and encryption are configured. Their setup state is per person:
`ready` when one of the person's signed-in accounts has tools in the current
turn, `unavailable` when it is signed in but its tools load in the next turn
(or, in a chat with a fixed tool list that does not include it, until the
person adds it to the chat's tools), otherwise `authorization_required`,
including when the account's sign-in expired or was revoked. The card
(`SessionIntegrationCapabilityCard`, the same component in the console and in
`SessionConversation` / `OpenGeniChat` embeds, including session-proxy embeds)
always connects the viewer's own personal account, never a workspace account.
It starts a personal Connect attempt for a new account, or reconnects the
viewer's account if its sign-in expired (the most recently used one when there
are several). A revoked connection is left alone: the viewer chooses an account
in a fresh sign-in, without moving the old instance or its tools to another
account. An explicit reconnect in settings still requires the original account.
The card opens the provider sign-in in a popup from the same click and lets
the shared setup view install the definition's reviewed tools for that
account. It then selects them for the chat and asks the chat to
continue (`continueAfterCapabilitySetup`), so the agent resumes the request
without the person typing anything. The card shows the viewer's own state; in
a shared chat a teammate connects their own account, and the agent continues
only for the person whose request it was. When Microsoft reports that an
administrator must approve the app, the card shows the administrator approval
link with a copy button and a **Try again** action.
`ConnectPanel` shows the same help, including when the person left Microsoft's
"Need admin approval" page with Cancel: the attempt then ends `cancelled` with
the approval link stored in its error. A plain cancel that stores no link
closes quietly.

A sign-in popup started with `finishInPopup` ends on
`/v1/integrations/connect/finished`, a small page that closes itself, and an
administrator who opens the approval link lands on a short result page. The
API renders both outside any app, so set their wording in the deployment's
language with `OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON`, for example
`{"lang":"nb","signInFinishedTitle":"Du kan lukke dette vinduet","adminApprovedTitle":"Godkjent"}`.
The fields are `lang`, `signInFinishedTitle`, `signInFinishedBody`,
`adminApprovedTitle`, `adminApprovedBody`, `adminNotApprovedTitle`,
`adminNotApprovedBody` and `closeWindow`. Any field left out stays in English.

Installing a reviewed definition's tools for your own personal account counts
as connecting your own account, so it needs only `connections:personal`
(included in `connections:write`), not `capabilities:manage`: the instance
resolves credentials for that person alone. The card itself also needs
`sessions:control` to add the tools to the chat and continue it. A
workspace-owned account, a custom source, or binding an instance that is not
already bound to the same account needs `connections:write`. Where this client
cannot connect a personal account
(for example a shared service identity), the card says so instead of offering
Connect.

In `GET /v1/workspaces/:workspaceId/integrations`, `connected` is true only
while the instance is bound to a connection whose status is active. An
instance whose account sign-in expired or was revoked reports
`connected: false` but keeps its `connectionId` and `ownership`, so clients
can reconnect that account. `connectionLastUsedAt` is when the bound
connection was last used (null when never used or unbound); clients use it to
pick which of several disconnected accounts to reconnect.

Reviewed library Skills install for the workspace. Their source/version review
is available in the setup dialog; personal and conversation-only library
installation are not supported by this path. Completing setup makes the
capability available to subsequent authorized work, but does not automatically
replay an earlier tool call or submit a new agent message. Existing explicit
session tool policies remain exact and do not silently gain the two discovery
tools.

GitHub is the first fully specialized adapter. Search prefers the built-in
  native GitHub connection recommendation, checks the live workspace binding,
  and reports it ready only when an active owner-authorized installation exists. Otherwise the
human click mints fresh `github:manage` owner-consent state and carries only a
validated same-workspace session return path across GitHub redirects. The agent
never receives `github:manage`, an installation token, the signed browser state,
or a repository outside the durable allowlist. On success the browser returns
to the originating session and subsequent tool calls use the existing
host-owned GitHub authority.

## Google Drive MCP connection

An operator can serve Drive through Nango instead; reads then come from Drive
REST through the Nango proxy and `create_file`/`copy_file` are not offered (see
[`nango.md`](nango.md)).

Google Drive appears as one personal catalog MCP connection. Its reads, search,
downloads, copies and uploads use Google's official
`https://drivemcp.googleapis.com/mcp/v1` server. The same selected connection
also exposes reviewed REST extensions for file metadata updates, binary
content overwrites, moves, trash/restore/deletion, sharing and change-feed
checkpoints. It does not expose a separate publishing connection or native
source-sync toggle. Recurring work uses normal agent schedules.

`drive.readonly` and `drive.file` are required. Writes remain limited to files
authorized for the app; this is not permission to modify every readable file.
Native Docs/Sheets editing and ownership transfer are outside the extensions.
Mutation approval and the current selected-account checks apply to every tool.

Drive setup is off by default behind `OPENGENI_GOOGLE_DRIVE_MCP_ENABLED` until
Google preview enrollment, API/client configuration, applicable scope verification
and authenticated acceptance are complete. The common
`OPENGENI_GOOGLE_CONNECTOR_SETUP_ENABLED=false` gate pauses new Gmail/Drive
setup without changing sign-in, existing token refresh or ordinary schedules.
Gmail review and branding verification do not establish Drive data-access
approval. Setup verifies an authenticated read as well as tool discovery; the
public `tools/list` response alone is not evidence of working access.

Previous native Drive connections have a removal surface only. Existing source
jobs are blocked from new execution, while imported documents and run history
are retained. See [Google Drive](google-drive.md) for operator setup, supported
tools, limits and explicit replacement of old source schedules.

## Gmail MCP bridge

An operator can serve Gmail through Nango's managed app; the tool surface stays
the same and requests go through the Nango proxy (see [`nango.md`](nango.md)).

The reviewed Gmail connector uses Opengeni's REST-backed MCP bridge. Its
historical `https://gmailmcp.googleapis.com/mcp/v1` connection identity remains
stable, but setup, tool discovery, and execution do not contact Google's
Developer Preview MCP server. The reviewed tool surface uses three scopes,
asked for one step at a time (incremental consent):

- `https://www.googleapis.com/auth/gmail.readonly`, the only scope a first
  connection asks for (search and read);
- `https://www.googleapis.com/auth/gmail.compose`, asked for in the chat the
  first time a tool drafts or sends;
- `https://www.googleapis.com/auth/gmail.modify`, asked for in the chat the
  first time a tool organizes, trashes or imports mail.

All tools stay listed for the model. A tool whose scope the account lacks stops
before any provider request or approval, publishes an `insufficient_scope` auth
notice and returns a not-run error; the chat card's Allow reconnects the same
account for the base scope, the account's current Gmail grants and the missing
scope, never more than the three above. A plain reconnect keeps exactly the
grants the account already holds. Accounts connected before incremental consent
keep all three scopes.
Permanent message deletion requires a broader scope and remains unavailable.
Tool permissions use the selected account’s Allow / Ask first / Block choices;
connector recommendations are defaults. Gmail OAuth is handled by the ordinary
encrypted connection broker,
with a narrow Google
compatibility path: authorization requests ask for offline consent, Google
authorization/token origins are pinned, and the RFC 8707 `resource` parameter
is omitted from Google's authorization, token, and refresh requests. The MCP
resource remains stored in the encrypted bundle and bound to the runtime
connection.
Gmail, Drive and Calendar share one Google client per deployment, so none of
them sends `include_granted_scopes`: a Gmail token holds only Gmail scopes, and
the consent screen lists only what that connector asks for. A first connection
shows Google's account picker (`prompt=consent select_account`); reconnecting
an account sends its verified email as `login_hint` with `prompt=consent`, so
Google signs in that account rather than the one the browser used last.

Gmail connections are personal-only; every member connects their own mailbox.
Personal account selection is frozen for the initiating user's accepted work,
and another participant cannot borrow that account. Historical workspace-owned
Gmail grants remain available for cleanup but cannot be reconnected or enabled.
Gmail content added to a conversation
follows that conversation's visibility; account ownership does not change it.

Gmail is the single connector path for the provider: the catalog row's
`gmailmcp.googleapis.com/mcp/v1` resource is the connection and consent
identity, but every tool call executes against a first-party Opengeni bridge
over Gmail's REST API (`packages/runtime/src/gmail-rest-mcp.ts`), never
against Google's Developer Preview MCP endpoint directly. There is no
per-deployment toggle: the bridge is unconditional. This is also why Gmail has
no separate OpenAPI API-integration definition and no REST-adapter fallback
mode - both existed only while the bridge coexisted with a direct-passthrough
option; consolidated onto one path, they were removed rather than deprecated.

The catalog pins 37 tools in the reviewed surface, including original-message
and attachment downloads, draft editing/deletion, label management, inbox
organization, history, imports and settings reads. See [Gmail](gmail.md) for the
complete tool list, file receipts and watch setup. Sending and other mutations
ask by default, and explicit tool choices control whether they run or ask. The bridge's
credential broker binding permits only
`https://gmail.googleapis.com/gmail/v1/users/me/...`: it cannot call another
Google API or address another mailbox. Read-only calls may refresh after one
401 and retry once; a mutation (including both send tools) is never replayed
after an ambiguous provider response - it fails closed with an explicit
"outcome is uncertain" error instead of risking a duplicate send.

OAuth discovery reads Google's pinned OpenID metadata with PKCE S256 and uses
the deployment's registered client. After exchanging the authorization code,
setup requires a fresh refresh token, the reported `gmail.readonly` scope, and a
successful `GET https://gmail.googleapis.com/gmail/v1/users/me/profile`. Only
the verified mailbox email label is stored; counts and history identifiers are
discarded. The label does not replace the signed Opengeni owner authority.
Tool permissions use the bridge's static reviewed catalog. A failed grant or
verification settles the Connect attempt as failed without changing any
previous connection. Google does not guarantee a new refresh token on every
consent prompt; a response without offline access must be retried rather than
combined with a previous account's token.

Before importing/enabling the capability in a deployment:

1. Enable the Gmail API in the deployment's Google Cloud project, configure the
   OAuth consent screen, and create a **Web application** OAuth client. The
   hosted MCP preview and Gmail MCP API are not prerequisites for this bridge.
2. Register
   `${OPENGENI_PUBLIC_BASE_URL}/v1/integrations/oauth/callback` as an authorized
   redirect URI.
3. Set `OPENGENI_INTEGRATIONS_ENABLED=true`, configure the normal integration
   state/encryption secrets, and add the deployment-owned client:

   ```dotenv
   OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON='{"https://accounts.google.com":{"clientId":"...","clientSecret":"...","tokenEndpointAuthMethod":"client_secret_post"}}'
   ```

4. Before public launch, complete Google's required restricted-scope OAuth
   verification and any applicable security assessment. A Google project left
   in Testing can expire refresh tokens after seven days; reauthorization is
   then required even when the bridge is working correctly.
   All three Gmail scopes are restricted, including `gmail.readonly`, so
   incremental consent does not change this requirement; list all three in the
   consent screen's data access settings.
5. Run the normal reviewed catalog import, open **Capabilities**, search for
   **Gmail**, and select **Connect only for me**. The ownership choice is fixed:
   every member connects their own mailbox, and other workspace members cannot
   see or use it.

The fixed tool allowlist and approval defaults limit the broader Google grant.
See Google's [OAuth web-server guide](https://developers.google.com/identity/protocols/oauth2/web-server),
[Gmail REST reference](https://developers.google.com/workspace/gmail/api/reference/rest),
and [restricted-scope verification requirements](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification).

## Google Calendar bridge

An operator can serve Calendar through Nango's managed app; the tool surface
stays the same and requests go through the Nango proxy (see
[`nango.md`](nango.md)).

Google Calendar uses the same reviewed REST-bridge design as Gmail. The catalog
row's `https://calendarmcp.googleapis.com/mcp/v1` resource (Google's hosted
Calendar MCP URL) is the connection and consent identity, but setup, tool
discovery and execution run against Opengeni's bridge over the Calendar v3 REST
API (`packages/runtime/src/google-calendar-rest-mcp.ts`); the hosted server is
never contacted. OAuth discovery uses Google's pinned OpenID metadata, the
deployment's existing Google client, offline consent and no RFC 8707
`resource` parameter, exactly as for Gmail.

Opengeni requests three scopes and requires all of them to be granted:

- `https://www.googleapis.com/auth/calendar.calendarlist.readonly`
- `https://www.googleapis.com/auth/calendar.events`
- `https://www.googleapis.com/auth/calendar.freebusy`

Connections are personal-only; every member connects their own calendar, and
another participant cannot borrow the selected account. Setup requires a fresh
refresh token and a successful read of the primary calendar, whose email becomes
the account label. The broker binding permits only the calendar list, events
and free/busy paths under `https://www.googleapis.com/calendar/v3/`.

The catalog pins seven tools: `list_calendars`, `list_events`, `get_event` and
`find_free_busy` are allowed by default; `create_event`, `update_event` and
`delete_event` ask first. Writes are never replayed after an ambiguous provider
response, and updates are guarded by the event's ETag. Setup is off by default
behind `OPENGENI_GOOGLE_CALENDAR_ENABLED` and also respects
`OPENGENI_GOOGLE_CONNECTOR_SETUP_ENABLED`. Calendar scopes are sensitive rather
than restricted, so production use needs Google's sensitive-scope verification
but no security assessment. See [Google Calendar](google-calendar.md) for the
tool behavior, time-zone handling and operator setup.

## integrations.sh Snapshot Imports

The integrations catalog import pipeline is offline and reviewable. It never
live-consumes integrations.sh at request time. The reviewed source of truth is
the committed snapshot at `data/catalog/integrations-snapshot.json`. Updating it
is a PR workflow: run `bun run catalog:refresh`, review the snapshot diff, then
merge. The refresh reads the integrations.sh index (`api.json`), hydrates one
per-domain discovery document (`/api/{domain}/discovery`) for every distinct MCP
domain it lists because the index no longer embeds MCP endpoints itself, and
then probes every candidate endpoint with an MCP `initialize` request. Only
endpoints that answer as MCP (a JSON-RPC or SSE reply, or a `WWW-Authenticate`
challenge) survive; a transient connection error, timeout, or 5xx is retried a
bounded number of times before it evicts a row, while a definitive 404 or
non-MCP body is never retried. Committed rows whose endpoint upstream no longer
lists stay candidates and are re-probed like every other row (`--no-retain`
disables this), so a reviewed first-party endpoint that integrations.sh never
indexed survives exactly as long as it still answers. Because a retained row is
re-emitted byte-identical, the snapshot header records every retention decision
under `retention` (`candidateRows`, the kept `retainedRows` keyed by domain plus
canonical `mcpUrl`, and `droppedRows` with the evicting reason) so an upstream
delisting is visible in the PR diff rather than a zero-diff no-op. A refresh
that yields zero upstream candidates fails instead of rewriting the committed
file, and one that would keep fewer than half of the committed rows also fails
because that is a probe outage (DNS, proxy, rate limiting, budget exhaustion)
rather than upstream evidence; importing such a file would mark every missing
registry row stale. `--allow-shrink` overrides that floor for a genuine mass
delisting. Upstream fetches never follow redirects and are byte-bounded, and a
malformed committed snapshot or committed row fails the refresh loudly instead
of silently disabling retention. `--input <raw.json>` accepts either an
already-hydrated upstream document or a precomputed `importRows` snapshot for
offline reruns.
Every refresh also screens logos: it fetches each row's `logoSourceUrl` and
clears it when the image is only a generated letter placeholder (an SVG of
rectangles and one or two text characters), so the product's own fallback (the
service's site icon through the image proxy, else the monogram) shows instead
of a hotlinked letter. The header's `logoScreen` lists
the cleared rows and counts unreachable logos, which are left unchanged.
`bun run catalog:screen-logos` reruns the screen on the committed snapshot;
run `bun run format` on the snapshot afterwards. The importer and the vendoring
script reject such a placeholder too (`generated_letter_placeholder`).
Standard Helm installs and upgrades import that committed snapshot by
default through the `catalogImport` hook Job; set `catalogImport.enabled=false`
to opt out. The default `catalogImport.skipLogos=true` keeps deployment success
independent of third-party logo hosts by skipping network logo fetches for the
uncurated long tail; curated connectors still ship their logos from the
vendored assets described below, so the default install is not monogram-only.
Set it to `false` to additionally fetch, validate, and self-host long-tail
logos. `bun run dev` also
imports metadata after migrations by default; set
`OPENGENI_CATALOG_IMPORT_ENABLED=false` to opt out locally. Operators using a
different deployment system should run `bun run catalog:import --snapshot
data/catalog/integrations-snapshot.json --if-changed --skip-logos` after
migrations. The
fingerprinted `--if-changed` mode exits without database or object-storage
writes when that exact snapshot already completed successfully. The importer
writes global capability rows, records an `import_batches` provenance row with
MIT attribution, and upserts registry entries by `(provider_domain, mcp_url)`.
Rows removed from a later snapshot are marked `stale`, not deleted, and are
excluded from default workspace catalog listings. An upstream domain rekey
(for example the Atlassian row moving from `atlassian.net` to `jira.com`)
produces a new capability id and marks the old row stale, so a workspace that
enabled the old row must re-enable the rekeyed one.

### Curated overlay

The snapshot is raw aggregator output: names are unnormalized and its `tier`
says nothing about trust. `data/catalog/curated.json` is the committed overlay
that fixes that, applied during the same normalization pass and keyed by exact
canonical MCP URL. Every field is optional; a supplied value wins over the
snapshot and an omitted one falls through unchanged, so a name-only entry is a
pure branding fix while a full entry can pin the reviewed first-party contract
(scopes, allowed tools, approval, ownership, docs, logo policy). It replaces the
in-code maps that previously carried the Gmail, Slack, and Mobbin contracts, and
its parser fails the import loudly on any malformed entry rather than silently
shipping the raw aggregator row.

Two curated flags surface in the product. `featured` places a connector in
the Featured strip above the Browse grid. `official` renders an "Official" marker meaning
the provider publishes the MCP server on its own domain. Both are checkable
claims recorded in the row's `metadata.curation`; neither is a security review,
and the UI must never label a connector as reviewed or verified. Every entry
must be backed by the provider's own current documentation, and its `notes`
field records the reasoning for reviewers. Editing the overlay is the same PR
workflow as the snapshot: change the file, re-run the import, review the diff.
The overlay's canonical parsed form is part of the `--if-changed` import
fingerprint, so an overlay-only change lands on the next deploy while a
whitespace-only reformat does not trigger a re-import. Every entry must be
written in canonical MCP URL form and must match an importable snapshot row;
the import fails loudly on an unknown key, a non-canonical URL, or a curated
entry that matches nothing, because each of those would otherwise silently
ship the raw aggregator row.

The overlay's `identities` list is a narrower fix for well-known services
the snapshot names only by hostname or marks only with a generated letter
(integrations.sh serves a letter-on-a-square SVG for every domain it has no
mark for). An identity, keyed by canonical MCP URL like an entry, sets just the
display `name`, an optional `logoSourceUrl` from a licensed source (Simple
Icons, CC0-1.0, for the Google API rows, komoot, Netlify and Meta) and an
optional `homepageUrl`, with `notes` recording the evidence. It never curates,
features, marks official or
changes tier, auth, scopes or tools, so the row keeps its Community label and
long-tail ordering; an mcpUrl may not be both an entry and an identity. The
importer resolves a row's name as official, then identity, then snapshot, and
its logo source the same way. Identity rows are vendored like curated ones, so
their marks render under the default `--skip-logos` install. The setup card,
the connector browser and every other surface read the same catalog row, so a
fixed name also fixes the "Connect <name>" button.

Every overlay match also records `metadata.curation.curated: true`. That fact
is presentation provenance, not a badge or a security review. The web browser
uses it to place synthesized first-party rows and the reviewed connector set
before the raw aggregator long tail in the initial bounded window. Rows with a
self-hosted logo follow, then ordinary long-tail names, with hostname- and
machine-id-like labels last. Search still filters the complete catalog before
this stable presentation sort, so no imported row is hidden or made
undiscoverable. `official` remains the narrower evidence-based provider-domain
claim and is the only one of these facts rendered as an Official badge.

Curated `category` values are grouping slugs rendered through a display-label
map in the web app. The API retains its stable `kind`, `category`, `name`
ordering; the connector browser applies the presentation-only stable grouping
above after search and filtering.

Imported logos are validated as images below 512KB and stored through Opengeni
object storage under `catalog-assets/...`; catalog rows store only the
self-hosted `logoAssetPath`, never the third-party logo URL, and record where
the bytes came from in `metadata.logoSource` (`vendored`, `integrations.sh`, or
`generic_monogram` when no asset exists). The normalization pass strips raw
control characters from string fields, collapses duplicate `(domain, name)`
clusters to the best deterministic row, skips known-dead demo domains, and
quarantines flagged suspicious URLs in the batch details for manual review.

### OAuth client requirements

Some providers' authorization servers cannot be reached by OAuth
self-registration from a hosted deployment: their metadata advertises neither
dynamic client registration nor Client ID Metadata Documents, their
registration endpoint refuses unknown clients, or they reject a deployment
callback the provider has not allowlisted. `data/catalog/oauth-client-requirements.json`
records those rows by canonical MCP URL with the authorization-server issuer,
a reason, and the evidence. Listing a row there neither curates nor features
it. The importer stamps `metadata.oauthClientRequirement = { issuer, reason }`,
and the requirement facts are part of the `--if-changed` fingerprint.

The capability catalog projects deployment connectability as
`runtime.operatorOAuthClient.configured`, using the same issuer matcher the
OAuth start uses to find an operator client in
`OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` (`findIntegrationsOauthClient` in
`@opengeni/config`). When it is `false`, the web Connectors page (Featured,
Popular, Browse) and the embedded `ConnectionDiscovery` do not offer the row.
A row stays reachable when it is already enabled, the workspace has a
connection for it, or the connection list could not be read. The agent
follows the same rule (`deploymentCannotConnect` in
`@opengeni/contracts/personal-integration-setup`, also set by the Google
connector setup gate): for a row that is not enabled, `capability_catalog_search`
reports `setup.status: "unavailable"` with no `nextAction` and the catalog note,
`capability_authorization_request` posts no card, tool search does not name it
as connectable, and a card already in a chat says it can't be connected here.
To offer such a connector, register an OAuth client with the provider using the
redirect URI
`<OPENGENI_PUBLIC_BASE_URL>/v1/integrations/oauth/callback`, then add it to
`OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` under the listed issuer. No catalog
change is needed. Gmail and the hosted Slack MCP are not listed because their
native Connect readiness already gates them.
`bun scripts/catalog-oauth-client-requirements-probe.ts` reads public metadata
and reports unlisted rows that advertise no self-registration. Registration
refusals and redirect allowlists only appear when registration is attempted,
so record those from a reviewed attempt.

### Vendored logos

A default deployment must not depend on integrations.sh or any other logo host
being reachable at deploy time, yet the curated connectors should still render
their logos rather than monograms. `data/catalog/logos/` therefore holds one
committed asset per curated or identity row whose effective logo source is published,
plus `manifest.json` recording provenance for each (capability id, domain,
canonical MCP URL, source URL, SHA-256, content type, byte size, fetch time).
The importer copies a vendored asset into object storage under the same
`catalog-assets/...` key a fetched logo would use, in every mode: `--skip-logos`
suppresses only network fetches for the uncurated long tail, because a
vendored copy adds no third-party dependency. A curated `logoSourceUrl: null`
(currently Gmail, Google Drive and Google Calendar, whose marks ship with the
product UI instead) always
wins: no asset is vendored for such a row and a stray vendored file for it is
ignored. A vendored entry whose recorded source no longer matches the row's
effective source, or whose bytes no longer match its digest, is not served;
the import records a visible logo failure and the row falls back to the
monogram until the directory is regenerated. The manifest's canonical form is
part of the `--if-changed` import fingerprint, so adding or replacing a
vendored asset lands on the next deploy.

Regenerate the directory with `bun run catalog:vendor-logos` (add `--dry-run`
to preview). It fetches each curated or identity row's logo once, applies the same
image-content-type and size validation the importer applies, refuses to write
an invalid response, keeps a still-valid prior asset when a refetch fails, and
removes files no curated or identity row references. Review the diff and commit it like a
snapshot or overlay change; the committed manifest is checked in tests to cover
exactly the curated and identity rows that permit a logo, byte for byte.

Fiken, X, and Reddit are synthesized first-party catalog rows rather than
integrations.sh imports, so they cannot receive an importer-owned
`logoAssetPath`. Their three passive SVG marks ship with the web build under
`apps/web/public/capability-logos/`, beside a small provenance manifest. The
browser prefers those local marks for the exact built-in ids and otherwise uses
the normal self-hosted catalog asset URL. Missing or invalid bytes still fall
back to the same monogram. Keep this exception limited to first-party rows;
registry marks continue to belong in the reviewed vendoring pipeline above.

### Icons from connected MCP servers

A workspace's own MCP server (a custom item, `source: "manual"`) takes its logo
from the server itself. MCP 2025-11-25 lets a server list `icons` in the
`serverInfo` of its `initialize` reply. When the server is connected through
Connect or enabled, the verification handshake keeps that `serverInfo`, ranks
the icons for one theme-neutral tile (no theme, then light, then dark; SVG,
then a raster of 64 px or more, then smaller or unsized rasters, then `.ico`),
and tries at most three. A `data:` icon is decoded in place; an `https` icon
is fetched through the deployment's outbound network policy with a 5 second
timeout, a 512 KB cap and at most three `https` redirects. Each candidate goes
through the same validation as vendored logos, including the SVG active-content
check, and the first that passes is stored digest-keyed under
`catalog-assets/mcp-icons/<server host>/` and recorded as the item's
`logoAssetPath`. The browser therefore never loads an icon from the server's
host. A server without a usable icon shows its site's own icon instead, where
the page loads remote images through its image proxy, else the monogram; icon
problems never fail the connection. With
`OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` an icon the server names by URL is
not requested (one it sent inline is still stored) and no site icon is shown,
so the row keeps its monogram. Shared registry rows keep their curated logo, and
editing a custom item keeps the logo its server supplied. An existing
connection picks up its server's icon the next time it is connected or
enabled.
