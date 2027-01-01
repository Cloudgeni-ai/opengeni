# MCP surfaces — which one do you want?

Audience: integrators. Opengeni touches the Model Context Protocol in eight
places. They are different products with different owners and lifecycles; this
page exists so you pick the right one in one read.

| Surface | Who configures it | Scope / lifecycle | Credentials | Use it when |
| --- | --- | --- | --- | --- |
| **Organization MCP server** (`/v1/mcp`) | The person who connects an agent, on the sign-in page; owners and admins can disconnect any agent | One URL for everyone. Named tools for the common steps (`delegate`, `wait_for`, sessions, apps, tools, Skills, Knowledge) plus every public API action through three tools (find, describe, run), each running the real route in process as the caller | MCP OAuth sign-in or a personal API key acting as the person, capped by the connection's or key's access setting; or an organization API key | An outside agent (Claude Code, Cursor, Codex) should do what a person can do across an organization |
| **Unified workspace tool MCP** (`/v1/workspaces/:id/mcp`) | Workspace enables integrations; session policy may narrow agent attempts | Current-human requests expose the enabled first-party, Files, Docs, capability, API-integration, and Codex Apps tools through one canonical gateway; `OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS` remains a hard ceiling on the broad `opengeni` server across catalog, execution, and OAuth consent, without narrowing Docs or Files. Entries requiring one-shot human approval stay in the canonical catalog but are omitted from this adapter until MCP has a server-verifiable approval transport. Agent attempts retain their exact frozen selection | Existing Opengeni bearer or standard MCP OAuth `mcp:access`, always intersected with live workspace authority | An MCP client needs the callable unified tool surface without provider-specific wrappers |
| **Codemode** (`/v1/workspaces/:id/codemode`) | Opengeni worker, from the exact tools prepared for one attempt | Immutable attempt-frozen projection of every admitted model tool; approval choices apply uniformly; capable clients receive durable pending handles for review | Exact `agent_attempt` bearer: protected renewable file in managed sandboxes; in-memory, per-exec snapshot on Connected Machines. Execution stays in the owning worker and reuses the same resolved credentials/executor as model MCP | Attempt code needs typed, idempotent tool calls without a model round trip |
| **Workspace HTTP/SDK tools** (`/v1/workspaces/:id/tools/*`) | Current authenticated human | Live projection of the same unified gateway; `client.tools.forWorkspace(id)` provides catalog, direct typed calls, and declarations. Connection-backed entries that also require one-shot human approval are omitted until their provider adapter supplies side-effect-free credential/resource preflight | Current human's ordinary authenticated browser/API request | A browser or host application needs typed tools without speaking MCP |
| **Site tool bridge** (`@opengeni/sdk/site`) | Immutable Site version requests exact identities; the current viewer remains authoritative | Parent-filtered projection over the live workspace HTTP/SDK gateway, carried on one document-retained iframe bootstrap `MessagePort`. Requested identities are only a maximum allowlist; publishing grants no authority. Top-level sandbox previews use the same client through a same-origin Codemode adapter | No credential enters Site code; the published parent uses its current session and the local Bun host retains the attempt bearer | Publisher-controlled Site code needs typed tools in either the published renderer or sandbox preview. Saved data uses `site.data`/`site.files` over the same bridge, not tools; agents manage it with the first-party `app_data_*` and `app_files_*` tools ([Site Data](site-data.md)). The optional per-Site database is reached only through named queries (`site.sql.run`); owners manage its schema, queries and data with the `app_sql_*` tools (`app_sql_inspect`, `app_sql_enable`, `app_sql_migrate`, `app_sql_define_query`, `app_sql_query`, `app_sql_run`, `app_sql_execute`, `app_sql_export`, `app_sql_import`, `app_sql_reset`; [Site SQL](site-data.md#site-sql-optional-cloudflare-storage)). Agents move an App to another workspace with `app_export` and `app_install`, and upgrade one from a newer package with `app_upgrade` ([App packages](app-packages.md)). Site HTTP is limited to the `SITE_OPERATIONS` allowlist. Agents publish Sites to their own hostname with `app_publication_get`, `app_publication_update`, `app_publication_apply_fix` (applies a readiness warning's safe fix) and `app_hostname_check`; on a published host the Sites gateway serves the same bridge over site-runtime ([Published Sites](published-sites.md)) |
| **Docs MCP** (`/mcp/docs`) | Nobody — built in | Dedicated compatibility endpoint; the same Docs implementation is also included in the unified gateway | Caller's bearer | A narrowly configured client needs only workspace document search |
| **Files MCP** (`/mcp/files`) | Nobody — built in | Dedicated compatibility endpoint; the same Files implementation is also included in the unified gateway | Caller's bearer with `files:read` | A narrowly configured client needs only file materialization |
| **Capability MCP servers** | Workspace admin (capabilities settings) | Workspace-wide; on for every session while enabled | Workspace-owned OAuth or admin-supplied headers, authenticated-encrypted at rest; ordinary projections are metadata-only. Dedicated permissioned plaintext reads are an approved release-held follow-up. Hosted Slack MCP supports personal or workspace ownership; Gmail, Google Drive and Google Calendar connections are personal only. Personal use follows the immutable initiating user | A third-party tool (e.g. a SaaS MCP) should be available to *all* sessions and schedules in a workspace |
| **Per-session MCP servers** (`mcpServers` on session create) | The embedding host, per session | One session; static headers rotatable on every user turn; host connection refs resolved per request | Authenticated-encrypted headers with metadata-only ordinary projections, or a non-secret opaque `connectionRef` resolved by the standalone/host broker. Dedicated plaintext reads are an approved release-held follow-up | An embedding host injects its own tool server or binds an existing provider connection without duplicating it |
| **Codex Apps MCP** | Deployment enables the feature; a scoped human explicitly designates one workspace credential; session policy selects it | Available only while that exact designation remains authorized; workspace-default sessions receive it as optional, while explicit/fixed sessions see it only when selected | Only the designated Apps credential, independent of inference | A compatible model should use connected ChatGPT apps without tying their authority to inference routing or silently widening an exact tool allowlist |

### Workspace Streamable HTTP

For new remote API-key or bearer MCPs, the agent can prepare the native
[connection configuration](remote-mcp-credentials.md#agent-prepared-api-key-connections).
An authorized agent with the credential uses the protected Connect request path;
otherwise the chat card asks the person only for the missing key. Neither path
widens the accepted attempt's tool selection or bypasses existing permissions.

The unified `/v1/workspaces/:id/mcp` endpoint uses a fresh stateless
JSON-response transport per POST. It does not offer a server-to-client SSE
stream: authorized GET requests return `405 Method Not Allowed` with
`Allow: POST`, without preparing tools. OAuth, workspace and bound-session
authorization still run first; unsupported protocol-version headers return 400.
POST initialization, notifications, tool calls and client-abort handling are
unchanged. No MCP session ID is issued or required by this stateless endpoint.

A rolling deploy runs newer turn workers beside older API pods, so an older API
may verify a first-party delegated token signed by a newer worker. After the
signature check the verifier drops only the tool names and permissions its own
build doesn't know (they grant or list nothing there) instead of refusing the
whole token with `401 credential_invalid`. A signed tool list stays a list, even
if it ends up empty. A token left with no known permission is still refused, and
every other claim is checked strictly. Minting, session create and the shared
schema still reject unknown names.

Unexpected API 5xx responses emit a content-free error log with the method,
route pattern and response correlation ID. Thrown failures also retain a closed
cause kind and diagnostic ID; the existing opt-in protected diagnostics sink
receives bounded cause locations, never exception messages, request bodies or
credentials.

Every first-party MCP surface (`opengeni`, files and Knowledge) is built on
`FirstPartyMcpServer` (`apps/api/src/mcp/database-tool-failure.ts`). A tool that
throws a raw database error returns a typed `isError` result instead of the
driver's message, which would quote the SQL and its parameters: read-only
session, brief outage (retryable), or a refusal named only by its class
(conflict, missing reference, broken data rule, value too long, not allowed)
and SQLSTATE. The error itself goes only to the server error log and its
diagnostic.

### Organization MCP server

Connect any MCP client to `<public origin>/v1/mcp`. Sign-in opens the web
app's `/connect-agent` page, where the person picks the organization, what the
agent can do (Full access, Read only without secret values, or Custom
permissions) and where (all workspaces including new ones and their Personal
workspace, or selected ones). The connection then acts as that person:

- Every call re-resolves the person's live access and caps it by the
  connection's access setting. Losing access or a narrower setting applies to
  the next call; disconnecting refuses every token at once.
- `opengeni_actions_search`, `opengeni_action_describe` and
  `opengeni_action_call` cover every route the API registers, named from
  `scripts/public-api/surface.gen.json` where the SDK has a method
  (`scripts/public-api/action-catalog.ts`; a test fails when a registered route
  is neither in the catalog nor exempt). Exempt, each with its reason in that
  file: Opengeni sign-in, sign-in methods and account recovery, provider
  redirects back to Opengeni, signed calls from other services, git protocol,
  machine enrollment, browser telemetry and static files.
- With Full access over all workspaces, the agent can do what the person can
  in that organization, including approving an agent sign-in the person
  started, managing connected agents, giving their sessions admin access,
  their inbox, API keys and redeeming usage-limit resets. An agent with less
  is refused the steps that give or approve access
  (`requireFullAccessIfAgent`), so it can never widen its own.
- A call runs the route in process with a request-local proof of the person
  (`stampDelegatedHumanAuthorization` in `@opengeni/core`). Nothing a client
  sends can create it, and the route's own permission checks decide.
- Organization routes that otherwise read the person's browser cookie accept
  the proof too (`apps/api/src/http/acting-person.ts`): only in the
  connection's organization (another one reads as not found), only with the
  permission the route needs in the connection's access setting
  (`account:read` to read settings, `account:admin` to change them,
  `members:manage` for people and invitations), and the database still checks
  the person's own role. Same-origin checks don't apply: no browser credentials
  ride along.
- Read only connections are refused any change before it runs. Requests that
  only read but are sent as POST (knowledge and document search, reading a
  session file, a git diff, previews; `READ_ONLY_POST_ACTIONS` in
  `packages/contracts/src/app-actions.ts`) still run.
- The access setting is literal, like an explicit organization key: in Custom,
  `workspace:admin` is one permission, never a wildcard for the ones left out.
  The person's own role still expands as usual, so Full access reaches
  everything the person can do.
- Device-code subscription sign-in (Codex and SuperGrok, at workspace or
  organization level) works for an agent: it starts the sign-in, gives the
  person the short code and link, and polls until they approve at the
  provider. Browser-bound provider OAuth (Claude subscription sign-in and
  integration OAuth starts) stays with the person in the browser; calls
  return a hint to finish there. Actions no agent can ever complete because
  they act across the person's organizations (creating an organization,
  listing their organization memberships and invitations, accepting an
  invitation) or are an identity ceremony in their own browser sign-in
  (organization recovery, confirming an identity link, connecting Microsoft
  Teams, a Cursor or a Google Antigravity account) are marked
  `browserOnly` in the catalog (`ACTION_CATALOG_BROWSER_ONLY`
  in `scripts/public-api/action-catalog.ts`): search never returns them, and
  describe or call answers with the reason without running anything. What such
  a sign-in set up is managed like anything else: an agent can list, rename,
  turn off and disconnect the person's Cursor and Antigravity accounts, disconnect the
  Teams bot and unlink their Teams account. Accepting a suggested change to the
  person's own instructions stays theirs; an agent can undo the latest change
  when an agent made it without the person accepting it, or dismiss a
  suggestion.
  A personal API key (`ogp_…`) calls the same server as its owner, exactly
  like a connected agent with the key's access setting. Organization API keys
  may call it too and act as the organization.
- Describe shows each action's input: `requestSchema` is the contract the
  route validates its body with, and `queryParameters` lists the query
  parameters it reads. Both are read from the route handlers when the catalog
  is generated: a body or query parsed with `parseRequestBody`,
  `parseRequestJson` or `parseRequestQuery` (`apps/api/src/http/request-body.ts`)
  is found automatically, and the few handlers that delegate parsing to a
  helper are listed in `ACTION_REQUEST_SCHEMAS`. Those helpers are also the
  one way a route validates input, so an invalid request answers 400 or 422
  with `validation_failed`, a message naming each bad field
  (`Invalid Skill request: stableKey: …; scope: …`) and `details.issues`.
- A call result holds at most 256 KiB. A JSON list larger than that keeps as
  many whole items as fit (a top-level array, or the largest array in the
  top-level object) with `truncated` counts and a hint naming the `offset`,
  `limit` or `cursor` query parameters to call again with. Other bodies are
  cut at the byte limit.
- `initialize` advertises `serverInfo` title `Opengeni` and the brand mark as
  MCP `icons` (light and dark SVG data URIs, plus `/icon-512.png` on the public
  origin when `OPENGENI_PUBLIC_BASE_URL` is set) for clients that render them.

Connected agents are listed, changed and disconnected at
`/v1/organizations/:id/mcp-connections` (the person, or an agent with their
Full access; SDK
`listOrganizationMcpConnections`, `updateOrganizationMcpConnection`,
`deleteOrganizationMcpConnection`). Owners and admins also see everyone's and
disconnect them, except that only an owner disconnects an owner's (each listed
agent carries `canDisconnect`); only the person changes what their agent can
do. Migration `0601` is rolling.

#### Named tools for connected agents

Next to the three generic tools, the server lists named tools for what a
coding agent on someone's computer usually does
(`apps/api/src/organization-mcp-tools.ts`). Each one is a thin wrapper that
runs the same routes as the generic tools, as the person and capped by the
connection's access setting; none adds authority.

| Tool | What it does |
| --- | --- |
| `delegate` | Starts a chat: `message`, optional `agent` (id or name), `repository` (`owner/name`, or a URL), `branch`, `sandboxEnvironment` (id or name), `title`, `visibility`, `idempotencyKey`, `workspaceId`. Returns `sessionId`, `url` and a `cursor` |
| `wait_for` | Waits up to 50 s (`maxWaitSeconds`, default 50) for a chat after `cursor`. `state` is `done` (the turn finished with a final answer, returned as `finalAnswer`), `needs_attention` (a person must answer in the chat), `failed` or `running` (also while it waits for model capacity); call again with the returned `cursor`. Pass `turnId` from `session_send` so a turn already running when you sent doesn't count |
| `session_send` | Queues a follow-up, or changes the running turn with `mode: "steer"`; returns the `cursor` and, when known, the `turnId` to wait for |
| `sessions_list`, `session_get`, `session_events`, `session_pause`, `session_resume` | Find, read and control chats |
| `agents_list`, `sandbox_environments_list`, `workspaces_list`, `workspace_use` | Choices for `delegate`; `workspace_use` sets the connection's default workspace |
| `apps_list`, `app_describe`, `app_query`, `app_write` | Read and change app data ([App data](site-data.md)); `app_query` runs a named query when given `sqlQuery` |
| `app_save` | Creates an app from `html`, `files` (a multi-file build, uploaded for the agent) or `uploadId` (`prepareUpload` first), saves a new version of one the person manages (`appId`), rolls back (`rollbackTo`, a version number) and defines its `collections`. A new app is Only me. Returns `appId`, `version` and `link` |
| `app_publish` | Who can open an app: `only_me`, `workspace` or `public` (its own `hostname`), through the publication routes and their readiness check; `fixes` applies the warnings' safe fixes |
| `file_save` | Saves a local file as a workspace file (Only me by default) and returns its `link`: inline up to 4 MB (`content` or `base64`), or `sizeBytes` for a `putUrl`, then `uploadId` |
| `tools_search`, `tool_call` | Search and call the workspace's connected tools; each result's `approval` (`none`, `human`, `blocked`) and `approvalSource` (`tool`, or `policy` when the person's or workspace's tool settings decide) say whether a call needs approval |
| `skills_sync`, `skills_list` | Upload local Skill folders (`direction: "upload"`), pull the workspace's (`direction: "pull"`), or sync every Skill folder of a GitHub repository (`direction: "repository"`, `repository`: a repository or folder URL) |
| `knowledge_search`, `knowledge_get`, `knowledge_save` | Search, read and save Knowledge |

`sites_list`, `site_describe`, `site_query`, `site_write` and
`session_wait_for` still work as hidden aliases; they aren't listed.

- **Workspace.** A call with no `workspaceId` uses the connection's default
  workspace (set with `workspace_use`, or `defaultWorkspaceId` on the
  connection), else the only workspace the connection reaches. With several
  and no default, the error lists them.
- **Retries.** `delegate`, `session_send`, `knowledge_save`, `skills_sync`
  and `app_save` derive their idempotency key from the caller, workspace and
  input when the agent sends none, so retrying the same call in the same
  clock hour doesn't start the same work twice (the returned
  `idempotencyKey` makes it exact across hours; a new key sends the same
  text again on purpose). `app_save` keys a new version on the version it
  builds on, so saving A, B, then A again makes three versions; a retry
  whose first try already saved is recognised and answered as `replayed`.
  A key the agent passes and reuses for different content is refused, and
  nothing is saved. `file_save` returns the person's own file a try saved in
  the last hour with the same name and content. `tool_call` repeats safely with the same
  `operationId`. Errors carry the key, `retrySafe` (repeating with it
  doesn't duplicate work) and `retryable` (whether repeating could help).
- **Uploads.** For a multi-file `app_save` and an inline `file_save` the
  server writes the bytes to the storage URL it prepared. Those URLs are
  signed for the public storage address; where the server can't reach it
  (some self-hosted storage), the error says to upload the bytes yourself
  (`prepareUpload`, or `file_save` with `sizeBytes`).
- **Sharing.** `app_publish` reads the app first and changes nothing when
  it can't. `only_me` narrows visibility before taking the app off the web;
  `public` restores the earlier visibility when the publication fails.
- **Visibility.** A delegated chat uses the person's default chat visibility;
  Only me falls back to the workspace when the workspace doesn't allow it.
  Stopping a local wait only stops tracking; `session_pause` stops the chat.
- **App data.** A connected agent is a viewer of app data by default: it
  reads and writes what each app's collection rules let a viewer, and
  managing collections (define, reset, import, export, settings) is refused
  with `outside_agent_viewer` until the person sets App data to Manager for
  that agent (Connected agents, or `appDataAccess` on
  `PATCH /v1/organizations/:id/mcp-connections/:connectionId`; only the
  person in the browser can choose Manager, not an agent acting for them).
  Outside agents only reach apps that are published to members or were never
  published (a suspended or unpublished public app still counts as public): an app anyone can open may hold text from outsiders
  that an agent picking up work would read as instructions, so those are
  refused with `outside_agent_members_only`. A personal API key on this
  server is treated like a connected agent with viewer access; the same key
  on the REST API acts as the person, as before.
- **Approvals.** `tool_call` on a tool that needs approval returns
  `needsApproval`, an `approvalUrl` (`/workspaces/:id/tool-approval` in the
  web app, showing the exact tool and arguments) and an `operationId`. After
  the person approves there, calling `tool_call` again with the same input
  and `operationId` runs the approved call once. Connected agents can't
  approve tool calls themselves (the approval routes refuse them), so the
  person always decides.
- **Skills.** Uploads go to the person's own Skills unless `scope` is
  `workspace` or `organization`, follow Agent learning like an agent's save
  (Review first leaves them pending review, Off refuses them), skip
  unchanged Skills and return one result per Skill (`created`, `updated`,
  `unchanged`, `pending_review`, `invalid` with the YAML or frontmatter
  error, `conflict`, `failed`). Approving, rejecting or restoring a Skill
  revision is the person's review, so connected agents are refused those.
  Pulling returns each Skill's files. `direction: "repository"` reads every
  folder with a `SKILL.md` in a public GitHub repository (or one folder of
  it, `/tree/<ref>/<path>`) at one commit, at most 50, and saves them the
  same way, with "Synced from owner/repo@commit" as the change reason; the
  result names the commit and each Skill's `path`, and lists folders it
  couldn't read. It reads at most 40 files per sync: GitHub's public request
  limit (about 60 an hour) is per server address and shared by everyone on
  it, so folders past that are listed as skipped (sync a folder URL, or
  upload). Private repositories are synced with `upload` from a local
  checkout; self-hosted servers need outbound access to `api.github.com`,
  and one that set `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` refuses
  `direction: "repository"` and says to upload instead.
- **Rate limits.** Each connection (or personal key) may make 120 calls in a
  burst refilling at 2 per second, and 20 `delegate` calls refilling at one
  per 30 seconds (chats started through the generic action tools count only
  toward the first). Over the limit a call returns an error saying how many seconds to wait;
  nothing ran, so the retry is safe. The limits are shared by every API
  process: each connection's buckets are kept in Postgres
  (`mcp_connection_rate_limits`, migration `1530`), so more replicas don't
  raise them. While Postgres can't be reached, each process counts on its
  own.
- **Not yet.** MCP Tasks (long-running calls) and MCP event notifications are
  not supported; use `wait_for`.

`npx opengeni connect` adds the server to Claude Code, Codex, Cursor and VS
Code with Copilot on the computer, and installs a short `opengeni` skill
for each ([setup guide](../docs-site/guides/connect-coding-agents.mdx), which
also gives the hand setup for each agent). The unscoped `opengeni` package is
published best-effort with stable releases (`scripts/publish-unscoped-first.ts`)
and never with canaries, so it can be missing from npm; the guide doesn't
depend on it.
Migration `1516` (rolling) adds the per-connection settings table
`organization_mcp_connection_settings` and the Skill save that follows Agent
learning.

When self-hosted, sign-in needs `OPENGENI_PUBLIC_BASE_URL` set to the public
origin (approval links use it too), the rate limits are shared across API
replicas through the deployment's Postgres, and `npx opengeni connect --base-url <origin>` points the agents at it.

#### Auto-connect (Enterprise-Managed Authorization)

An organization can trust an identity issuer so that members are connected to
`/v1/mcp` the first time an MCP client uses it, with no Opengeni sign-in or
consent screen. This implements the MCP
[Enterprise-Managed Authorization](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization)
extension: the client redeems an Identity Assertion JWT Authorization Grant
(ID-JAG, `draft-ietf-oauth-identity-assertion-authz-grant`) at `/oauth/token`
with the RFC 7523 JWT bearer grant. The issuer is either:

- **Claude** (`provider: "claude"`): Claude's per-organization issuer,
  `https://identity.anthropic.com/issuers/<id>`, on Claude Team and
  Enterprise. The admin adds `/v1/mcp` as a custom connector in Claude, picks
  Claude-issued managed authorization, enters the organization ID as the
  tenant ID and pastes Claude's issuer URL into Opengeni.
- **An identity provider** (`okta` or `other`), such as Okta Cross App
  Access, whose issuer signs ID-JAGs for people signed in through it.

The authorization server metadata advertises the grant:
`grant_types_supported` includes `urn:ietf:params:oauth:grant-type:jwt-bearer`,
`authorization_grant_profiles_supported` is
`["urn:ietf:params:oauth:grant-profile:id-jag"]`, and
`client_id_metadata_document_supported` is `true`. A client may be named by
its Client ID Metadata Document URL at both `/oauth/authorize` and
`/oauth/token`; the document is fetched through the public-address fetcher,
stored as an `mcp_oauth_clients` row and fetched again after a day, or sooner
when a request uses a redirect URI it lacks. Dynamic registration is
unchanged. An ID-JAG may also name a client ID its issuer registered itself
(Claude's own client); that client is stored usable with the JWT bearer grant
only. A document declaring a `token_endpoint_auth_method` other than `none`
is refused (`invalid_client`): Opengeni never downgrades a client that says
it authenticates. A registration saved before its document changed keeps no
grant from then on, so no API instance serves it until the document is public
again.

A redemption is accepted only when every check passes, in this order, and
otherwise answers `invalid_grant` (`invalid_client` or `invalid_target` where
the spec says so) with an `error_description`:

1. `iss` is an active trusted issuer. When several organizations trust the
   same issuer, `aud_tenant` (or `tenant`) must name the organization ID;
   Opengeni's tenant ID is always the organization ID.
2. The header `typ` is `oauth-id-jag+jwt`, `alg` is ES256 or RS256, and the
   signature verifies against the issuer's keys (its configured key set URL,
   or OIDC/RFC 8414 discovery; cached, and fetched again for an unknown
   `kid`). Nothing unverified is recorded beyond the trust it names.
3. `aud` is exactly Opengeni's issuer; `resource` (claim and request), when
   present, is the organization MCP resource only.
4. The claim `client_id` matches the request's, and is in the trust's allowed
   client IDs when the admin set any.
5. `exp`, `iat` (60 s skew, at most an hour's lifetime), `sub` and `jti` are
   present; each `jti` is redeemed once per issuer
   (`mcp_oauth_assertion_replays`).
6. The person is matched on every redemption by the assertion's `email`
   (unless `email_verified` is false) against an `email_verified` Opengeni
   account with an active membership; a `sub` seen before never stands in for
   an email the assertion carries. An identity provider (not Claude, whose
   `sub` is opaque) may leave `email` out: its `(iss, sub)` then finds the
   member an earlier email match linked it to. An email never creates an
   account or a membership.

Redemption and turning an issuer off or removing it take the same per-issuer
lock (redemption before touching any row that references the issuer), so no
token is issued after the admin's change commits.

The response is an access token with scope `mcp:access` and no refresh
token: the client redeems a fresh ID-JAG when it runs out. Each trust, person
and client make one connection, listed in Connected agents as
**Auto-connected**, with the access the trust sets for everyone it connects
(`organizationAccess`). Changing the trust's access applies to its live
connections; changing an auto-connected agent's own access is refused.
Disconnecting one revokes it until the client redeems again, and turning the
issuer off or removing it disconnects everyone it connected.

Owners and admins manage issuers at
`/v1/organizations/:id/mcp-trusted-issuers` (SDK `listMcpTrustedIssuers`,
`checkMcpTrustedIssuer`, `createMcpTrustedIssuer`, `updateMcpTrustedIssuer`,
`deleteMcpTrustedIssuer`, `listMcpTrustedIssuerEvents`). `check` reads an
issuer URL's keys before it is saved; `events` lists recent attempts with
their refusal reason (`McpAutoConnectRefusalReason`, for example
`no_matching_member` or `wrong_audience`) so an admin can fix a setup without
logs. A personal key or connected agent limited to selected workspaces can read
issuers but not change them. The web app shows them under Organization settings → Connected agents →
Auto-connect. The routes answer `404` unless MCP OAuth and a public base URL
are configured. Migrations `1263`, `1264` and `1265` are rolling.

The other direction, Opengeni connecting members to an outside MCP app the
same way, is an organization connector with `login: "auto_connect"`; see
[Integrations design § 5.5](integrations-design.md#55-auto-connect-opengeni-as-the-id-jag-issuer).

### App actions in chat

In a chat a person started themselves, the agent can do what that person could
do in the app's pages and settings: invite people, share the chat, check their
plan, credits and usage, change workspace and organization settings, and the
rest of the organization MCP server's catalog. It runs as that person, with
exactly their access, and each change waits for them to confirm it in the chat.

- The session's agent has `admin_actions_search`, `admin_action_describe` and
  `admin_action_call`. They are ordinary, selectable session tools, selected by
  default, and listed only in a top-level session a person started (never in a
  child or service session). Their descriptions never change with the
  session's access. A host that embeds Opengeni turns them off by leaving them
  out of its tool selection.
- Each call resolves, live, as whom it runs. With full access (below), in a
  turn the person who gave it caused: that person. Otherwise: the person who
  sent this turn's message. Scheduled, goal, inbox and other turns nobody sent
  run nothing, and neither do API-key and service turns, or child and service
  sessions.
- When the API accepts a person's message it freezes, with that turn, what the
  message may do (`session_turn_app_action_grants`): who sent it, whether they
  can confirm changes from where they sent it, and the most it may do, which
  is the request's own workspace and organization grant at that moment. Every
  call is capped by that, calls about a workspace's own content also by the
  chat's workspace, and each route still checks the person's live access. A
  turn without one runs nothing.
- Only someone signed in to the app itself (the managed sign-in session, or
  the local single-user session) can confirm changes. Every other accepted
  person sign-in is delegated: an embed's host-issued token, an external user,
  or another integration's person token. There someone else vouches for who
  the person is, so the route only reads, capped by that token.
  `OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES=true` gives all delegated
  sign-ins the same card (not only embeds), so a deployment sets it only when
  every issuer of such tokens maps each user to the right member; the cap
  stays.
- Reads (`GET`, `HEAD` and the catalog's read-only `POST`s) run at once: they
  show only what the person already sees in the app. That includes things the
  person can open there anyway, such as exports and the events of other chats
  shared with them, now in this chat's transcript and sent to its model.
- An owner's or admin's chat can also read organization administration at
  once, without full access and without asking: members, invitations, the
  workspace list, API keys and service accounts (never their secret), organization
  settings and policies, connectors, webhooks, model providers, usage, and
  Console. Console covers every workspace, not only the chat's: its summary,
  workspaces, audit log, API keys, member roles and settings, and the chats of
  managed workspaces with their events, as far as the organization's review
  level allows. That includes the private chats of an embedding product's end
  users, but never the "Only me" chats of Opengeni accounts. Workspace routes
  themselves (`/v1/workspaces/:workspaceId/…`) read only the chat's workspace.
  - In a chat without full access, a message sent with a personal key or
    connected agent limited to selected workspaces can't read Console,
    webhooks, the credential provider, the organization's list of chats,
    organization agents or Microsoft single sign-on, and reads API keys and
    service accounts only when the person is an owner. It can still read most
    of the rest, including members, invitations, connectors, usage and the
    privacy settings.
  - A member's Console role counts only in the app itself, never in a chat.
  - An owner or admin turns all of this off with "Actions in chat" (below).
- A change shows the person the ordinary in-chat approval card with a plain
  question that names the target ("Invite anna@example.com to your
  organization as an admin?"), one line of the key values, Allow and Cancel,
  and the raw call behind Details. It runs only if they allow it. The worker
  asks; the API enforces it: it runs a change only when this attempt is
  executing exactly those arguments, approved by that same person. An Allow
  from anyone else in the chat doesn't count, and neither does one sent
  through an API key, a chat integration (such as a Slack button) or an embed
  that has not opted in: the approval records who decided and whether they
  were signed in to the app itself, fixed with the decision like the rest of
  it, and only such a decision confirms. The
  card's one-line summary hides secret-looking values (fields named as
  passwords, codes, tokens, keys or other secrets; DSNs; the sign-in part,
  query and random-looking path segments of any URL, and the whole path for
  webhook hosts such as Slack, Discord and Zapier, also inside free text;
  connection-string passwords; bearer credentials; bare tokens of a
  well-known shape such as API keys, GitHub, Slack and AWS tokens and JWTs).
  Without full access, steps that widen an agent's access
  (agent sign-ins, connected agents, full access, personal keys) stay refused.
- Calls that create, show, copy or rotate a key, password, token or other
  secret (API and personal keys, webhook and event-source secrets, enrollment
  tokens, device sign-in codes, vaults, credential providers) never run this
  way, and neither does a call whose body carries one (credential headers for
  a chat's MCP servers, a connection's credential bundle): one click would
  put a lasting secret into the conversation and the model provider's logs.
  The same action without a secret in the body (creating a chat without MCP
  headers) runs normally. The person does the rest in the app, or gives the
  session full access. Secret fields are marked where the contracts define
  them (`secretValue(...)` from `@opengeni/contracts`), with secret-sounding
  field names as a backstop; the catalog generator records them as
  `secretFields` on each entry, and a test fails when the catalog drifts or
  when an open map of strings in an action schema is neither marked nor
  listed as plain with its reason.
- An owner or admin can turn this off for the organization: Organization
  settings > Security & data > Agents, "Actions in chat" (on by default;
  `chatActionsAllowed` on `/v1/organizations/:id/agent-admin-access`). Calls
  then refuse with that reason; the tool list stays the same.

### Full access for agent sessions

Any member can let a session they started run the same actions without asking
first, without connecting an outside client. The API calls it admin access;
the app calls it full access. The agent can do exactly what that person can do
in the app: a member's workspaces and their settings, or everything an owner
or admin manages.

- The organization allows it first: Organization settings > Security & data >
  Agents, "Full access for chats" (off by default;
  `GET`/`PATCH /v1/organizations/:id/agent-admin-access`, owners and admins).
  Turning it off removes every session's access at once, and turning it on
  again restores none.
- Then, in the session's header menu, "Give full access…" (`PUT
  /v1/workspaces/:ws/sessions/:id/admin-access`, body `{ durationHours }`:
  one hour by default, up to 720, or `null` for no time limit). Only someone
  who belongs to the session's workspace (or an owner or admin), on a session
  they started themselves, or an agent acting as them with Full access (such
  as one with full access). API keys and limited
  agents can never give access, to their own session or another.
  The granter or any owner or admin can turn it off from the shield beside
  the title or the same menu (`DELETE`; `GET` returns the state and what the
  viewer may do).
- While it is on, the app-action tools are listed whatever the session's tool
  selection (the listing follows the session, so it never changes between
  turns of one chat), and every call checks again, so turning it off, the
  organization turning it off, or the granter leaving the session's workspace
  (or losing the owner or admin role that gave them access to it) applies to
  the very next call.
- Each call runs as the granter only in a turn the granter caused: their own
  message (sent with their own sign-in, so the grant frozen with the turn is
  theirs) or a continuation whose recorded causal person
  (`initiating_human_subject_id`) is them, such as their goals, schedules and
  child results. There, changes run without a confirmation, in any workspace
  the granter can use. In a turn anyone else caused in the same shared chat
  (another member's message, their schedule or agent, a workspace key), app
  actions run exactly as if the session had no full access, as that sender
  with their own confirmations, and session tools given another workspace's
  `workspaceId` are refused.
- A credential limited to selected workspaces (a personal key or a connected
  agent) never uses the session's full access, of either kind, even the
  granter's own. The turn its message starts runs as if the session had none,
  and so does what follows from that turn: goals and wake-ups, schedules it
  makes, edits or runs, messages to other sessions and their results, and turns
  after a compaction. The same goes for a call it starts or adds to, and for a
  run started by an event it sends as a test, replays, or signs with a webhook
  secret it set or received. App data written with one, by server code or a
  data sync it starts, or by an app webhook or data sync it made or changed,
  carries the limit to the runs that data starts, and what such a data sync's
  tool call starts is limited too. So does a recording made or changed with one,
  its notes included: every later event of that recording carries it. Answering a question or deciding an approval
  with one limits the rest of that turn. The turn records this in its initiator
  context (`opengeniLimitedCredential`), which only ever takes access away and
  can be added but not removed; a turn without it runs as before. The granter's next message sent signed in, or with
  a credential for every workspace, uses full access again. Until then, other
  sessions' messages and child results that arrive in the session run in the
  context of its latest turn, as before, and so keep that turn's limit; a steer
  runs in its sender's. A goal that was set
  or resumed with a limited credential keeps the limit until someone without
  one sets or resumes it. A schedule made or edited with one keeps it for every
  later run, also after an edit without one; pausing a schedule doesn't count.
- They cover exactly the organization MCP server's catalog and run each
  action in process as the granter, capped by the granter's own live access
  (a member's 403s stay 403s), under the same rules (`browserOnly` actions and browser-bound provider OAuth
  stay with the person). Nothing of the agent's own workspace scope carries
  into the action.
- The ordinary session tools reach chats in the granter's other workspaces
  through the same authority. `sessions_list`, `session_get`, `session_events`,
  `session_wait`, `session_queue_message`, `session_steer`, `session_pause` and
  `session_resume` take an optional `workspaceId` (from the chat's link).
  When it names another workspace, the tool runs there as the granter through
  the workspace tool gateway's invoke action (`POST
  /v1/workspaces/:workspaceId/tools/invoke`), which `admin_action_call`
  already reaches, so the granter's live permissions apply and nothing more.
  What it writes is the granter's (a message or steer is their human/API
  prompt). Follow-up `nextAction` hints in the result carry the
  `workspaceId`. A wait there does not end early for the caller's own pending
  input but reports it when it returns.
- Without full access, a session tool given another `workspaceId` says that
  session tools reach only this workspace's chats and how full access is
  given. With it, a chat that does not exist there and a workspace the
  granter cannot use read the same (`Session not found or access denied`),
  so nothing confirms a chat exists. A not-found-or-denied answer about this
  workspace's chats adds how a chat in another workspace is reached, without
  saying whether this one exists anywhere.

### Full access in this workspace only

A session can have full access in its own workspace instead. Changes there run
without asking, in turns the granter caused and with their live access, as
above; everything that reaches further waits for their yes in the chat, and
then runs exactly as they allowed it. The same organization setting allows it,
and the same people give and end it.

- `PUT /v1/workspaces/:ws/sessions/:id/workspace-access`, body
  `{ durationHours }` (1 to 720, or `null`, the default, for no time limit). It
  replaces access everywhere. `GET …/admin-access` returns it as
  `workspaceAccess`, never as `active`; `DELETE …/admin-access` ends both. A
  session that has both uses access everywhere while that lasts.
- It is stored apart, in `session_workspace_access`, so a release that doesn't
  know it sees a session without full access, and asks. A trigger removes the
  rows when the organization turns full access off, whichever release does it.
- The session tools and `decision_card` ask the same way when they name another
  workspace. They aren't in the built-in server's `requireApproval`, since
  almost all their calls stay in this workspace: the worker's approval policy
  names them in `asksForSomeCalls`, so the runtime asks it about each call, and
  one it leaves unmanaged runs as in any chat, without a saved request.
- What runs and what asks is decided for each app action by
  `workspaceAccessDecision` (`@opengeni/contracts/app-action-workspace-access`),
  which names every change inside a workspace once. These ask:
  - anything outside the workspace: the organization, the person's own account
    and other workspaces, where reads ask too. That includes what a workspace
    route makes or changes for the whole organization, such as an organization
    rig, Skill, vault or Knowledge entry or an agent anyone there can use, and
    the person's own machines, subscriptions and connected accounts. Where the
    call doesn't say whose record it changes, the server looks it up
    (`workspaceKeepsRecord`), and asks unless it is the workspace's own;
  - a change that makes access wider than what is stored: giving a person, key or
    outside system access, removing a member or lowering their role, showing
    something private to others, loosening a tool approval, a session's own
    level. Making it narrower runs, as does a change that gives a session,
    agent or schedule no more than the calling session has: its permissions,
    capabilities, vaults, connectors and their tools, and built-in tools. What a
    new session or schedule leaves out counts as the default it then gets, so a
    session that follows every default starts another without a question, and
    one whose tools were narrowed asks. Where that can't be read, it asks;
  - a change that leaves behind rules which make a connector's tools ask or
    block them: a new session or schedule made from a session with approval
    rules, or one that runs under an agent with rules (its own or that of a
    session above it) or a guided setup, unless it is with that same agent; a
    fork of a session under such a session; taking a schedule from an agent or
    session with rules; and deleting an agent that has rules;
  - a schedule that runs as the workspace, which no person's access limits;
  - turning on learned instructions, Knowledge or Skills where the person chose
    to review them first;
  - a call that creates, shows or carries a secret. Without full access that is
    refused; here it runs once allowed, and the card says when the secret will
    be visible in the chat. Removing secrets from stored history asks too, as
    does deleting a whole vault, which can't be restored. Removing a key or a
    connection runs;
  - running a connected app's tool this way (those keep their own approval
    settings), spending or limiting credits, changing an app's limits, answering something that waits for
    a person, and deleting the workspace;
  - an action nobody has listed. A test fails until somebody does, and another
    fails when an action takes a new field about access or secrets that nobody
    has decided on.
- A change that runs without a question goes to its route without the
  organization's own permissions, so one that reaches past the workspace by a
  way nobody listed is refused there.
- The session tools and `decision_card` ask the same way for each call that
  names another workspace. The card names the workspace and the chat.
- The worker shows the card; the API decides again on every call, and runs what
  asks only while the attempt is executing exactly the call that person
  allowed. Where nobody can answer (the organization turned confirmations off,
  the message came through an embed that can't confirm, a schedule's run, or a
  session set to work without a person) no card is shown, and the call is
  refused.
- The new session a call creates doesn't inherit it. It has it only by the
  person's own choice for new sessions, below.
- Writing to another session in the workspace runs, whatever level that session
  has. One the same person gave access everywhere then acts with its own access,
  as it does when they write to it themselves.

Three ways to give it, or notice that it is gone:

- **For new sessions.** Preferences has "Chats I start here get full access in
  this workspace", one choice per person and workspace, off from the start
  (`GET`/`PUT /v1/workspaces/:ws/session-access-default`, table
  `session_workspace_access_defaults`). A top-level session gets its own row in
  the transaction that creates it, and from then on only that row counts:
  changing the choice changes no session that exists. It covers what the person
  starts signed in, and what their own agent starts for them when it has
  everything they can do in that workspace or they allowed that very call. Then
  the approval card says that the new chat gets it. A child session, an
  embedded chat, a chat integration, a service and an agent or key with less
  start a session that asks. In the first turn of a session an agent created,
  what reaches past the workspace is refused instead of asked about. Turning
  the organization's setting off removes every such choice.
- **On the approval card.** "Allow, and don't ask again in this chat"
  allows the call and gives the session this level, with no time limit. The
  worker marks the approval `coveredByWorkspaceAccess` when the level would have
  let the call run, and the chat shows the choice only to someone who may give
  it. The access applies at once, also to the rest of the turn.
  `POST …/workspace-access/approvals` records the approval and the access in one
  transaction, so both happen or neither. Repeated with the same `clientEventId`,
  it returns the same decision and gives nothing again. Only the person signed in
  can send it: no agent, key or page, also with all their access.
  `workspaceAccess.withApproval` in `GET …/admin-access` says that the viewer can;
  without it, as from an older API, the apps don't show the choice.
- **When a time limit runs out.** `GET …/admin-access` returns `ended` (which
  level, and when) to the person who gave it, for seven days or until they
  dismiss it (`DELETE …/admin-access?endedOnly=true`) or give access again. The
  chat shows it above the composer.

### Arguments a tool does not have

The MCP SDK drops arguments a tool's schema does not name and runs the tool
without them. The first-party servers (`opengeni`, `files`, `docs`) account for
them instead (`apps/api/src/mcp/undeclared-arguments.ts`):

- A `workspaceId` the tool does not have, naming another workspace, is refused
  before anything runs: `<tool> works only in this workspace and has no
  workspaceId argument, so nothing was run.` The app action tools, which do
  reach other workspaces, point to `pathParameters.workspaceId` instead. One
  that names the server's own workspace asks for what the call does anyway, so
  it is taken off silently.
- Other dropped names, never their values, are listed in the result's `_meta`
  under `opengeni/ignoredArguments`: at most five, each cut at 40 characters,
  without control characters, and how many more there were. The tool's own
  answer is unchanged.
- A model's result ends with one more text block, `Ignored, not arguments of
  this tool: <names>.` A Codemode call's operation stays exactly as before; the
  sentence travels in the `x-opengeni-ignored-arguments` response header, and
  the clients print it on standard error. Other callers (external MCP clients,
  the HTTP tool gateway) read `_meta`.
- A tool whose schema refuses unknown names, such as `session_create`, still
  refuses them. A tool that accepts any argument gets them all.
- `opengeni_mcp_undeclared_argument_calls_total{tool,outcome}` counts such
  calls per tool, `ignored` or `refused`, never the argument names.

Migrations `0692` and `0971` are rolling.

The public OAuth authorization server is deliberately narrow: public dynamic
client registration, authorization-code grant with mandatory PKCE S256, exact
RFC 8707 resource binding to one workspace MCP/Docs/Files resource, scope
`mcp:access`, opaque 15-minute access tokens, and rotating 30-day refresh
tokens. A person approves or declines it, signed in to the app or as an
external user of a product that embeds Opengeni (its organization key names
them); an API key on its own, a personal key, an agent or a host-issued
delegated token can't. OAuth
tokens are accepted only by MCP routes and never become REST credentials.
OAuth consent grants MCP access; it does not silently satisfy a tool's separate
one-shot human-approval classification. HTTP/SDK approval capabilities bind a
private provider-authority revision as well as the public catalog identity and
arguments. Their connection preflight never refreshes credentials or records
provider usage. The current-human gateway gives every connection-backed server
that seam (an exact, non-refreshing credential lookup), so an approval-required
connection tool stays listed and fails before capability issuance when its
connection needs attention. An unconsumed
capability may be replaced when catalog or provider authority changes, but a
consumed capability leaves a durable hash-only operation tombstone: the same
operation id cannot be approved again after execution may have started.

Known workspace HTTP/SDK calls use additive `POST tools/resolve` and
`POST tools/invoke`. An exact identity or canonical symbolic path selects one
authorized registry/account route before provider construction. Missing,
unauthorized, or ambiguous targets return the same non-enumerating
`tool_unavailable`; malformed contracts fail before preparation. There is no
whole-catalog fallback. Cold calls use the current definition; optional
`expectedDefinitionDigest` binds the complete public entry and the workspace
under a versioned hash domain. For a tool that runs on a connected account, the
digest from `resolve`, `manifest` and `approval-review` also covers that account:
it changes when a different account is connected, and stays the same when the
sign-in is renewed. `invoke` also accepts the older digest of the definition
alone, which does not pin the account; `target-approvals` does not. A mismatch
returns `tool_definition_stale` before approval admission or execution. A selected
MCP server may still need its own
paginated `tools/list`; no provider revision atomicity is promised between that
listing and its physical call.

Site calls that need approval are confirmed by the viewer in the Opengeni frame:
`tools/invoke` answers 409 (`tool_gateway_approval_required`,
`site_tool_account_required` or `site_tool_connection_required`), the host reads
`POST tools/site-consent` for the viewer's own accounts and the provider's own
review of the exact arguments (for Gmail, the message as it would be sent, with its
Reply-To address), asks again if the chosen account changed while the frame was
open, then mints
`tools/target-approvals` (optionally `rememberForSite`) and retries the same
operation. A declared Site tool the viewer can neither use nor connect answers
404 with `details.code` `site_tool_not_available_for_viewer`; publishing pairs
the publisher's own account routes with their connector so other viewers get
their own account or the connect card instead. Every other way a Site call
stops reaches the viewer as a plain state and the Site as a typed `code`
(`site_tool_reconnect_required`, `site_tool_grant_required`, `site_tool_permission_denied`,
`site_tool_not_available_for_viewer`, `site_tool_blocked`,
`site_tool_open_in_opengeni`, `site_tool_upstream_unavailable`,
`site_tool_outcome_unknown`, `site_tool_unavailable`); see "Failures" in the
same design. See
"Host-native consent" in `docs/design/workspace-html-sites-2026-09-01.md`.

`POST tools/readiness` (`{siteArtifactId, siteVersionId, targets}`, 1–128
targets) tells a Site what each declared tool needs for this viewer before a
click: `state` (`ready`, `confirm`, `choose_account`, `connect`, `reconnect`,
`grant`, `blocked`, `open_in_opengeni`, `unavailable`), `confirm`
(`never`/`always`/`remembered`/`maybe`), `runsAs` and `connector`. It reads the
same authority as invoke (the Site's declarations, the viewer's accounts and
routing, saved tool permissions, "Always allow on this Site" and connection
status) and never prepares a provider or calls one; invoke still enforces
everything. `grant` (with `scopes`) comes from the account's recorded grants and
the first-party bridge's own rule for what each tool needs
(`LocalMcpBridgeAdapter.toolScopeNeed`); an account whose access is fixed (a
Nango-held one) reads `unavailable` with `unavailableReason: "account"` instead. `POST tools/site-allowances/reset` removes the caller's own "Always
allow" choices on one Site (people only).

`POST tools/site-setup` (`{siteArtifactId, siteVersionId}`) runs that
readiness over every tool the Site version declares and groups what the
viewer must connect or reconnect into the App connect card's items; see
"Connect card" in `docs/site-runtime-api.md`.

In a chat, the same bridge rule decides the `tool.auth_needed` notice for a
tool the account lacks access for: `insufficient_scope` with `scopes` (the
"Give {provider} more access" step-up) when the account can be given more, or,
for a fixed-access account, the legacy-safe `unsupported_auth` with
`accountReason: "account_scope_fixed"` and `scopes`. Older clients show that as
unavailable tools with no action; newer ones say the provider can't do this
with the connected account.

A gateway call whose MCP server could not be reached before anything was sent
(connection refused, DNS failure, a tunnel that is gone) answers 503 `upstream_unavailable`
with `details.code` `tool_server_unreachable`, `retryable: true` and
`outcomeUnknown: false`, for every gateway caller. Only the MCP transport's own
POST decides this: its fetch rejected while connecting (a refusal, a DNS
failure, or an unreachable host or network during `connect`), and that exact
error is marked. The same code from anywhere else (a read on an open socket, a
database inside the call) and any other transport failure during execution
stay 502 `tool_outcome_unknown`. A tool set to Block answers
403 with `details.code` `tool_blocked`.

`POST tools/target-approvals` issues a version-2 binding over the existing
executable effect digest and Site tuple. Exact caller, identity, arguments and
private authority are checked separately. The full public definition digest is
only an optional invocation precondition, not approval provenance: changing
Ask to Allow changes its public approval field without changing the approved
effect. Missing executable effect digests fail closed.
The approval page reads `POST tools/approval-review` (people only), which returns
the resolved tool and the name of the account it would run on, and approves with
that digest. If another account is connected in between, approving answers
`tool_definition_stale`, nothing is approved, and the page shows the new account
and asks again.
The catalog approval path has the same check: `GET tools/catalog?accounts=1`
adds `accounts`, an opaque value per server for the account connected to it, and
`POST tools/approvals?account=<value>` answers `catalog_stale` when that is no
longer the connected account. Both are query parameters, so either side may be
older: without them, both endpoints work as before.
For targeted raw/local providers without an adapter-owned private revision, the
private binding uses the existing runtime executable-authority digest and exact
selected server configuration, scoped to account, workspace and identity. It
does not use public catalog presentation; endpoint or private-header changes
still require reapproval. Existing adapter authority and legacy/frozen fallback
semantics remain unchanged. The shared operation namespace and consumed
tombstones survive policy Ask-to-Allow and protocol changes. Supplied tokens
cannot be silently ignored.
Allow-only calls without approval provenance are not generally idempotent.
Unknown dispatch outcomes never replay automatically.

Only the selected provider is constructed, credentialed, connected or listed.
Preparation still reads the registry/account/integration inventory once per
request (O(N) metadata); target execution does not imply constant-time database
work. External targets skip unrelated model-catalog loading, while first-party
handlers retain complete caller settings.
Each targeted, approval or manifest request owns one live fence
(`apps/api/src/workspace-tool-target-fence.ts`) over the exact caller, pinned
Site, selected route and, once decided, the selected action policy. Every
installed physical provider request evaluates it once, after its last credential
step (including awaited native preflight); the hook awaits nothing after it.
Site, route, policy and organization-key reads share one
`statement_timeout`-bounded transaction; an external actor's authorizer uses a
second, and a person's route-owned fresh grant runs beside them uncancelled. A
pinned Site is read once per evaluation, as the caller may see it (its audience
and active version), however many tools it pins. At
the deadline an evaluation is answered as unavailable authority and starts no
further part; the running part may still finish its current read and issue its
remaining ones, each bounded by the statement timeout, and the transaction rolls
back. Before an
execution-mode credential resolve, which may refresh a token or record use, only
the caller is checked. The route part
reads only the rows that can produce the
selected servers (their capability installations and explicit `mcpServerId`
claimants, integrations with those runtime keys, the selected connections under
the same visibility rules, and the Codex designation only for a Codex target)
and compares them through the preparation projections, so its cost does not
grow with unrelated connectors. A verified organization key is re-read in one
statement without a lock or write (admission alone records use); external
actors keep their commit authorizer and people their fresh grant. Definition
disclosure, approval issue, operation begin and the step before execute
evaluate the fence again. Nothing is cached or shared between physical requests
or requests. Session cleanup (an MCP `DELETE`) stays on the response path and
is fenced like any physical request, so a caller revoked meanwhile sends none;
after the awaited cleanup the fence admits nothing. Allow
becoming Ask or Block before physical dispatch prevents the request (409 or 403
when an application step observes it). Authority that
cannot be read before the deadline is a 503 `tool_authority_unavailable`
(retryable before operation begin), distinct from a provider's 502
outcome-unknown; targets the caller cannot see stay `tool_unavailable`. A
manifest missing a requested tool after a boundary denied or could not read
authority reports that outcome, never a silently partial list. This
does not change frozen worker/Codemode approval decisions or legacy
`tools/calls` and catalog requests. No credential cache, sticky session or
cross-replica warm-up is required.
`opengeni_tool_target_operations_total`,
`opengeni_tool_target_duration_seconds`, `Server-Timing: gw-target` and
`gw-fence` (summed fence time and evaluation count) measure the bounded
operation labels without identities or arguments. Compare cold replicas at
increasing connector counts separately from selected-provider latency and
metadata assembly cost.

Saved legacy Site bundles use `POST tools/manifest` (at most 256 requested
identities) through an upgraded host, which translates retained manifest pins
into targeted calls. Modern clients negotiate direct targeted calls; older hosts
require explicit SDK catalog mode. Local preview keeps frozen attempt/Codemode
authority, fencing the entry again after any pre-submission catalog refresh.
The host's legacy call projection separates executed provider errors from retry
control: an error result named `catalog_stale` or `tool_definition_stale` becomes
`site_tool_execution_failed`, with the original error intact under
`structuredContent.error.providerError`. Other result fields, ordinary provider
errors, and success outputs are unchanged. Stale-named transport errors without
known preexecution proof become `site_tool_call_failed`, retaining the original
code in the diagnostic message. Saved bundle bytes are not rewritten; only
genuine known preexecution stale signals authorize refresh.
OAuth and explicit catalog/declarations discovery are unchanged.
For a mixed-version fleet, apply rolling migration
`0686_target_tool_approval_bindings.sql` first. Bring up a fully upgraded API pool
and route all four original endpoints (`resolve`, `invoke`, `target-approvals`, and
`manifest`) exclusively to that pool before sending new-protocol traffic.
`approval-review` came later: against an API without it, the approval page falls
back to `resolve` and shows no account name.
Existing v1 endpoints may still reach older replicas during the rollout. If
endpoint-specific routing is unavailable, finish upgrading the entire API pool
before releasing clients. Neither route relies on sticky sessions or a warm-up
catalog request. Release the matching SDK/React host and generated Site runtime
only after this API routing gate; old clients remain v1. Do not fall back to v1
after a failed targeted invocation. Cleanup failures preserve the original
success/error/unknown outcome and produce only a content-free warning.

Legacy workspace HTTP/SDK/Site calls avoid re-preparing every connector on a warm replica.
Each complete catalog preparation (`tools/catalog`, `tools/declarations`, or a
complete call fallback) leaves a bounded, per-process, content-free attestation:
the complete digest plus only the canonical digest of each entry, keyed by the
exact caller scope (account, workspace, subject, principal kind, permissions,
and service/external actor), with a fixed ten-minute lifetime and a global
entry budget. A later call without an approval token whose `catalogDigest` is
attested constructs and connects only its target identity's connector, through
the same live account binding, credential, connector-policy, approval,
Site-version, and argument validation path; first-party tool handlers still see
the caller's complete authorized server settings. It executes only when that
live entry is identical to the attested one, and the response echoes the
caller's digest. An unknown or expired digest, another
API replica, an approval token, or a missing, changed, or no-longer-authorized
target falls back to complete preparation and the unchanged `catalog_stale`
contract. Attestations never hold credentials or prepared gateways and grant no
authority. `Server-Timing` (`gw-prepare`, `gw-call`) and
`opengeni_tool_gateway_preparation_duration_seconds` expose the
preparation/execution split without content.

First-party project tools use existing session permissions: `project_list/get` require `sessions:read`; `project_create/update/reorder/delete` require `sessions:create`; `session_set_project` requires `sessions:control` and target-session authorization. Pins, order and profiles (description and avatar, see [Bots](bots.md#project-profiles)) belong to the project, not to one person. Deletion unfiles sessions without stopping or deleting them. `sessions_list(projectId)` filters membership; `session_create(projectId)` files new work. The short [project skill](../packages/runtime/src/bundled_project_skills/projects/SKILL.md) explains the sidebar model.

A project has a chat's two audiences (migration 1161). Shared projects are seen by the whole workspace, as every project was before. An Only me project (`visibility: "private"`) has an immutable owner; row-level security shows it only to that owner and to agent turns acting for them, and its name is unique only among that owner's Only me projects, so it neither blocks nor reveals a shared name. It holds only the owner's own Only me chats and Sites: filing anything else is refused with 422, a chat that later becomes shared leaves it, and a Site shared later leaves it for its chat's project. A person's new project is shared unless they choose Only me (offered where Only me chats are; never in a Personal workspace, where projects stay shared). `project_create` from an Only me chat makes an Only me project for the chat's owner, so that chat fits it; from any other chat it is shared. Only the owner, signed in to the app, can share an Only me project (`PATCH` with `visibility: "workspace"`); agents, keys and services cannot, and nothing makes a shared project Only me.

For lossless scheduled-task model edits, use
`scheduled_tasks_update({ id, agentConfigPatch: { model, reasoningEffort } })`.
The same patch changes the agent each run's chat is with (`agentName` or
`agentId`; `agentId: null` removes it).
The read tool's bounded projection is not full replacement input. Existing
sessions keep their own model; see [scheduled-task update semantics](scheduled-task-access.md).

For an **existing session**, use
`session_set_model({ sessionId, model, reasoningEffort, idempotencyKey })`.
Both model and reasoning are explicit; latency and all unrelated settings stay
unchanged. An effort the model does not offer is refused with the ones it does, as
in every request that names one; an effort nobody chose for that model is
brought down instead (`packages/core/src/default-session-model.ts`). The tool uses `sessions:control`, the caller's exact tool selection,
live-attempt fencing, private-session ownership and the host's
`session.model.write` decision. It adds no permission or approval layer.
The response identifies the durable receipt and effective defaults; reuse the
same key and input after an uncertain response. `session_get({ sessionId,
detail: "full" })` returns canonical `model`, `reasoningEffort` and `latencyMode`.
An agent retry remains bound to the same calling session and target across
attempt replacement, while the current attempt must independently remain
authorized. Replaying an old receipt does not overwrite a newer setting.

`session_create` inherits omitted model and reasoning from the exact calling
turn, but omitted `latencyMode` always starts a fresh session in `standard`.
Explicit `fast` or `priority` is honored only when the selected model supports
it. Sending another agent a message does not change that recipient's latency
default; keyed creation replay returns the original accepted settings.

This is a future-default change, not a prompt or a resume. Already accepted work
keeps its frozen policy. Older queued turns cannot undo the choice when they
start, and scheduled per-occurrence model overrides do not replace these explicit
session defaults. A subsequent human/API turn accepted after the setting can
establish a new inherited choice when it starts. Ordering uses its original
`turn.queued` admission, not a mutable approval/recovery trigger; an older turn
never becomes a fresh model selection. New schedules targeting the
session capture the effective defaults at occurrence admission; editing the
session does not edit the task's own configuration. No Codemode SDK proxy path
is widened, and already-running attempts do not gain a newly released tool.

Release the API, core/database/contracts and workers as one matched source cohort
before using this operation. There is no schema migration, but an older worker
does not honor the new defaults boundary. A source merge or SDK update alone
does not establish deployment or behavioral verification.

### Human integration setup in chat

The shared operational guidance tells the agent to use available integration
tools directly. When needed access is missing, it routes discovery through
`capability_catalog_search`.
Every candidate requiring authorization includes `setup.nextAction` naming
`capability_authorization_request` and the exact catalog capability ID. Ready or
unavailable candidates return no setup action. Search itself is read-only.

For a suitable candidate, the agent requests the card with that ID and a
task-specific rationale. Showing the card requires no preliminary confirmation;
the card itself presents the setup decision. The same exact-attempt-fenced `tool.auth_needed`
event and generic chat renderer handle all catalog integrations. Requesting the
card requires no integration-management permission and creates no connection,
installation, credential, or grant; the authenticated human completes setup.
Provider-specific status tools remain read-only and do not synthesize cards.

Tool search shows the card itself when a search clearly names one integration
the person can connect: exactly one catalog entry is named, by a distinctive
mention (`isDistinctiveIntegrationMention` in `@opengeni/capabilities`), and no
strongly matching installed tool belongs to it. When the search call is
accepted (never from an early decision a dropped response may discard), the
worker calls `capability_authorization_request` through the attempt's own tool
gateway with request `_meta` `TOOL_DISCOVERY_CARD_META_KEY`, so the card,
authorization, tool selection and policy are exactly those of a model call. That
marker makes the call reuse the same kind of card (a first connection, or a
reconnect of the same connection) already shown since the person's latest
message (`appendTurnCapabilityCardOnce` with `sinceLatestMessage`) instead of
posting another; the result keeps the status and guidance of a posted card,
adds `alreadyShown`, names the existing `eventId`, and says it was not posted
again. Once the person writes, an earlier card may be stale and a search may
post a fresh one; in a chat no person has written in (a scheduled run), only
the current turn's card is reused. Model calls are unchanged: they always post, so a card whose
state changed (a machine just connected) can be shown again. Searches naming
several integrations, or a name only as an ordinary word ("linear regression",
"airtable" in lower case), and a card call that answers without a card (ready,
unavailable, input required) keep the plain `notConnected` notice, which then
says no card is shown. A card call that fails or times out (not in this chat's
tools, approval required, no answer) keeps the notice without saying whether a
card was shown. Otherwise every search result that names a connectable
integration carries `connectCard: { shown, capabilityId?, eventId?,
alreadyShown? }`, and every `capability_authorization_request` result carries
`cardShown`, so neither the agent nor a client has to infer whether a card was
shown.

A request that opens with a one-word integration name, capitalised, as the
label of an operation word that follows, with or without a colon ("Airtable
list records…", "Linear: create an issue")
names it distinctively; a sentence-opening capital before an ordinary word
("Linear regression") still does not. `tool_list` browsing gets the same card:
a first page that a `namePrefix` or `group` filter left empty, whose filter
words (digests, `mcp_` and `connection/` keys and separators removed, at most
six words) name exactly one connectable integration nobody installed, adds the
same `notConnected` notice and `connectCard` field through the same lookup
(bounded at 1.5 s), card tool, dedupe and policy. Browsing without such a
filter, a listing with tools and later pages are unchanged. Whenever discovery
shows no new card for an integration a request may name, the run records a
`tool.discovery_card` session event with the `source` (`tool_search` or
`tool_list`), the `outcome` (`skipped`, `already_shown`, `not_shown` or
`failed`), a `reason` (`several_named`, `not_distinctive`, `lookup_timed_out`,
`lookup_failed`, `no_card_tool`, `timeout` or `error`), the query bounded to
500 characters, and the capability ids and names concerned. A catalog lookup
that failed or timed out is recorded once per run and source. Recording is best
effort, stops when the run ends, and never delays or fails discovery.

### Recovery from tool-search misses

Progressive discovery uses the same authorized deferred pool on every transport.
Field-aware retrieval weights names and capability sentences separately from
long operational descriptions. Search loads the strongest match per explicit
query clause; ranking is not certainty. Native Responses routes retain hosted
client `tool_search` and real loaded function definitions. Generic routes return
compact alternatives in `suggestions`. Exact ties, operation-only queries and
no matches return no loaded schemas; generic results still include compact candidates.
Native search outputs carry only loaded definitions, so when a search neither
names a tool nor matches one clearly, its close candidates (compact name and
description preview) and any requested names no tool has follow the result as
a developer note, frozen on the search call like its selection.
An optional decision model selects from a wider shortlist for ambiguous searches;
strong lexical matches skip inference. In generic receipts, `schemasLoaded:true`
means only `tools` have loaded schemas, not `suggestions`. Exact `names` bypasses both ranking and
inference. Past results and schema snapshots are frozen and
never rerun, so catalog changes do not alter any earlier prompt item.
#### Tool names: the name to call and the name to ask by

A connector tool has two names (`packages/runtime/src/mcp-model-tool-name.ts`).

- The **wire name** is what the model writes to call it:
  `<namespace>__<tool>`, valid on every provider (`^[A-Za-z0-9_-]{1,64}$`). It
  depends only on the tool's identity, never on the rest of the catalog, so a
  name in history can never come to mean another server's or account's tool.
  A connected account's namespace is its connector's readable name and the
  first 6 hex of its route digest (`sha256` of server and connection), such as
  `mail_3f2a1c`; a replacement account of the same connector gets a new tag. A
  configured server's namespace is its id when that is a readable slug,
  otherwise the slug and 6 hex of the id's digest. A name over 64 characters,
  or one of two names a server lists with one wire spelling (`a.b`, `a_b`), is
  shortened to end in a digest of the server and tool. The first-party servers
  (`opengeni`, `files`, `docs`, `codex_apps`) keep `server__tool`. All tools of
  one server share its namespace, so a model that knows one tool's name can
  write a sibling's. A call resolves only by its exact wire name.
- The **reference name** is what the model asks for a tool by, in
  `tool_search` names, `ogtool show`, Codemode paths and a Skill's `tools:`
  list: the published `server.tool` (or `server__tool`), where server is the
  namespace, the connector name without its tag, or the registry id; the wire
  name; or the tool's own name when only one tool of the turn has it. It has
  no length limit. Asking by it only loads or shows a tool. A Codemode call
  (`ogtool call`, the `tools` object) needs a name carrying the tool's server
  (its path, wire name or `serverId.tool`); a call by the own name alone runs
  nothing and is told the path.

Exact `names` and named query tokens resolve reference names; a query that
names several tools loads every one of them, whatever its `limit`. A name that
resolves to nothing comes back in `unavailable` with the closest tools by its
words as `suggestions`. A plain name several servers publish loads one and
lists the others. Calls stored in history keep the name they were made with.
A call to a tool's former name (the `mcp_<digest>__tool` or
`account-…__tool` form of earlier releases) does not run: it returns that
tool's current name, and `tool_invoke` answers it with code `tool_renamed`.
A call waiting for approval across that rename still binds to its tool.

A renamed first-party tool keeps its former name as a hidden alias
(`FIRST_PARTY_MCP_TOOL_ALIASES` in `@opengeni/contracts`; the `site_*` tools
became `app_*` when Sites were renamed apps). Embedding products and saved
references call tools by name, so an alias keeps working everywhere a name is
resolved, and is never listed or selected by default. The first-party MCP
server runs a `tools/call` by alias as the current tool, and `tools/list`
shows only current names. The workspace tool gateway, site tool allowlists
and approvals normalize an alias identity to the current one. An app version
that declares a former name keeps working on every bridge path: per-tool
resolve, invoke and manifest, published hostnames, the browser SDK's
declared-tool check (`@opengeni/contracts/first-party-tool-aliases`, bundled
into the SDK) and "Always allow" choices saved under the former name.
`session_create`'s explicit `firstPartyMcpTools` takes current names only.
Codemode paths
(`opengeni.site_data_query`), `tool_search` names, Skill `tools:` lists and
`tool_list` prefixes find the current tool. A model call by an alias, bare or
`opengeni__`-prefixed and also through `tool_invoke`, runs the current tool
and is recorded under its current name. Saved session, schedule and agent
selections and deployment allowlists map an alias to its successor
(`RETIRED_TOOL_SUCCESSORS`). Remove an alias only when no client can still
send it.
`tool_list({view:"groups"})` returns source/resource groups with counts and examples;
pass an exact returned `group` to browse its tools. The default tools view returns compact
names and description previews, with a default page of 20, a maximum of 40,
and a 16 KiB response budget. Follow `nextCursor` until null, preserving the
view, group and optional `namePrefix` filter, which matches the full name, the
published name, or the part after a server prefix; `server.` or `server__`
lists that server's tools. An invalid cursor requires restarting
the listing against the current pool. Names and prefixes are display/routing
keys, never authorization identities: approvals and policies are keyed by the
`(server, tool)` identity.

Use `tool_search` with `query: ""` and `names: ["exact_name"]` to disclose the
listed tool's full schema without keyword ranking. Exact lookup cannot admit
a tool outside the current pool. Search backfills smaller candidates after
schema-size exclusions while retaining existing count and byte limits.
Selected schemas remain in native search outputs or are appended after the generic
result, never added to the first-request tool block. The original SDK tool objects, approvals and invocation
continue through the existing runtime on every provider. Listing
joins deferred preparation but adds no preparation barrier to the first model
request, no shell dependency, and no change to eager/search policy defaults.

### What the model sees of a tool result

MCP separates content meant for the model from protocol data meant for
clients, and the runtime keeps that split
(`mcpResultModelContent` in `packages/runtime/src/mcp-result-custom-data.ts`):

- Text blocks reach the model as text, and image blocks (PNG, JPEG, GIF, WebP)
  as image input, so a screenshot is seen as a picture rather than as base64
  text. Models without image input get the usual omission marker instead.
- An embedded text resource becomes text with its URI. Audio, other image
  types and binary resources become a one-line description (type, size, URI);
  their bytes are never sent as text. Resource links and unknown block types are
  shown as compact JSON without block `_meta`.
- `structuredContent` is added once as compact JSON, and a text block that only
  repeats it is dropped.
- An error result starts with "The tool reported an error."
- `_meta` and non-standard envelope fields are not sent to the model.

The exact result, including `_meta`, stays in the run item's custom data and in
the durable `agent.toolCall.output` event (inline media there becomes a
`media_preview`), so audit, approvals and nested prefixed servers are unchanged.

### Secret references in tool arguments

`{{secret:…}}` references in arguments to connector MCP tools, Codex Apps and
Codemode calls are resolved by the shared gateway after argument validation and
approval, and only the call handed to the provider holds the values. The
journal, approval payload, lifecycle rows and returned receipts keep the
references. Workspace HTTP/SDK calls resolve under the calling person (who needs
`secrets:use`), and Site tool calls under the viewer, without a task vault.
`{{secretfile:…}}` is refused on these surfaces. First-party Opengeni tools
store references verbatim; interaction tools resolve them in the API. A
reference that cannot be resolved fails the whole call before dispatch with a
422 that names the references. See [`secrets.md`](secrets.md).

### Tool argument errors

First-party structured inputs reuse the native contract schemas, including
nested fields, discriminators, enums, and required properties. The MCP
registration check rejects opaque named inputs and array elements; arbitrary
metadata dictionaries remain supported. `apps/api/src/mcp/contract-input.ts`
publishes a model-safe projection and validates the full contract without
inserting defaults, trimming text, or erasing omitted fields before the
application applies inheritance. Host-only controls stay outside that
projection, including schedule Slack delivery and Agent learning settings.

Every adapter validates arguments against the tool's advertised input schema in
the shared gateway, including properties a provider lists as required but does
not itself enforce. A rejected call never reaches the provider. The error names
each missing, mistyped, or unexpected property (up to eight, then a count of the
rest) and never quotes argument values:

- Model MCP calls receive an `isError` tool result that says the tool was not
  called, lists those properties, and asks the model to correct them and call
  again. Other thrown MCP failures keep the generic retry wording.
- Workspace HTTP/SDK calls and approvals return `422 validation_failed` with the
  same summary as `message` and `details: { code: "invalid_tool_arguments",
  issues, omittedIssueCount }`, where each issue is `{ path, keyword, message }`.
- Codemode and the unified workspace MCP surface the same error message.

Union requirements are alternatives. A schema-declared discriminator selects
the applicable branch; an unknown or missing tag reports its allowed formats.
Ambiguous unions describe alternative corrections rather than presenting every
branch's requirements as cumulative. Additional native contract refinements
retain their preflight messages so cross-field failures explain the required
relationship. Downstream provider and storage exceptions are separate failures.

#### Reporting rejected arguments from an MCP server

If a `tools/call` reaches your server but it refuses the call as designed and
does nothing, because the caller's arguments are invalid or the current state
does not allow the call, return an MCP tool result with `isError: true` and
the boolean `true` at `_meta["opengeni/argumentRejected"]`. This works for any
MCP server; it needs no deployment configuration. Keep the explanation in
the normal `content` field so the caller knows what to correct:

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "Pass exactly one of `start` or `cursor`." }],
  "_meta": { "opengeni/argumentRejected": true }
}
```

An external server's JSON-RPC error `-32602` (Invalid params) in response to
`tools/call` also counts as `outcome="rejected"`. A client-generated validation
error is not the same as a server response. Either signal only changes
metrics: it does not change the result, protocol error, or retry behavior.
The tool failure alerts exclude rejections from both the failure count and
the total. An unmarked `isError` result remains `provider_declared_error`.
Do not use the mark for downstream failures or when the outcome is unknown.

Opengeni's own tools follow the same rule from one place, the shared
first-party MCP server (`FirstPartyMcpServer` in
`apps/api/src/mcp/database-tool-failure.ts`). A tool that refuses a call
throws `ToolRefusal`, or `ToolArgumentError` for its arguments, and one that
builds its own error result marks it with `markToolRefusal`
(`apps/api/src/mcp/tool-refusal.ts`); typed refusals from the shared session
code (a reused operation key, a changed goal revision or control state, a
stale or unauthorized caller, a session the caller cannot see) and API
400/404/410/422 errors count too. So do an app action that nobody signed in
is there to run or confirm, one the route answers with 403, and a command
whose secret reference is wrong, needs approval, or goes beyond the turn's own
allowance of vault requests. A vault that is down, limits requests itself or
needs signing in is a failure. A 409 is not a refusal by itself, because
a conflict can also report an unknown outcome. Missing configuration, an
unavailable dependency, a missing grant and any other unexpected error stay
failures. The result text and `isError` are exactly what the tool would
otherwise return.

#### Failure diagnostics and Codemode receipts

Unexpected failures in `session_create`, `session_queue_message`, and
`session_steer` retain a bounded `error.diagnostic` in the ordinary failed-tool
receipt. It contains cause classes, reviewed source locations or location
fingerprints, line/column, a typed PostgreSQL SQLSTATE when available, and exact
caller-attempt identity from the signed grant. It never contains raw messages,
SQL, parameters, tool arguments/results, host paths, or a request-derived target
identity. Existing authorization/refusal classifications remain unchanged.

The same diagnostic ID correlates an optional protected diagnostics export.
`diagnosticExport` is `disabled`, `queued`, or `unavailable`; `queued` is not a
delivery receipt. The self-contained diagnostic remains useful without that
sink. An observer failure never changes the original outcome or retries a
mutation. These facts identify the failing boundary, not whether an uncertain
mutation committed. Canonical implementations:
`apps/api/src/mcp/orchestration-failure-diagnostic.ts` and
`packages/observability/src/failure-diagnostic.ts`.

The native Connected Machine Codemode client sends its compiled API contract
acknowledgement for compatibility with older deployments whose Codemode routes
were protected by the product mutation fence. Current deployments scope
Codemode through the attempt protocol independently, and the TypeScript client
does not send this header. A server contract mismatch must fail explicitly;
clients must not blindly echo a newly advertised version. The native mirror is
pinned to the shared contracts by `packages/codemode/test/native-api-contract.test.ts`.

Native Codemode failures emit a JSON receipt on stderr with the operation ID,
observed state, error code, and message once an operation ID has been allocated.
Its existence may remain unconfirmed if submission and subsequent observation fail.
An unobserved state remains null, never an inferred execution failure.
`opengeni-agent codemode read <operation-id>` reads the existing journal under
the current attempt's authority without submitting or repeating the tool.
Unknown outcomes are not automatically retried. Client compatibility must be
verified on packaged artifacts; catalog authority does not certify an installed
JavaScript client, and an optional client failure grants no additional access.
The `read` command exits successfully when journal observation succeeds, even
when the returned operation failed; inspect `operation.state` before using its
result. Reads require a current authorized attempt. A later attempt of the same logical
turn can inspect the original handle; a token from the ended attempt cannot.
Calls acknowledge `durableApproval` support. Waiting returns a compact receipt
and stops polling. Human approval resumes the stored operation, so callers must
not resubmit its arguments.
On a Linux Docker build host, `bun scripts/test-codemode-image.ts <image>
<absolute-native-binary> receipts` verifies the packaged clients against an
owned loopback fixture, including credential modes and GET-only recovery. This
is release verification, not a health probe that executes customer tools.

First-party Opengeni MCP Knowledge tools:

- `knowledge_search`, `knowledge_browse`, `knowledge_get`: published retrieval by
  default; explicit `view: "needs_review"` reads unapproved proposals for reuse
  and correction. Pending content never activates Knowledge or behavior.
- `knowledge_prepare_save`: read-only collection catalog and related published/
  pending matches before deciding whether and where to save. Source evidence is
  excluded from normal published discovery; explicit `includeEvidence` searches
  and exact evidence reads preserve its availability.
- `knowledge_save`, `knowledge_archive`, `knowledge_retain_file`: exact-attempt
  writes through the shared Knowledge lifecycle. Accepted Agent learning controls
  publication: Automatic, Review first, or Off. Off leaves retrieval available.
  `knowledge_retain_file` can answer that a file is still being read; a new call
  saves it once the read is done (see [Knowledge](knowledge.md)).
- `instruction_policy_save`: a non-destructive edit over the native instruction
  revision lifecycle, under its own accepted Agent learning category. Read the
  current baseline first; append new rules by default, use one exact anchored
  localized edit for updates/removals. Agents cannot replace the complete
  instruction; whole-policy rewrites use the manual editor. Skills use their
  native folder tools.

Search published and pending entries before saving; reuse entry IDs and versions
for corrections and collections across sources. See [Knowledge](knowledge.md).
A model call to `knowledge_search` receives compact discovery cards (identity,
title, kind, scope, outcome, a snippet and the character offset of its
passage, with up to two further passages, and the searched `revisionId` on
cards that carry an offset). The first cards show their best passage whole
within a 2,400-code-point response budget, later ones its first 200 code
points, and a shortened snippet is marked `truncated: true`; `knowledge_get` supplies full
text and citation/update identifiers, opens a long source at an `offset` in
that revision, and searches inside it with `find`. A revision that is no longer
readable is refused (`found: false`, `reason: "revision_not_readable"`), never
answered from another revision. MCP search defaults to five results.
`knowledge_prepare_save` keeps its lossless projection. Codemode and other
programmatic callers receive the complete result shape. See
[model-visible discovery results](knowledge.md#model-visible-discovery-results).
The retired Memory and reviewed-claim tools are not registered for new work.

The retired company-profile tools (`company_profile_propose`,
`company_profile_confirm`) are not registered; the organization identity no
longer reaches prompts (see [`company-profile.md`](company-profile.md)).

First-party Opengeni MCP session monitoring tools (`sessions:read`):

- `sessions_list` / `session_get` / `session_events` - compact-by-default discovery and child-management state, and conversation-first history with explicit `results`, `tools`, and `debug` views. Each `sessions_list` row and `session_get` result (and `session_create`'s receipt `facts.chatUrl`) carries the chat's canonical `chatUrl`, built from `webBaseUrl` (falling back to `publicBaseUrl`) and the chat's own workspace, so agents never build links themselves; it is omitted when neither is configured. `session_get({})` reads only the authenticated current agent session (a child reads itself); sessionless/operator callers must supply an explicit `sessionId`. Both forms retain live-attempt and target authorization. Use `detail: "full"` on list/get for the previous bounded projections (get includes `effectiveToolPolicy`). Plain compact list browse skips claim reads; `includeRelatedWork` opts in and query/subject automatically enables advisory evidence without granting access. REST/UI defaults are unchanged. See [session monitoring](session-monitoring-mcp.md) for exact fields, pagination and loss facts, and [work discovery](work-discovery.md) for matching semantics.
- `session_wait` - one blocking call for a short in-turn wait (a sessionless caller waits on its targets only). It returns when a watched session has a matching durable event after the supplied cursor, the calling session has immediate pending machine input, or `maxWaitSeconds` elapses (default 45, max 50). `waitFor: "change"` observes turn lifecycle, completed agent messages, terminal background commands, blocking failures, goal facts, and session control; `waitFor: "completion"` remains the child-result join and ignores progress, goal facts, background commands, maintenance turns, and continuation segments until a result-bearing final turn or blocker. The tool subscribes to NATS before reading PostgreSQL, but `session_events` remains authority and every wake is followed by a durable read. Failed live fanout degrades to the durable pre-check plus deadline re-check. `ownPendingUpdates > 0` means input will be delivered only when the next turn is claimed. When the returned events include a direct child's complete final answer and the call is the exact live parent attempt's own model call (the worker marks it `_meta.opengeniCaller: "model"`; a Codemode call counts only once a tool result in the turn's durable history holds the whole answer as a JSON string value), the read is recorded on the turn and the own-pending counts exclude that child's idle terminal result for it. The attempt's successful completion supersedes a still-pending such result (`consumed_by_parent_read`), and one committed after that completion arrives already consumed; a failed or interrupted attempt suppresses nothing unless the turn's durable history kept the read's tool result (matched by the model call id the worker sends as `_meta.opengeniModelCallId`) and a recovered attempt completes the turn. Do not immediately repeat a timed-out short wait without new evidence; an unchanged `session_get` snapshot between waits is not new evidence.
- `command_read` / `command_wait` - one provider-neutral, command-specific output/status path. Both wait while the command runs (defaults 30 and 45 seconds, at most 50; `waitSeconds: 0` reads at once) and return when it finishes, not on new output alone; `command_wait` can wait on up to eight `commandIds` with `waitFor: "all"` or `"any"`. Output over the byte budget, read without a cursor, returns its start and end with the omitted middle's approximate size and cursor; a read with a cursor pages on from there, and `endCursor` reads only newer output. The model sees a plain-text projection; programmatic callers keep the structured receipt (see [run lifecycle](run-lifecycle.md)). A terminal read marks completion observed and suppresses its still-pending notification; a running read leaves future completion eligible. Retained output remains readable after settlement subject to explicit retention limits. Timeout never cancels the command; use `wait_for_input` for a long or uncertain wait. The separate native shell tool `command_input(session_id, chars)` sends nonempty stdin in its owning context where supported; it is not a first-party MCP endpoint and reports unsupported capabilities explicitly.
- `wait_for_input` (`sessions:control`, session-scoped grants only, self-only) - the out-of-turn long wait. It does not require a goal. The tool stores the exact declaring turn, a bounded reason, and an absolute PostgreSQL deadline derived from relative `timeoutSeconds` (30 seconds to 7 days), appends `session.wait.started`, and arms the durable workflow-wake outbox. Its optional `reply` is the agent's complete message for the person: the worker shows it verbatim as the turn's answer once the wait is accepted (see [run lifecycle](run-lifecycle.md)). The agent must end its turn after success. Human/API input, Agent message or Steer, an immediate child notice, a schedule, a terminal background-command result, or the deadline restarts the session. A human/API turn that neither calls `wait_for_input` again nor consumes the awaited machine input leaves the wait armed; only a newer finished turn that a person did not start or that consumed immediate machine input, or the deadline, retires it. A timeout queues typed `session_wait_timeout` machine input and never cancels background work. `goal_pause` remains the correct tool when the active goal itself must stop for a human decision.

Exact-attempt advisory work-claim mutations (`sessions:control`) use
`work_claim_upsert` and `work_claim_release`. They are CAS/idempotency-fenced,
non-exclusive, and independently removable from the model-visible catalog by
the operator without deleting durable evidence; see
[`work-discovery.md`](work-discovery.md).

`CreateSessionRequest.firstPartyMcpTools` is an exact allowlist over the exported
`FIRST_PARTY_MCP_TOOL_NAMES` catalog. Omission selects the safe default catalog,
which excludes connector-wide `social_*` and `fiken_*` tools and most `slack_bot_*`
tools. `slack_bot_list_channels`, `slack_bot_prepare_message`, and
`slack_bot_send_prepared_message` are default-selected; other Slack bot tools
require explicit selection plus their normal connection permission. Historical native
`atlassian_*` names remain parseable but are excluded from execution; Atlassian
agent access uses its hosted MCP connector. Explicit `[]` means
no tools from the broad server. Unknown names fail validation. This field does
not grant authority: every catalog entry also has an explicit registration-time
permission predicate, and target-scoped authorization still runs on calls.
Omitting the field on a new top-level session follows the workspace's current
built-in defaults (or the deployment defaults when no workspace override exists).
`toolPolicy.firstPartyMode: "workspace_default"` records this intent independently
of connector selection. New defaults are resolved when preparing the next attempt,
under the deployment allowlist, configured capability families, and permissions.
An already prepared catalog or signed delegation does not gain tools mid-attempt.
Child omission inherits both the parent's effective selection and its default or
pinned intent; an explicit child list can only narrow that selection.

An explicit list, including `[]`, remains pinned. **Use workspace defaults**, under
**Connectors** in the composer's **+** menu, opts an older session into following
defaults and resets its connectors, with the built-in tools they brought. The menu shows it once the session has its own
connector choices. Editing connector exclusions alone preserves its built-in intent.

Adding or removing a connector never changes the built-in tools either. Clients
send a connector outside the defaults as an `explicit` policy that repeats the
`firstPartyMcpTools` the chat showed them. For a session that follows the built-in
defaults the server reads such an update as a connector edit: it keeps
`firstPartyMode: "workspace_default"` and the stored list, and keeps the tools
Opengeni's own connectors bring (for example `fiken_*`) in `firstPartyAdditions`.
An update chooses built-in tools, and pins exactly its list, when it leaves out a
tool the chat showed, adds one that no connector brings, or repeats the list
without a connector change.

Legacy sessions without that
intent remain pinned unless their latest retained tool-policy event proves a full
reset and still matches the stored selection. Migration does not infer intent from
connector mode or similarity to today's defaults. Scheduled accepted selections
remain exact snapshots; they are never re-resolved during recovery.

When diagnosing a missing built-in, the stored `firstPartyMcpTools` array is not
the effective selection of a default-following session. `session_turns.tools`
records tool references (including MCP server references), not the broad server's
individual built-ins.
Inspect the exact attempt's hydrated tool catalog instead: catalog entries may
be stored in `session_content_blobs` through `content_refs`, leaving the inline
`entries` array empty. For an existing or reusable schedule target, inspect
`targetSessionExecution.effectiveFirstPartyMcpTools` in the accepted execution
and `scheduledFirstPartyMcpTools` on its claimed turn. A human access refresh of
the schedule does not rewrite its target session's explicit pins; fresh
occurrence admission resolves that target's default intent independently.

GitHub App installation credentials are deliberately absent from this catalog.
Repository discovery and browser connect status remain model-visible, but token
minting and credential-file renewal stay host-side in the worker/runtime. No
first-party MCP, Codemode, API, SDK, event, or audit projection returns a live
installation token to the model or sandbox command surface.

For a child, an explicit array replaces the entire inherited selection rather
than adding to it, so omitted browser, computer, or scheduling names become
unavailable even when needed by the task. Keep the selection omitted for an
ordinary specialist.
For a worker that must not start, message, or follow other sessions, use the
existing `agent: { capabilities: { from: "all", subagents: false } }` and omit
tool lists. Other parent-selected tools remain inherited, and the final answer
still reaches the parent automatically. This guidance changes no inheritance,
permission, or explicit-empty semantics and adds no tool-enablement UI.

File and document resources are independent from this broad-server selection.
Attaching a resource still materializes it for the session when
`firstPartyMcpTools` is `[]` or title-only; selecting the dedicated `files` or
`docs` MCP server is a separate `tools` decision. Document search results carry
the backing `fileId`; reading an indexed chunk stays within Docs MCP, while
downloading the complete original uses Files MCP. Workspace-default policy
includes Files, but an explicit API/embedding policy may omit it.

Codex Apps follows that same separation. Enabling
`OPENGENI_CODEX_CONNECTED_APPS_ENABLED` registers `codex_apps` as a selectable
runtime MCP only for workspaces with one explicit, currently authorized Apps
credential designation; the flag alone exposes no executable tools. Omitted
session tools use the workspace default and include it as optional. Explicit and
inherited-fixed policies remain exact. A null designation means no Apps server
and there is no active-credential, pinned-credential, allocator, or static-header
fallback.

When an Apps setup attempt fails, the runtime skips Apps for that turn and logs
an Apps-specific reconnect/retry warning instead of failing the turn.
Statusless transport failures are marked retryable; provider response bodies,
URLs, headers, and credentials remain outside the public diagnostic projection.

Apps is discovered on every turn, so setup traffic (initialize and tool
listing) never publishes a `tool.auth_needed` card; otherwise a broken
designation would post a new card on every turn that selects Apps. Only a tool
call that needs Apps publishes one, at most once per prepared tool environment
(a publish that fails does not count). A designated credential that can no
longer be used (the designation was cleared or changed, the credential was
disconnected, or its owner lost the permission) is reported as
`designated_credential_unavailable`. A designated credential whose sign-in
failed (a refresh was rejected, or it is already marked for relogin) stays
`refresh_failed`, because the remedy is reconnecting that same account.

Inference and Apps authority are deliberately unrelated. The designated Apps
credential works with compatible Codex or non-Codex inference and remains usable
when every inference subscription is quota-exhausted, cooled down, allocator-
disabled, unpinned, or leased elsewhere. Loading its token and persisting its
refreshes use the designation itself as authority (this workspace's own
credential, the current designation, and its owner's current permission), never
the workspace's inference routing source, so a designation keeps working when
routing uses organization accounts or subscriptions are disabled. That authority
reaches only the designated credential, never another workspace or organization
account. A refresh it admitted still records its rotated tokens on that same row
if the designation is cleared while the provider call is in flight, so the row
never keeps a refresh token the provider has already spent. Only the current human owner of an
active connected credential may designate it, and that human must currently
hold `connections:write` (workspace-admin scope satisfies it). Any managed human
with that scope may clear the designation without owning the credential, in any
routing mode; designating still requires workspace routing. Bearer,
agent, scheduled, and service identities cannot perform either mutation. Every
Apps request rechecks the exact designation, connection status, owner membership,
and owner permission immediately before resolving/sending credentials. Reconnect
never changes a credential's owner; disconnect clears the designation and audit
event atomically. Visibility still obeys the session tool policy independently.
Codex Apps tools admitted to an attempt are projected into Codemode from the
same frozen catalog. Codemode does not proxy or reconstruct them: execution
returns to the same prepared MCP instance, so the per-request designated-owner
check and connector-wire compatibility layer remain authoritative and no static
or weaker credential copy reaches sandbox code.

### Accepted connection-use authority

Organization-user connections are selected explicitly; a session creator,
current browser user, service actor, or worker identity is never a substitute.
For activated configured MCP connections, the accepted human/API turn stores a
server-built, credential-free snapshot of the exact connection, causal human,
organization membership authorization revision, common resource authority,
grant, target session visibility/epoch, and accepted logical work. Each
physical provider request—including a safe read retry after 401—must authorize
that persisted snapshot for the exact current attempt before resolving any
credential. A `once` grant is consumed atomically when the logical turn is
accepted and is bound to that turn by its durable receipt; every physical call
and recovery attempt only validates the matching receipt, while another turn
cannot be accepted with it. Audit facts contain identifiers, generations, outcome,
and a denial reason only—never credentials, headers, arguments, content, or
provider responses.

Migration 0264 is a drained maintenance cutover because an old worker can omit
these attempt/use facts. The migration enforces the drain with live app-role
session checks around exclusive writer locks and rejects all executable
pre-activation common-user work instead of backfilling it from mutable state.
Its first bounded activation covers configured remote
MCP, API-hosted OpenAPI/GraphQL, Gmail REST, and Google Drive publication
requests; the publication adapter reauthorizes
independently before destination verification, idempotency search, and upload,
and never replays an outcome-uncertain upload. Host credential callbacks are
limited here to host MCP credential callbacks: they are invoked only after local
authorization and receive credential-free attribution. Git, sandbox, and run
credential ports are separate authorities and are not covered by migration 0264.
Activated Atlassian is omitted from direct turns, and scheduled tasks reject
activated MCP, Google Drive, and Atlassian selections, until their dedicated
acceptance/occurrence adapters land. First-party Atlassian, Fiken, Slack and
social surfaces remain explicit successors (scheduled knowledge-source sync was
removed);
workspace and `legacy_user` connections remain on their bounded compatibility
path rather than being silently upgraded.

An activated personal connection freezes its physical origin separately from
the target workspace. Exact common authority permits same-organization use and
the lifecycle-derived owner-only personal workspace even though that personal
workspace intentionally has no membership row. Workspace administrators,
other subjects, and cross-organization callers receive no corresponding
portable authority.

### Codex Apps designation parity verdict

- **Pelle/MCP:** the designated credential powers the direct model MCP. There is
  deliberately no Pelle mutation tool for choosing or clearing a human-owned
  credential; those actions require a same-origin managed-human browser session.
- **Search and command navigation:** this workspace setting is not indexed domain
  content. The existing Workspace settings route is its navigation surface; no
  separate command-palette action is warranted.
- **Event spine:** designation, clear, and disconnect-clear write secret-free audit
  events in the same transaction. They do not create session-history events or
  notifications because they are workspace configuration, not conversation work.
- **Mobile:** there is no native Opengeni administration surface. The responsive
  Workspace settings card is the supported mobile web surface.
- **Permissions and SDK:** REST and SDK mutations enforce the same
  `connections:write` managed-human boundary; enable additionally requires exact
  credential ownership, while disable does not.
- **Export and public links:** neither plane exposes credential selection or token
  material. Workspace state export remains unchanged.
- **Legal/processing scope:** this reuses the existing user-authorized ChatGPT
  connection and existing Apps destination. It adds no personal-data category,
  purpose, recipient, retention behavior, or additional owner field.

Docs MCP document retrieval projects the same canonical published Knowledge and
source revisions with permission-filtered passages. It is not another Memory or
reviewed-claim authoring system. First-party Knowledge tools provide explicit
pending-proposal reads; ordinary document search stays published-only.

Rules of thumb:

- Building a product **on top of** Opengeni (embed or API)? Per-session MCP is
  your integration point for host tools; the first-party MCP is your agents'
  steering wheel.
- Giving **every** session in a workspace a tool? Capability MCP.
- Do not proxy one MCP surface through another. Codemode is not an exception:
  it projects the worker's already-prepared attempt catalog and dispatches back
  into those same executor closures.
- A broker may refresh credentials after an upstream 401 for future requests,
  but it retries the current request only for the explicit replay-safe JSON-RPC
  allowlist: `initialize`, `notifications/initialized`, and `tools/list`.
  Malformed bodies, unknown extensions, non-list methods, and any batch with an
  unsafe entry return secret-free outcome-uncertain error `40102` without a
  second physical request and instruct the caller to verify provider state.
- Embedded hosts that already own provider connections should bind
  `ConnectionCredentialsPort.mcpCredentials` on both the API and worker. The
  host's connection remains authoritative; the sandbox bearer is never treated
  as a second GitHub/GitLab/Azure identity.

Details: the architectural capability/connection/MCP boundary in
[architecture.md](architecture.md) §7.4,
first-party mutation receipts and read/action response classes in
[mcp-response-contracts.md](mcp-response-contracts.md),
per-session servers in [session-mcp-servers.md](session-mcp-servers.md),
workspace capabilities in [capabilities.md](capabilities.md), credential
handling in [credentials.md](credentials.md), and the full Codemode design in
[design/codemode.md](design/codemode.md).
