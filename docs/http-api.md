# HTTP API overview

Opengeni's public contract is the workspace-scoped HTTP API served by
`apps/api`. Canonical protected routes include the workspace id in the URL, and
every request resolves to an internal access grant before route code touches
workspace-owned data. Most clients should use the typed
[`@opengeni/sdk`](../packages/sdk/README.md) rather than calling routes
directly; this page lists the main route families so the shape of the API is
easy to see. Authentication and access modes are described in
[`credentials.md`](credentials.md) and
[`deployment.md` § Security Boundary](deployment.md#security-boundary), and
the product-integration contract (organization API keys, organization
workspaces, external users) in [`product-integration.md`](product-integration.md).

## Core endpoints

- `GET /healthz`
- `GET /v1/config/client`
- `POST /v1/client-errors` (public web client error beacon with scrubbed,
  bounded error diagnostics; see
  [`application-observability.md`](application-observability.md#web-client-errors))
- `POST /v1/analytics-consent` (public, content-free count of analytics banner
  answers; see [`application-observability.md`](application-observability.md#analytics-consent))
- `POST /v1/workspaces/:workspaceId/chat/completions` and
  `GET /v1/workspaces/:workspaceId/models` (stateless OpenAI-compatible single
  model calls without tools; see [`chat-completions.md`](chat-completions.md))
- `GET /v1/access/me`
- `POST /v1/workspaces/:workspaceId/decisions` (stateless typed judgments;
  see [`model-inference.md`](model-inference.md))
- `POST /v1/workspaces/:workspaceId/embeddings` (stateless OpenAI-compatible
  embeddings on an organization embedding model; see [`embeddings.md`](embeddings.md))
- `GET /v1/organization-memberships` (managed-human self membership and personal-workspace identity)
- `POST /v1/organizations/additional` (managed-human creation of another isolated organization with its first shared workspace)
- bounded/keyset `GET /v1/organization-invitations` and exact subject-bound
  `POST /v1/organization-invitations/:id/accept`
- `GET|POST /v1/organizations/:id/invitations` for bounded admin listing and
  creation, plus explicit invitation revoke
- `GET /v1/organizations/:id/members` and revision-fenced member lifecycle `PATCH`
- `GET /v1/organizations/:id/product-users` for the end users a product
  manages through the API, which the member list leaves out
- `GET|PATCH /v1/organizations/:id/retention-policy`
- `/v1/organizations/:id/console/*` for organization owners and admins, and
  members by Console role (`GET access`, `GET|PUT member-roles`):
  summary, workspaces (managed by product or team), reviewable sessions with
  audited transcript reads, review level settings, audit log and API key
  usage; never available to API keys (see [`opengeni-console.md`](opengeni-console.md)).
  On a Console host, auth emails, invitation links, Google and GitHub sign-in
  returns and Stripe returns use the request's allowed host
  (`OPENGENI_BETTER_AUTH_ALLOWED_HOSTS`)
- `GET /v1/console-sign-in/start`, `POST /v1/console-sign-in/authorize` and
  `GET /v1/console-sign-in/callback`: Console's sign-in handoff from the app
  host (browser-only; see [`opengeni-console.md`](opengeni-console.md#signing-in))
- `GET|POST /v1/organizations/:id/personal-api-keys` and
  `DELETE /v1/organizations/:id/personal-api-keys/:apiKeyId` (keys that act as
  the person who created them; see [`credentials.md`](credentials.md))
- `/v1/organizations/:id/agents/*` for Console agents (organization agents),
  for organization keys holding `agents:read` / `agents:manage` and the
  organization's owners and admins: agents and their versions (`GET|POST`,
  `GET|PATCH /:agentId`, `PUT /:agentId/draft`, `GET /:agentId/versions[/:version]`,
  `POST /:agentId/publish`, `GET /:agentId/publish-operations`,
  `GET /:agentId/movable-chats`, `POST /:agentId/archive`, owner-only
  `POST /:agentId/management`), code deploys (`GET /by-key/:key`,
  `PUT /by-key/:key/apply`), tool servers (`/tool-servers[/:key[/tools]]`),
  chats and usage per agent (`GET /:agentId/sessions|usage`, also
  `sessions:read`), the Console test workspace (`POST /test-workspace`) and
  test chats (`POST /:agentId/test-chats`, `idempotencyKey` to start once;
  the tester's own chat through `GET /:agentId/test-chats/:sessionId[/events]`
  and `POST /:agentId/test-chats/:sessionId/messages|approvals/:approvalId|control`).
  Organization keys need `agents:read` to read and `agents:manage` to change;
  `movable-chats` needs both, and reading test chats needs `agents:manage`.
  Tool server writes and
  publishing with `moveRunningChats` need a key for all workspaces. See
  [`agents.md` § Console agents](agents.md#console-agents)
- `PUT|GET|DELETE /v1/workspaces/:workspaceId/end-users/:externalUserId/tool-credentials/:toolServerKey`
  (an end user's stored login for an organization tool server; `PUT`/`DELETE`
  need `tool_credentials:write`, `GET` returns metadata only and needs
  `agents:read`) and `GET /v1/workspaces/:workspaceId/organization-agents`
  (published organization agents chats in the workspace can name)
- `GET /v1/workspaces` (`?view=page&limit=&cursor=` returns one page, see below)
- `POST /v1/workspaces`
- `POST /v1/workspaces/:workspaceId/sessions`
- `GET /v1/workspaces/:workspaceId/sessions/:sessionId`
- `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/model-settings`
- `GET /v1/workspaces/:workspaceId/sessions/:sessionId/events`
- `GET /v1/workspaces/:workspaceId/sessions/:sessionId/events/stream` (SSE; backfills from Postgres by event sequence)
- `POST /v1/workspaces/:workspaceId/sessions/:sessionId/events`
- `GET /v1/workspaces/:workspaceId/sessions/:sessionId/links` (`?fresh=true` skips the status cache), `POST .../links` and `DELETE .../links/:linkId`: the chat's Linked items with live status ([session-status-and-links.md](session-status-and-links.md))
- `GET /v1/workspaces/:workspaceId/sessions/:sessionId/links/:linkId/pull-request` (`?fresh=true`): a linked pull request's header, files, discussion, commits and checks for the PR tab

`GET /v1/workspaces?view=page` returns `{ workspaces, nextCursor }`: at most
`limit` (a positive integer, default 100; a larger limit than 200 returns 200)
of the caller's workspaces, newest first. Pass `nextCursor` back as `cursor`
until it is null. A `limit` or `cursor` alone also selects the page view. Only
the page's workspaces are read, so the request costs the same however many
workspaces the caller has. Without any of them the route returns the
historical complete array for older clients. SDK: `listWorkspacesPage({ limit,
cursor })` returns one page (an older API's array is a single last page), and
`listWorkspaces()` follows the pages and returns every workspace, newest
first. An older API's array, on any of its requests, is the whole answer.

`GET /v1/workspaces/:workspaceId/sessions?view=page&sessionIds=<id>,<id>`
selects up to 200 known sessions (SDK: `listSessionSummaryPage(workspaceId,
{ sessionIds })`). It narrows the caller's ordinary list: private sessions of
other people, archived rows (unless `archiveStatus=all`) and every other filter,
including `search`, still apply, and the response carries
`sessionIdsApplied: true`. With `projection=summary` each row also has
`activeTurnId` and `latestTurn` (`id`, `status`, `startedAt`, `finishedAt`): the
last queued turn, else the executing turn, else the most recently finished one.
Hosts that keep their own record of a chat read its title and state this way
instead of copying events.

`GET /v1/workspaces/:workspaceId/sessions?view=page&scheduledRuns=group`
(SDK: `{ scheduledRuns: "group" }`) folds runs of one automation (chats the
scheduler started for the same `scheduledTaskId`) into one row: the matching run
that comes first in the list's sort (the newest, by activity or creation),
placed by its own sort key, with `scheduledRuns: { count, truncated? }`.
`count` covers only runs that pass the same filters and the caller's access,
itself included, up to 100 (`truncated: true` beyond). The cursor pages by these rows, so a page of
`limit` rows always holds `limit` new rows while more exist, however many runs
sit in between. The response carries `scheduledRuns: "group"`; older servers
ignore the parameter and omit it. Pinned runs stay in `pinned`. Read the runs
behind a row with `scheduledTaskId=<id>` (an automation id; requires
`view=page`), an ordinary filter whose response echoes `scheduledTaskId`: when
the echo is missing, the server ignored the filter and the list is unfiltered.
Cursors carry over between folded and unfolded reads of the same list, so a
run that leaves the list between pages (archived, pinned) can let its
automation appear again on a later page, and an automation with a new run
moves above the cursor: dedupe rows by `scheduledTaskId` and reread the first
page on change, as for any activity-ordered list. On a folded page, a row's
`scheduledTaskId` is set only for the scheduler's runs; unfolded pages keep
the `metadata.scheduledTaskId` value, which any chat can carry.

`GET /v1/workspaces/:workspaceId/sessions?view=project_chats&channelIds=<ids>&limit=<n>`
(SDK: `listProjectChats`) returns the newest chats of several projects in one
request, for sidebars that preview every project. `channelIds` takes 1 to 40
comma-separated project ids and `limit` 1 to 5 chats per project (5 when
omitted); anything outside those limits is a 400, and other list filters are
ignored. The response is `{ available, projects: [{ channelId, sessions,
nextCursor }] }` in the order asked for. Each project's `sessions` are the first
rows of its own list with `view=page&projection=summary&parentSessionId=null&scheduledRuns=group&includePinned=false`,
under the same access rules, and `nextCursor` continues that list. A project
that is empty, unknown or hidden from the caller has no chats. Check support
before using the answer: an older server ignores the view and returns its plain
array of sessions, and a server still building the index for this read, or a
caller it is not offered to, gets `available: false`. In both cases read each
project's own list instead; the SDK method reports both as `available: false`.

### Changing a session's model settings

`PUT /v1/workspaces/:workspaceId/sessions/:sessionId/model-settings` requires
`sessions:control` and ordinary access to the target session. A workspace API
key with that permission can update sessions it can access in its own workspace.
Agent attempts keep using the existing `session_set_model` tool; their attempt
credentials are not accepted on this endpoint.
Pass all three desired settings and a UUID `idempotencyKey`. For example:

```json
{
  "model": "gpt-5.6-sol",
  "reasoningEffort": "high",
  "latencyMode": "standard",
  "expected": { "model": "gpt-5.6-terra", "latencyMode": "ultrafast" },
  "idempotencyKey": "2348d108-9bc0-436d-8428-74e8f23e2b57"
}
```

- **200:** Returns `sessionId`, the applied `model`, `reasoningEffort`,
  `latencyMode`, `effectiveFrom: "future_turns"`, and
  `releasedCapacityWaitTurnId` (a turn ID or `null`). An exact retry with the
  same key returns the original result, even if defaults or policy changed later.
- **400:** Invalid input, a model disallowed by policy, or a model that cannot
  run with the requested reasoning effort or latency mode. The server does
  not substitute a different setting.
- **409:** If any field supplied in `expected` differs from the current
  session defaults (as exposed by `GET`), nothing changes and
  `error.details.current` contains all three current settings. Omitting
  `expected` is an unconditional update. Using an applied key with different
  input returns `idempotency_conflict`.

No message is sent and idle or paused sessions are not resumed. Newly
admitted turns, including scheduled and automated turns that continue the
session, inherit the new defaults unless they specify an override. A running
turn and already accepted queued turns keep their execution settings. As with
the existing model switch, an eligible turn waiting on subscription capacity
can continue on the new model; its ID is returned if it was moved.

`PUT /v1/workspaces/:workspaceId/sessions/:sessionId/retention` with
`{ "keepLive": true | false }` exempts a session from the idle-session archive
(`sessions:control`; 409 `SESSION_ARCHIVED_READ_ONLY` once archived). Session
create accepts `keepLive: true` too. Sessions carry `retention` (`keepLive` and
the archive state); messages to an archived session return 409
`SESSION_ARCHIVED_READ_ONLY`. The session list accepts
`contentArchivedOnly=true` to list only archived sessions, and
`GET /v1/config/client` reports `sessionArchive: { enabled, idleDays,
maxIdleDays }` when the deployment archives idle sessions: its standard idle days
and the most a workspace may choose with `sessionArchiveIdleDays` in its settings
(422 above it, null follows the standard).
`GET /v1/workspaces/:workspaceId/session-archive-preview?idleDays=N` counts the
chats already idle that long. `PUT
/v1/workspaces/:workspaceId/sessions/:sessionId/archive` with
`{ "archived": true }` archives a chat for everyone (`sessions:control`; any
principal with it, including a workspace or organization API key that is not a
workspace member; in a Personal workspace only its verified owner), and
`{ "archived": false }` brings it back: exactly within ten seconds, and later
by restoring its stored content in the background (`retention.archive.restoring`
until done; 409 `session_archive_busy` while it is being stored or its stopped
work is settling, 409 `session_archive_restore_root` for a sub-chat). A restored
chat whose work the Archive stopped is idle and resumed again, so it takes new
messages. 409 `session_archive_blocked`
lists what keeps a chat live, including sub-chats still in use
(`active_sub_chat`), which `confirmActiveSubChats` archives too, and chats marked
keep-live (`keep_live`), which `confirmKeepLive` archives when a person asked for
it; they stay marked. See
[`session-storage-lifecycle.md`](session-storage-lifecycle.md).

Session create accepts `unattended: true` for a session no person will follow
until its task ends, such as an API automation or another headless run. The
agent is told that a question would end the work unanswered, so it settles open
choices with the most conventional option, does the reversible work, leaves
steps only a person can take undone and reports its assumptions and those
steps. Tools that wait for a person (`request_human_input`,
`interaction_request_human`) are not offered. A call that needs someone's
approval under the workspace's tool permissions is not run and not approved:
it returns at once with an error result saying nobody can approve it in an
unattended session, so the agent works around it and lists it as a step left
for a person. Permissions and approval policy stay exactly as configured; no
approval request is opened for the refused call. The setting is recorded at
create under the reserved `_opengeniUnattended` metadata key (session create
ignores a caller-supplied value for it). It is not inherited by child
sessions, a fork of the session is attended (a person makes it to continue the
work), and a keyed retry that changes it is an idempotency conflict. Omitted or
`false` keeps the ordinary interactive behavior.
A top-level `unattended: true` create with an `initialMessage` and no `goal`
also gets a goal to complete that message, so the run keeps going until the
agent completes or pauses it, within the deployment's continuation and budget
limits like any goal (see [goals](goals.md#unattended-single-requests)). Pass
`goal: null` to create it without one.

Session reads include `unattended`, whether the next turns run unattended.
`PUT /v1/workspaces/:workspaceId/sessions/:id/unattended` with
`{ "unattended": true | false }` turns it on or off from the next turn (the
chat's **Work without me** switch in the Settings tab uses the same call; SDK
`updateSessionUnattended`). The switch changes only whether a person is waited
for: while it is on, a call that needs approval is refused as above, and a
question or hand-off to a person returns at once with a result saying no one
will answer. The system instructions and tool list follow how the chat
started and never change mid-chat, so earlier requests stay cacheable: a chat
that started unattended (the create option, or a scheduled or event-triggered
chat that started unattended) keeps the unattended instructions and has no tool
that waits for a person, and a chat that started attended keeps both tools.
Each turn whose setting differs from how the chat started carries a short note
in that turn's input instead: the unattended guidance when the chat was
switched to work without a person, or that a person is now present and can
answer when a chat that started unattended is attended again (the agent then
asks in its reply). A
turn already waiting for a person's answer resumes attended when that answer
arrives. It needs `sessions:control`, returns the session, and returns 409
`SESSION_ARCHIVED_READ_ONLY` for an archived session. A fork keeps this switch.

Chats that a scheduled task or event trigger starts are unattended by default,
because no person answers during the run. A task sets `agentConfig.unattended`
to choose explicitly; a task that sets `agentConfig.approvalTimeoutSeconds`
without it stays attended, since its owner chose to answer its approvals. A
task that posts into an existing chat follows that chat.

Explicit choices win: the create option, the switch (or its API call) and a
task's own `agentConfig.unattended` stay until someone changes them. Only the
automatic default for scheduled and event-triggered chats ends by itself:
when a person sends a message in the chat from the web app, Slack or a voice
call, the chat runs attended from that message on (its approvals wait for that
person; its instructions stay as the chat started). Messages sent with an API
key, from an embedding product or by another agent do not change it.

Session goals support `GET`, `PATCH`, and idempotent `DELETE` on
`/v1/workspaces/:workspaceId/sessions/:id/goal`; `GET` 404s for a goal-less
session unless the client opts in with `?absent=null` (200 `null`). See
[`goals.md`](goals.md).

The `agentSetup` session metadata key is reserved for the Agents page's
guided setup ([Agent setup kept on its chat](agents.md#agent-setup-kept-on-its-chat)):
a chat created with it, and every chat it starts, works under that setup's
Can use floor. Don't use the key for anything else.

Scheduled tasks add `GET /v1/workspaces/:workspaceId/scheduled-tasks/attention`
(failed runs and schedules blocked by an unusable account) and the owner-only
`POST .../scheduled-tasks/:taskId/refresh-access`; see
[`scheduled-task-access.md`](scheduled-task-access.md).

Expired offboarded personal data and the organization-tenancy parity check are
explicit operator commands, not API routes; see
[`organization-tenancy.md`](organization-tenancy.md).

## Usage allowance endpoints

- `GET|PUT|DELETE /v1/workspaces/:workspaceId/allowance`
- `POST /v1/workspaces/:workspaceId/allowance/grants`
- `PUT /v1/workspaces/:workspaceId/members/:subjectId/allowance`
- `PUT /v1/workspaces/:workspaceId/members/external/:source/:externalId/allowance`
- `GET /v1/workspaces/:workspaceId/usage` (period selection and member pagination)
- `GET /v1/workspaces/:workspaceId/usage/me` (authenticated subject only)

See [usage allowances](usage-allowances.md) for USD-micro units, CAS,
organization-only budget authority, workspace-admin member splits, frozen
attribution, and post-call overshoot. The packaged conversation proxy serves
only the own-usage read; it never forwards allowance mutations or the roster.
The same suffixes exist beneath
`/v1/workspaces/external/:workspaceSource/:workspaceExternalId` for exact,
existing organization-tenant lookups without provisioning or expanded authority.

## Task usage limit endpoints

- `GET /v1/workspaces/:workspaceId/sessions/:sessionId/usage-limit`
- `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/usage-limit`
- `usageLimitMicros` on `POST /v1/workspaces/:workspaceId/sessions` (new roots only)

See [task usage limits](session-usage-limits.md) for the API-equivalent basis,
root scope, compare-and-set writes, person/host-only authority, the
`session_usage_limit_reached` refusal and rollout. The packaged conversation
proxy forwards neither the routes nor the create field.

## GitHub endpoints

- `GET /v1/workspaces/:workspaceId/github/app`
- `GET /v1/workspaces/:workspaceId/github/connect`
- `GET /v1/workspaces/:workspaceId/github/repositories`
- `POST /v1/workspaces/:workspaceId/github/repositories/sync`
- `GET /v1/workspaces/:workspaceId/github/installations/select`
- `POST /v1/workspaces/:workspaceId/github/installations` (legacy, `410 Gone`)
- `DELETE /v1/workspaces/:workspaceId/github/installations/:installationId`
- `POST /v1/workspaces/:workspaceId/github/app-manifest`
- `GET /v1/github/app-manifest/callback`
- `GET /v1/github/setup`
- `GET /v1/github/oauth/callback`

See [`github-app.md`](github-app.md) for the authority contract.

## Document and Knowledge endpoints

- `GET /v1/workspaces/:workspaceId/document-bases`
- `POST /v1/workspaces/:workspaceId/document-bases`
- `GET /v1/workspaces/:workspaceId/document-bases/:baseId/documents`
- `POST /v1/workspaces/:workspaceId/document-bases/:baseId/documents`
- `POST /v1/workspaces/:workspaceId/document-bases/:baseId/documents/:documentId/reindex`
- `GET /v1/workspaces/:workspaceId/knowledge/entries`
- `POST /v1/workspaces/:workspaceId/knowledge/entries`
- `POST /v1/workspaces/:workspaceId/knowledge/entries/search`
- `POST /v1/workspaces/:workspaceId/knowledge/entries/prepare-save`
- `POST /v1/workspaces/:workspaceId/knowledge/entries/review`
- `GET /v1/workspaces/:workspaceId/knowledge/entries/:entryId`
- `GET /v1/workspaces/:workspaceId/knowledge/entries/:entryId/history`
- `GET /v1/workspaces/:workspaceId/knowledge/entries/:entryId/reach`
- `PUT /v1/workspaces/:workspaceId/knowledge/entries/:entryId/reach`
- `POST /v1/workspaces/:workspaceId/knowledge/entries/:entryId/review`
- `POST /v1/workspaces/:workspaceId/knowledge/entries/:entryId/restore`
- `POST /v1/workspaces/:workspaceId/knowledge/entries/:entryId/archive`
- `POST /v1/workspaces/:workspaceId/knowledge/entries/:entryId/file/download-url`
- `GET /v1/workspaces/:workspaceId/knowledge/review-groups`
- `POST /v1/workspaces/:workspaceId/knowledge/drops`
- `POST /v1/workspaces/:workspaceId/knowledge/files/:fileId/prepare`

The former `knowledge/memories` routes answer `410` `memory_replaced`.

See [`knowledge.md`](knowledge.md).

## Connected Machine endpoints

All return `404` unless `OPENGENI_SANDBOX_SELFHOSTED_ENABLED=true`:

- `POST /v1/enrollments/device/start` (agent-side, unauthenticated)
- `POST /v1/enrollments/device/poll` (agent-side, unauthenticated)
- `POST /v1/enrollments/device/lookup`
- `POST /v1/enrollments/token/exchange` (agent-side headless enroll-token redemption)
- `POST /v1/workspaces/:workspaceId/enrollments/device/approve`
- `POST /v1/workspaces/:workspaceId/enrollments/device/deny`
- `POST /v1/workspaces/:workspaceId/enrollments/token` (mint a headless enroll token)
- `GET /v1/workspaces/:workspaceId/enrollments`
- `POST /v1/workspaces/:workspaceId/enrollments/:enrollmentId/revoke`

`POST /v1/workspaces/:workspaceId/sessions` (and the `session_create` MCP tool)
accept `targetSandboxId` (the enrolled machine to run on) and `workingDir` (the
per-session folder; only valid alongside `targetSandboxId`, and omitted means
the machine's default working root). See
[`connected-machines.md`](connected-machines.md).
