# Organization and workspace integrations: credentials, webhooks, MCP identity

Register once for your organization. A product with one workspace per customer
can use one signed credential-provider callback and one webhook registration
across all its customers, with one secret per registration. Use the host's
full-access organization API key for setup, not an `asUser()` client:

```ts
import {
  putOrganizationCredentialProvider,
  createOrganizationWebhook,
} from "@opengeni/sdk/workspace-integrations";

const filter = { externalSource: "product:production" };
const { secret: credentialSecret } = await putOrganizationCredentialProvider(
  client,
  organizationId,
  { url: "https://product.example/opengeni/credentials", workspaceFilter: filter },
);
const { webhook, secret: webhookSecret } = await createOrganizationWebhook(
  client,
  organizationId,
  {
    url: "https://product.example/opengeni/events",
    eventTypes: ["turn.completed", "turn.failed", "session.requiresAction"],
    workspaceFilter: filter,
  },
);
// Store both secrets now: they are returned only on first creation.
```

Organization administration, individual webhook reads, and signing-secret
rotation are opt-in functions from `@opengeni/sdk/workspace-integrations`,
not methods on the eager `OpenGeniClient`. Pass `client` first, then the same
organization/workspace and resource arguments. Existing browser-used workspace
methods remain on the client.

`workspaceFilter.externalSource` matches the workspace's `external_source`
exactly (case-sensitive, no trimming; at most 200 UTF-8 bytes). Every organization
provider/webhook body must include `workspaceFilter`: `{ externalSource: "…" }`
or explicit `null` for all non-personal workspaces. Missing filters and `{}` are
rejected with 422. PUT replaces configuration: omitted optional fields reset
to their defaults, rather than preserving previous values.

The filter is **scoping convenience, not a security boundary**. A caller with
`workspace:create` can choose `externalSource` and `externalId`. Credential
providers and webhook receivers must authorize by mapping the trusted
Opengeni `workspaceId` to their own tenant. Never authorize from `externalId`
or the filter alone; neither proves that the workspace belongs to your customer.
Use separate organizations for stronger environment separation.

The filter only ever selects shared workspaces. Organization webhooks never
cover Personal workspaces, because they would send a member's private chat
activity to the organization's endpoint. The organization credential provider
covers members' Personal workspaces only when `allowPersonalWorkspaces` is
`true` (default `false`), whatever the filter says. Its requests from a
Personal workspace carry that workspace's id and, for turns, the member as
`initiatingHuman`; map them to that person, not to a customer tenant. A
Personal workspace owner may still configure a workspace-level provider or
webhook through the existing owner-only authority; their own provider wins
over the organization's.

An organization provider or webhook can also be limited to chosen shared
workspaces with `allowedWorkspaceIds`: `null` (the default) is every shared
workspace, including ones added later, and a list is only those. Each listed id
must be one of the organization's shared workspaces, or the request fails with
422 naming the unknown ids. The list and the filter both apply, so a workspace
must be on the list and match the filter; the Personal switch alone still
decides Personal workspaces. Unlike the other provider fields, a PUT that
leaves `allowedWorkspaceIds` out keeps the stored list (every shared workspace
on create), so a client that doesn't know it never widens where the provider
works. A webhook PATCH that leaves it out also keeps it. In organization
settings the choice reads "Every shared workspace", "Selected workspaces" or
"Workspaces your product created"; the API can combine a list with a filter.

Four integration primitives let a product run agents on a standalone
Opengeni deployment the same way an in-process host could: supply
short-lived credentials to the sandbox and remote MCP servers, learn when work finishes, recognize
which turn called its MCP server, and pick the sandbox image. All four are
configured through the API or `@opengeni/sdk`; none requires deployment code.

Canonical sources: `packages/contracts/src/workspace-integrations.ts`
(request and response contracts),
`packages/contracts/src/workspace-integration-wire.ts` (the zod-free event
list, headers, and signature scheme, exported as
`@opengeni/contracts/workspace-integration-wire` so the SDK root stays
zod-free), `packages/db/src/workspace-integrations.ts`
and migration `0536_workspace_integration_primitives.sql` (storage and the
delivery outbox), migration `0546_organization_integration_primitives.sql`
(organization defaults, filtered deliveries, and identity),
`apps/api/src/routes/workspace-integrations.ts` (shared workspace routes),
`apps/api/src/routes/organization-integrations.ts` (organization authority adapter),
`apps/api/src/workspace-webhook-dispatch.ts` (delivery pump),
`apps/worker/src/activities/workspace-credential-provider.ts` (credential
provider adapter), and `packages/sdk/src/workspace-integrations.ts` (host
helpers).

Managing organization registrations requires a canonical managed-cookie human
who is the organization's owner or an admin (admin rights in one organization
grant nothing in another), the canonical local administrator, that person's
agent acting as them (a connected agent, or a chat they gave full access) whose
access includes `account:admin`, or a verified organization-scoped
**full-access API key**.
Full keys hold `api_keys:manage` and `workspace:admin`, not `account:admin`;
the same organization-key control rule used to manage organization API keys
applies here. Read-only organization keys, workspace-scoped keys, and `asUser()`
clients and host-signed delegated bearers cannot manage organization integrations.
Cookie/local browser mutations require the same-origin check used by organization
integration policy. Workspace registrations require
`workspace:admin`. An agent turn's own credentials are refused at both scopes,
so an agent can never change where its own credentials come from or where
events go on its own authority; only an agent acting as a person, within the
access that person gave it, can. Signing secrets are generated by Opengeni, stored encrypted with
`OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`, and returned only once, at creation.
Outbound requests use the deployment's pinned outbound policy: DNS is pinned,
private and special-use targets are refused unless the destination is explicitly
allowed below or `OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS` is set, and URLs must use
`https` outside local and test environments.

### Trusted private-network destinations

Self-hosted operators can permit individual internal services without opening all
private networks to custom connectors:

```sh
OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS=admin-api.example.com:443,auth.example.com:8443
```

The equivalent Helm value uses the existing shared API/worker configuration:

```yaml
config:
  OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS: "admin-api.example.com:443,auth.example.com:8443"
```

The default is empty. Entries are comma-separated exact DNS hostnames (or IPv4
addresses), optionally followed by a port from 1 through 65535. Names are
case-insensitive; a trailing DNS dot is equivalent. Whitespace around entries is
ignored. A bare hostname allows any port; `:443` also matches an HTTPS URL with
no explicit port. Subdomains require their own entries. Wildcards, suffixes,
CIDRs, IPv6 literals, URLs, paths and credentials are not accepted.

This is deployment-level network permission for **all users**, not a grant of
application access: use only services intended to be reachable by the
deployment's connectors and retain their normal authentication/authorization.
Keep `OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS=false` (its default);
that older flag still allows every private destination when enabled. Local/test
environments retain their existing private-network exception.

The list is enforced by the shared outbound transport for MCP discovery, OAuth
resource/server metadata, registration, token exchange/refresh and tool calls,
as well as integrations using that transport. It does not disable HTTPS or TLS
certificate validation. Every request and followed discovery redirect checks
its own host and port and pins the validated DNS answers to the actual socket.
A redirect or separately advertised OAuth endpoint on another private host
needs its own entry; an unlisted host resolving (or rebinding) to the same IP
gets no permission. Public destinations remain permitted by the existing
policy. Credential-bearing OAuth requests and MCP calls still refuse redirects.
Apply the same setting to both API and worker processes and restart them after
changing it; Helm's shared config map supplies both.

## One signature scheme

Every request Opengeni sends to a product endpoint carries

```text
OpenGeni-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```

Verify against the exact raw body before parsing it, and reject timestamps
more than five minutes from now. The SDK does both:

```ts
import { verifyWebhookEvent, verifyCredentialProviderRequest } from "@opengeni/sdk";

const { event } = await verifyWebhookEvent({ body: rawBody, headers, secret });
const request = await verifyCredentialProviderRequest({ body: rawBody, headers, secret });
```

Both throw `OpenGeniSignatureError` on a bad or stale signature.

## Credential provider and workspace overrides

One optional endpoint per organization, plus one optional override per workspace.
Any workspace provider row overrides inheritance: enabled uses that provider;
disabled pauses credentials for the workspace and means **none**, not fallback.
Only the absence of a workspace row inherits a matching enabled organization
provider; a Personal workspace inherits it only when its
`allowPersonalWorkspaces` is on. A selected provider returning `not_applicable` or failing does not
switch to another provider. When a provider is selected, Opengeni calls it
before a turn's sandbox work and again before the returned material expires.
It replaces the deployment's injected `runCredentials` port for the turn
and reuses the same lifecycle: values are delivered off the sandbox manifest,
files are written below one Opengeni-owned directory, renewals swap files in
place, and reconnect notices reach both the model and the UI.

```ts
// Optional: override the organization's callback for one workspace.
const { secret } = await client.putWorkspaceCredentialProvider(workspaceId, {
  url: "https://product.example/opengeni/credentials",
  timeoutMs: 10_000,
});
// Store `secret`; it is not returned again except via explicit rotation.
// PUT fully replaces URL/enabled/timeout; omitted options reset defaults.
```

Opengeni POSTs:

```json
{
  "type": "credentials.request",
  "lane": "organization",
  "mcpServers": [{ "id": "product-capabilities", "url": "https://product.example/mcp" }],
  "purpose": "provision",
  "forceRefresh": false,
  "accountId": "…", "workspaceId": "…", "sessionId": "…", "rootSessionId": "…",
  "parentSessionId": null, "turnId": "…", "attemptId": "…",
  "initiator": { "kind": "subject", "subjectId": "user:alice" },
  "initiatorContext": {
    "kind": "human",
    "initiator": { "kind": "subject", "subjectId": "user:alice" },
    "context": {}
  },
  "initiatingHumanSubjectId": "user:alice",
  "initiatingHuman": { "subjectId": "user:alice", "externalIdentity": null },
  "sandboxBackend": "modal", "sandboxOs": "linux"
}
```

`purpose` is `provision`, `renewal`, `test` (an administrator's Test
connection; see [Test requests](#test-requests)), or `event_subscription`: a
workspace MCP event source that listens to a server by URL needs headers for
it. That request is not a run: the run ids are the nil UUID, the initiator is
the service `event_subscription`, `mcpServers` holds the one server, and
`eventSubscription: { sourceId, serverUrl }` names the source. Return `mcp`
headers for that URL, or `not_applicable`. The provider answers with one of:

```json
{ "status": "ok",
  "environment": { "ARM_CLIENT_ID": "…" },
  "files": [{ "path": "gcp/key.json", "content": "…", "mode": "0400" }],
  "fileEnvironment": { "GOOGLE_APPLICATION_CREDENTIALS": "gcp/key.json" },
  "git": [{ "host": "github.com", "password": "ghs_…" }],
  "mcp": [{ "url": "https://product.example/mcp",
    "headers": { "Authorization": "Bearer …" },
    "expiresAt": "2026-09-24T19:00:00Z" }],
  "expiresAt": "2026-09-24T19:00:00Z",
  "authNeeded": [] }
{ "status": "not_applicable" }
{ "status": "auth_needed", "authNeeded": [{ "reason": "expired", "providerDomain": "github.com", "message": "Reconnect GitHub" }] }
```

- `fileEnvironment` points an environment variable at the absolute path of
  one returned file.
- `git` entries become a credential-store file plus a read-only Git
  credential helper, so the next `git` command uses a renewed token.
  `username` defaults to `x-access-token`.
  Repository resources without `connectionId`, `credentialBindingId`,
  `connectionType`, or `githubInstallationId` use this helper for their initial
  clone: provision → clone → agent. Only an exact URI host match supplies
  credentials; no provider or matching host means an anonymous clone, with
  strict failure unless `optional` is set. Explicit Opengeni connections keep
  their own credential path; enabled providers suppress inferred GitHub App
  bindings for bare resources. Tokens never enter remotes or `.git/config`.
  Connected Machines neither clone resources nor receive platform credentials.
- Providers that need repository-path selection (for example, multiple GitHub
  installations on one host) can return a renewable helper through `files` and
  `fileEnvironment`, with its Git configuration in `environment.GIT_CONFIG_*`.
  Set `credential.useHttpPath=true` and explicitly reset `credential.helper`
  before the custom helper. The worker validates and stamps the provider's
  configuration count (0–128); the clone hook resets ambient helpers and reapplies
  only that declared helper chain, in order. Explicit Opengeni connection
  selections continue to use their own helper. `OPENGENI_PROVIDER_GIT_CONFIG_COUNT`
  is worker-owned bookkeeping, not a host-supplied authorization flag.
- `expiresAt` schedules renewal five minutes early; without it Opengeni
  refreshes every 30 minutes.
- Scope echoes are added by Opengeni; the provider does not return them.

For `asUser` turns, the new `initiatingHuman` field carries the product's own
identity, without a reverse mapping:

```json
{ "subjectId": "external_user:<internal uuid>",
  "externalIdentity": { "source": "product:production", "externalId": "your-user-id" } }
```

It is resolved from the exact accepted initiating human's organization-scoped
external identity record, never from the session creator. No known human means
`initiatingHuman: null`; an internal human or missing mapping has
`externalIdentity: null`. Existing `initiator` and `initiatingHumanSubjectId`
fields are unchanged. These fields are informational identity, never
authorization: authorize users and tools with the authenticated connection.

A chat can go on after its person lost access to the workspace, for example to
finish a goal. Such a request is for nobody: `initiatingHumanSubjectId` and
`initiatingHuman` are null, and wherever the person would be named, in
`initiator` and in the `via` chain below, it says
`{ "kind": "service", "subjectId": "person-left" }`, without their label.
Answer with workspace credentials as for any service turn. A loss during a turn
counts from the next renewal. The host's `runCredentials` and `gitCredentials`
ports get the same.

`initiatorContext` carries the **exact accepted turn's frozen provenance**, not
the session creator, latest human, or mutable session metadata. Its `kind` is
`human`, `service`, or `agent` (the newest frozen `via` hop is an agent
delegation). `initiator` retains the full accepted causal identity, including a
signed service's subject and label; `context` retains the accepted non-secret
host context without rewriting its keys. Service assertions are bounded to
4096 UTF-8 bytes at acceptance. The complete object is part of the raw body
covered by `OpenGeni-Signature`; `verifyCredentialProviderRequest` returns its
typed value unchanged. It is optional in SDK types only for older senders;
upgraded workers always send it on provision and renewal.

When the turn was sent with, or follows from, a credential limited to selected
workspaces, `context` also holds `opengeniLimitedCredential: true`. Opengeni
sets it; a host can't. It can be added during a turn, when such a credential
answers a question or decides an approval. It is never removed, and nothing else
in the accepted context changes.

Agent-created children inherit their calling turn's service identity and
`context.via` records the exact calling session, turn, attempt, and execution
generation. Internal continuations and child lifecycle inputs keep their
existing service principal: at claim, their `via` chain freezes the exact
target causal turn's session/turn ids, identity, and context. Each hop's context
excludes its own `via`, avoiding recursive chains. Chains retain the root and
newest hops, up to 32, with `viaTruncated: true` when clipped. Coalesced internal
turns carry their own batch's `context.updateIds`, never a sender's older batch.
Retries and renewals retain the same accepted facts, apart from that one
addition. No historical missing
service provenance is reconstructed from current session state.

Usage records (`usage_events`) copy the accepted context of the session or turn
they name, in at most 4096 bytes. A larger context stays whole on the session or
turn; its usage record keeps the initiator, its label, the credential
restriction, `opengeniLimitedCredential`, the first hop and as many of the newest
hops as fit, without the hops' own contexts or `updateIds`, and is marked
`contextTruncated: true` (and `viaTruncated: true` when hops are missing).

These fields grant **nothing** and do not replace `initiatingHuman`, the delegated
grant subject, permissions, or Opengeni's existing authorization checks. A host
can apply its own credential-issuance policy to a scheduled service turn without
pretending it is a human turn. For example, after independently mapping the
trusted workspace id to its tenant and verifying the scheduled occurrence:

```ts
const request = await verifyCredentialProviderRequest({ body: rawBody, headers, secret });
const tenant = await tenants.byOpenGeniWorkspaceId(request.workspaceId);
const origin = request.initiatorContext;
if (!tenant || origin?.kind !== "service" ||
    origin.initiator.subjectId !== "product:scheduled-drift" ||
    typeof origin.context.occurrenceId !== "string" ||
    !await scheduledPolicy.authorize(tenant.id, origin.context.occurrenceId)) {
  return Response.json({ status: "not_applicable" });
}
// Return only the credentials this tenant's scheduled-check policy permits.
return Response.json({ status: "ok", environment: await scheduledCredentials(tenant.id) });
```

For an inherited continuation, apply that same host policy to the original
service identity/context retained in the causal `via` chain, and validate the
causal chain required by your policy. Never treat `kind`, a service label, an
occurrence id, or the mere presence of a human as an authorization by itself.

### Renewable MCP headers

Attach and select your remote MCP as usual when creating a session:

```ts
await client.asUser("your-user-id", { source: "product:production" }).createSession(workspaceId, {
  initialMessage: "Inspect my infrastructure",
  mcpServers: [{
    id: "product-capabilities",
    url: "https://product.example/mcp",
    allowedTools: ["inspect_infrastructure"],
  }],
  tools: [{ kind: "mcp", id: "product-capabilities" }],
});
```

Return `mcp` entries from the credential provider's `ok` response. `url`
matches only a selected, session-attached remote MCP by its exact normalized
URL (WHATWG URL normalization), never by id. The request's `mcpServers` lists
these selected product-supplied targets so your provider can authorize each URL.
Selection uses the same effective turn policy as execution, including session
defaults on composer and omitted-tools Send follow-ups. Optional and deferred
servers remain selected; frozen scheduled selections are not widened.
A reused id at a different endpoint cannot receive credentials for your URL.
Deployment MCPs, workspace connectors and local bridges are not eligible.
Servers with `connectionRef` use native connection authentication only: they
never enter the provider's target list or receive provider headers, including
historical turns without account-binding snapshots. Provider headers cannot
replace an authorized native account or disclose native-denied selections.
Provider headers override same-named static headers
case-insensitively while valid; renewal replaces the turn-local material.
Header values are secret material: never placed in session events, history,
logs, or the sandbox manifest.

Each entry inherits the response-wide `expiresAt`; an entry-specific expiry
can shorten it. The earliest expiry schedules the shared renewal lifecycle.
With neither expiry, material lasts until replacement or turn completion and
refreshes on the default 30-minute cadence. Failed renewals retain the last
good headers only until their expiry. After that, affected server calls fail
with an explicit auth-unavailable error until renewal succeeds; static headers
are never silently restored. Unmatched, ambiguous, unselected, or non-remote
entries are skipped per target with a metadata-only warning; unrelated tools
and the turn keep working. Duplicate normalized URLs and malformed material
are rejected by validation. MCP-only turns renew even when
no sandbox is started.

Each response accepts at most 32 servers, with 1–32 headers each; header names
are HTTP tokens up to 128 characters, values at most 16 KiB, and each server's
headers at most 64 KiB. Duplicate targets and case-insensitive duplicate names
are rejected. Control characters, transport-owned `mcp-session-id`,
`mcp-protocol-version`, `content-type`, `accept`, `host`, `content-length`, and hop-by-hop
headers (including `connection`, `keep-alive`, `proxy-authenticate`,
`proxy-authorization`, `te`, `trailer`, `transfer-encoding`, `upgrade`) are
rejected. `expiresAt`, when provided, must be a future ISO timestamp with timezone.

If the provider cannot be reached or answers badly on the first call, the turn
continues without host material and shows a `refresh_failed` reconnect notice.
A failed renewal keeps the last good material and retries with backoff. The
agent can also call `refresh_credentials` (found through tool search) after a
command fails on an expired token.

### Organization tool servers

Console agents (see [agents.md, "Console agents"](agents.md#console-agents))
use organization tool servers. A `per_user` server's login comes from, in
order: this credential provider (the server is in the request's `mcpServers`
like any selected remote MCP, and the request body is unchanged), then the
end user's stored login
(`PUT /v1/workspaces/:workspaceId/end-users/:externalUserId/tool-credentials/:toolServerKey`,
`tool_credentials:write`, write-only), then headers the chat sent for that
server. A `per_user` server never falls back to a shared key; without a
login the chat runs without it and records `session.tool_server.unavailable`.

## Webhooks

Up to ten endpoints per organization and ten per workspace, each with its own
secret and a subset of:

| Event type | Sent when |
| --- | --- |
| `turn.completed` / `turn.failed` / `turn.cancelled` / `turn.superseded` | A turn settles. `turn.superseded` means a new message (a Steer) took over the turn before it finished, or that the turn's message was read inside another turn before it started (for example a message sent with `delivery: "add_or_send"` that joined the running turn); read the turn's `turn.superseded` event through the API for its `targetTurnId`. Subscribe to all four to hear about every turn once |
| `session.status.changed` | The session status changes |
| `session.requiresAction` | The agent waits for a tool approval |
| `session.humanInput.requested` | The agent asks the user a structured question |
| `session.notification.posted` / `session.notification.withdrawn` | An agent or Opengeni notified a person, or withdrew a notification; see [Notifications](#notifications) |
| `usage.threshold_reached` / `usage.exhausted` / `usage.period_reset` | Allowance lifecycle signals; see [usage allowances](usage-allowances.md#errors-and-event-handling) |
| `recording.started` / `recording.finished` | A meeting recording began, or stopped with all its audio uploaded (or, with `interrupted: true`, was ended because its device never came back); see [recordings](recordings.md#events) |
| `recording.transcript.ready` / `recording.transcript.failed` | A transcript version finished or failed, including re-runs; `errorCode: "superseded"` means a newer version replaced it |
| `recording.transcript.current_changed` / `recording.speakers.updated` | Someone switched the shown transcript version, or named, moved or edited speakers and text |
| `recording.notes.updated` | Someone, or an agent, saved a meeting's written-up notes |
| `recording.images.updated` | An image was added to or removed from a meeting; `data` has `imageId`, `imageChange` (`added` or `removed`) and `imageCount` |
| `recording.deleted` | A recording and its audio, transcripts and speaker matches were deleted |
| `app.record.added` / `app.record.changed` / `app.record.removed` | A record was added to, changed in or removed from an App's collection (one event per record). `data` has `appId`, `collection`, `change`, `recordId`, `recordKey`, `version` and, when everyone who can open the App may read it and it is at most 4 KB, `record`; otherwise `recordWithheld` or `recordTruncated` is set. Bulk imports send none; putting the same data again sends none |
| `app.sql.changed` | Rows were written to an App's SQL database: `data` has `appId`, `rowsWritten` and the saved `query` that wrote, if one did. Sent after the App's database commits, best effort |

App events carry `data.chainDepth` and, when an automation run made the change,
`data.automationId` and `data.automationRunId`.

Organization webhooks accept session and recording events. A create or update that names
`usage.*` or `app.*` returns HTTP 422 with guidance to register a workspace webhook instead;
the shared public event-type vocabulary remains unchanged.

```ts
// Optional extra delivery destination for one workspace.
const { webhook, secret } = await client.createWorkspaceWebhook(workspaceId, {
  url: "https://product.example/opengeni/events",
  eventTypes: ["turn.completed", "turn.failed", "session.requiresAction"],
});
```

The body is a thin event; read details through the API:

```json
{ "id": "<session event id>", "type": "turn.completed", "lane": "organization", "workspaceId": "…",
  "workspace": { "id": "…", "externalSource": "product:production", "externalId": "tenant-42" },
  "initiatingHuman": { "subjectId": "external_user:…",
    "externalIdentity": { "source": "product:production", "externalId": "your-user-id" } },
  "sessionId": "…", "turnId": "…", "sequence": 42,
  "occurredAt": "2026-09-24T18:00:00.000Z", "data": { "status": "idle" } }
```

Turn events also carry what the turn cost in `data.usage`; see
[What a turn cost](#what-a-turn-cost).

### Notifications

`session.notification.posted` carries the notification (`key`, `title`,
`subtitle`, `body`, `facts`, `link`, `urgency`, `replaced`) and who it is for:

- `data.recipientSubjectId`: the person it is for. A notification to the
  person the session works for names the same person the Opengeni inbox
  does: for a notification from a turn, the person who started that turn
  (never the chat's owner in their place); outside a turn, the session's
  owner, else its creator, else its scheduled task's owner. A notification
  to another member names that member.
- `data.sender`: `{ subjectId, label }`, the person the session works for,
  on whose behalf the agent sent it. `label` is their workspace member label,
  else their account name or email, else `"A teammate"`; it is display text
  only.
- `data.undeliveredReason: "no_human_recipient"`: the session works for no
  person (a key or service started it), so Opengeni notified nobody; there is
  no recipient or sender, and the receiver may deliver it itself.

A notification is identified by workspace, session, recipient and `key`. A
post with the same four updates the earlier one in place (`replaced: true`);
the same `key` may be used for different recipients in one session, each its
own notification. `session.notification.withdrawn` has `key` and, when it
withdraws one person's copy, `recipientSubjectId`; without a recipient it
withdraws every copy of that key in that session, whoever it was for.

#### Who wrote it: `data.origin`

Both notification events carry `data.origin`, recorded by the code that
wrote the notification (never inferred from its key, so an agent cannot make
its notice look like one of Opengeni's):

- `{ "kind": "agent" }`: an agent wrote it with its notify tool. Its title
  and body are the agent's own words for the person.
- `{ "kind": "platform", "type": "…", "facts": { … } }`: Opengeni wrote it
  about its own workings. Its title and body are English text built from
  `facts`, so a product that relays notifications in its own words or
  language can word it itself from `type` and `facts`, or leave it out.

A withdrawal carries the origin of the notification it withdraws, whoever
withdrew it. The platform types are a stable list
(`NOTIFICATION_PLATFORM_ORIGIN_TYPES` in `@opengeni/contracts`); types are
only ever added. **Treat a platform `type` you do not know as not relayable
as-is**: suppress it or show a generic notice of your own, since new types
appear without notice. Facts are scalar values (at most 16); times are ISO
8601 UTC, names and labels are display text, and reason codes are stable
snake_case identifiers to which new codes may be added. Tolerate a missing
fact.

| `type` | When | `facts` |
| --- | --- | --- |
| `capacity_wait` | A top-level chat's turn waits long for model capacity or credits | `turnId`, `provider`, `reason`, `resetsAt` (or null), `actionRequired`, `pinnedAccount`, optional `accountLabel`, `accountPersonal` |
| `connection_card` | The agent waits on a connection card | `action` (`connect`, `reconnect`, `grant_access`), `service`, `providerDomain`, `reason` (or null), optional `connectionId`, `capabilityId`, `toolName` |
| `connection_reconnect` | A connection stopped accepting its saved sign-in or key | `service`, `providerDomain`, `connectionId`, optional `connector` (what the workspace calls the connector), `accountLabel` (only where the chat may name the account) |
| `automation_throttle` | An automation reached its runs-per-hour limit | `taskId`, `taskName`, `maxRunsPerHour`, `resumesAt` |
| `automation_chain_limit` | An automation skipped events from a chain of other automations | `taskId`, `taskName`, `limitedEvents`, `maxChainDepth` |
| `automation_owner_only` | An automation in a shared chat skipped events only its owner may see | `taskId`, `taskName`, `withheldEvents` |
| `automation_trigger` | An automation's trigger stopped receiving events | `taskId`, `taskName`, `reason` (a code, or null) |
| `schedule_blocked` | A schedule's runs keep failing or being skipped | `taskId`, `taskName`, `reason` |
| `schedule_paused` | A schedule paused itself because its runs cannot succeed | `taskId`, `taskName`, `reason` |
| `missed_call` | Nobody answered an agent's call | `callId`, `callReason` (the agent's words), `callerLabel` (or null) |

Notifications stored before origins were recorded were given one from their
key, whose facts hold only the identifiers the key contains (for example only
`taskId`). Deliveries queued before the field existed lack `origin`.

Subject ids are Opengeni subjects (`user:…`, `external_user:…`), not your
product's user ids. A relay that delivers notifications maps them with its own
tenant-scoped user mapping (for `external_user:` subjects, the external
identity you provisioned), scoped by `workspace`. The notification's own
fields may be delivered to its recipient as they are, also to a member who
cannot open the chat it came from (a notification to another member is sent
on purpose, to someone who allowed it). Check that the recipient may read the
chat only before showing a link to it or anything you read from it.
Deliveries queued before this field existed may lack it.

Delivery is at least once. Dedupe on `id`, also sent as `OpenGeni-Event-Id`.
Deliveries are sent concurrently and may arrive out of order; use `sequence`
within a session, or treat the event as a signal to read the session's events
after your own cursor. Any 2xx acknowledges; anything else is retried with capped exponential
backoff (5 s doubling to one hour) for 12 attempts, then marked failed.
`listWorkspaceWebhookDeliveries` shows status, attempts, and the last error,
and `redeliverWorkspaceWebhookDelivery` queues a settled delivery again.
Disabling an endpoint pauses its queue; deleting it drops the queue.

Organization endpoints receive matching non-personal workspaces' selected events;
workspace endpoints still receive their own events independently. Both gain
the additive `workspace` routing object; turn events gain `initiatingHuman`
when known. Pre-upgrade queued deliveries may lack these additions.
Receivers default a missing `lane` to `"workspace"` for both session and usage
events, after verifying the signature against the unchanged raw body.
Import `listOrganizationWebhookDeliveries` and
`redeliverOrganizationWebhookDelivery` from the focused subpath for organization
registrations; call them with `client` first.

### What a turn cost

`turn.completed`, `turn.failed`, `turn.cancelled` and `turn.superseded` carry
the Opengeni credits the turn charged, in the event's `payload.usage`, in the
webhook's `data.usage`, and on each turn from
`GET /v1/workspaces/:workspaceId/sessions/:sessionId/turns` (`listTurns`):

```json
"usage": {
  "creditsMicros": 41230,
  "tokens": { "input": 18200, "output": 950 },
  "breakdown": { "model": 39100, "webSearch": 2130, "imageGeneration": 0, "other": 0 }
}
```

- `creditsMicros` is the total, in integer USD micros (1,000,000 = $1): every
  credit debit of this session's turn, including model calls (title and
  compaction calls made within the turn too), web search, image generation,
  the bring-your-own-key platform fee and anything else (`other`, for example
  video generation). Read this field for cost tracking; `breakdown` and
  `tokens` are secondary. Divide by 1,000,000 for dollars.
- Subscription and customer-key calls charge 0 credits apart from the
  bring-your-own-key platform fee.
- `creditsMicros` is `null` when a charge of the turn has no recorded price, so
  an unknown amount is never reported as 0. `breakdown` then holds the known
  amounts.
- It is computed when the turn's terminal event is written, from the durable
  usage and credit records, so it is the same after a worker restart or a
  retried attempt. A video is charged when it starts, so one still rendering
  is included, net of the credits a refund written before the turn ended
  returned; a later refund, or a title generated after the turn, does not
  change the figure.
- Not attributed to the turn: model calls that code in the agent's sandbox
  makes through the model-call or chat-completions API (each reports its own
  `usage.cost`), knowledge-search embeddings, and a response still in flight
  when the turn is cancelled or superseded.
- Only this session's own turn: sub-agents are separate sessions and report
  on their own turn events. To keep all of a request's cost on one turn, turn
  sub-agents off with `agent: { capabilities: { subagents: false } }` or
  `maxNestedAgentDepth: 0`.
- Turns from before this field existed return `usage: null` and their events
  have no `usage`. The field is additive: payloads stay open objects.
- End users never see it. Opengeni leaves it, and chat completions'
  `usage.cost`, out of reads a session proxy relays: reads as an end user
  (`asUser`) or with a server credential that ask for the chat projection
  (`Accept: application/json; opengeni-session=chat`, which every
  `createSessionProxyHandler` sends). `afterForward` hooks therefore don't see
  it either; a hand-written relay must send that header too.
  `sessionEventsToSseStream` and `proxySessionEventStream` remove it as well
  (`includeCreditUsage: true` keeps it for trusted consumers), and published
  Sites never carry it.
- Read it on your server in the full projection, the default for the SDK
  client and `asUser`; a client switched to `withSessionResponse("chat")`
  doesn't get it. The Console shows it too.

For a single model call, chat completions return the same amount as
OpenRouter's `usage.cost`; see [chat completions](chat-completions.md#billing).

### Management API and SDK

| HTTP | SDK helper |
| --- | --- |
| PUT / GET / DELETE `/v1/organizations/:organizationId/credential-provider` | `putOrganizationCredentialProvider` / `getOrganizationCredentialProvider` / `deleteOrganizationCredentialProvider` |
| POST / GET `/v1/organizations/:organizationId/webhooks` | `createOrganizationWebhook` / `listOrganizationWebhooks` |
| GET / PATCH / DELETE `…/webhooks/:webhookId` | `getOrganizationWebhook` / `updateOrganizationWebhook` / `deleteOrganizationWebhook` |
| GET `…/webhooks/:webhookId/deliveries` | `listOrganizationWebhookDeliveries` |
| POST `…/webhooks/:webhookId/deliveries/:deliveryId/redeliver` | `redeliverOrganizationWebhookDelivery` |

Provider PUT returns `{ provider, secret? }`, webhook creation returns
`{ webhook, secret }`, lists return `{ webhooks }` or `{ deliveries }`, and
individual webhook reads/updates return the webhook. Organization projections
use `organizationId` and `workspaceFilter`; workspace projections retain
`workspaceId`. Workspace helper names and endpoints remain available.

### Test requests

Workspace administrators can check an endpoint without waiting for real work.
Both requests are signed exactly like real ones, sent once through the same
pinned outbound policy (10-second limit), and never queued or retried:

| HTTP | SDK helper (`@opengeni/sdk/workspace-integrations`) |
| --- | --- |
| POST `/v1/workspaces/:workspaceId/webhooks/:webhookId/test` | `testWorkspaceWebhook` |
| POST `/v1/workspaces/:workspaceId/credential-provider/test` | `testWorkspaceCredentialProvider` |
| GET `/v1/workspaces/:workspaceId/inherited-integrations` | `getWorkspaceInheritedIntegrations` |

- The webhook test sends `{ "type": "webhook.test", "sessionId": null, "data": { "webhookId": "…" } }`
  with the usual `OpenGeni-Signature` and `OpenGeni-Event-Id` headers.
  `verifyWebhookEvent` accepts it; acknowledge it with any 2xx. It is not a
  subscribable event type and is never recorded as a delivery.
- The provider test targets the provider this workspace's runs use: its own
  row (also while paused), else the matching organization provider. It sends an
  ordinary `credentials.request` with `purpose: "test"`, the administrator as
  initiating human, and the nil UUID as `sessionId`, `rootSessionId`, `turnId`
  and `attemptId`. Answer as you would for a run in that workspace, or
  `not_applicable`. Opengeni validates the answer and returns only the names of
  what a run would get (environment variable names, file paths, Git hosts, MCP
  URLs, expiry); a successful provider answer's bytes never leave the API.
- Both return `{ ok, status, durationMs, error, request, responseBody, credentials }`:
  the exact signed body, and at most 1 KiB of a webhook answer or a failed
  provider answer.

`inherited-integrations` lets workspace administrators see organization
registrations that reach their workspace: the enabled organization provider
whose list and filter include it (shown even while the workspace overrides it)
and the enabled organization webhooks that also receive its events. It returns URLs and
event types only, never secrets. In a Personal workspace it lists the
organization provider only when its `allowPersonalWorkspaces` is on, and never
webhooks.

### Signing-secret rotation

POST `…/credential-provider/rotate-secret` or
`…/webhooks/:webhookId/rotate-secret` at either organization or workspace scope.
SDK helpers are `rotateOrganizationCredentialProviderSecret`,
`rotateOrganizationWebhookSecret`, `rotateWorkspaceCredentialProviderSecret`
and `rotateWorkspaceWebhookSecret`. Each returns the new secret exactly once
with `{ provider, secret }` or `{ webhook, secret }`. Rotation is immediate:
new requests/deliveries use the new secret; there is no overlap window.
Already-started outbound requests may still carry the previous signature.

```ts
import { rotateOrganizationWebhookSecret } from "@opengeni/sdk/workspace-integrations";

const { secret } = await rotateOrganizationWebhookSecret(client, organizationId, webhookId);
```

Deliveries are enqueued inside the transaction that records the session event;
enqueue errors are logged without aborting the turn's lifecycle transaction.
A pump in every
API replica claims them with short leases, so replicas share the work and a
crash only delays a delivery. Settled deliveries are pruned after seven days.

Usage events are workspace-scoped, without a synthetic session/turn identity
or session sequence. Periodic allowance maintenance in the API dispatch loop
evaluates thresholds, idle rollover, and grant expiry independently of usage
GETs. Receipt/outbox enqueue is transactional and failed maintenance retries;
bounded sweeps do not guarantee delivery at the exact wall-clock boundary. See
[usage allowances](usage-allowances.md#errors-and-event-handling) before using
them for a product meter.

## MCP identity

Every agent `tools/call` includes the native turn metadata. Only session-attached
product-supplied remote MCPs receive `initiatingHumanExternalIdentity`:

```json
"_meta": { "opengeni": { "workspaceId": "…", "sessionId": "…", "turnId": "…",
  "attemptId": "…", "initiatingHumanSubjectId": "external_user:…",
  "initiatingHumanExternalIdentity": {
    "source": "product:production", "externalId": "your-user-id"
  } } }
```

It lets a product's MCP server attribute a call to the exact turn and person.
It is informational: authorize with the connection's own credential, as
before. Opengeni sets it from the worker's trusted turn scope after any caller
metadata, so it cannot be replaced by a caller.
`initiatingHumanExternalIdentity` is `null` for an internal human or missing
external mapping. It is informational identity, never authorization.
Workspace connectors, deployment/third-party MCPs and local bridges never receive
this embedder external identity. Provider/webhook identity lookup is restricted
to a member of the workspace or the exact turn's initiating human.

Once the turn's person has lost access to the workspace, a call names nobody:
`initiatingHumanSubjectId` and `initiatingHumanExternalIdentity` are null, as in
a [credential request](#credential-provider-and-workspace-overrides). Who a call is for is read when
Opengeni starts working on a turn, so a loss during a turn counts from the next
turn, or from when the same turn is picked up again, for example after a
question was answered.

## Default sandbox image

The deployment lists images a workspace may use in
`OPENGENI_SANDBOX_IMAGE_ALLOWLIST` (comma-separated references). A workspace
selects one through its settings:

```ts
await client.listWorkspaceSandboxImages(workspaceId); // { images, selected }
await client.updateWorkspaceSettings(workspaceId, {
  defaultSandboxImage: "ghcr.io/acme/sandbox@sha256:…",
});
```

The selection applies to new Docker and Modal boxes. A value that is not on the
allowlist is rejected with 422, and the allowlist is checked again at use, so
removing an entry returns its workspaces to the deployment image. Changing the
image of a running box rotates it through the normal capture-and-restore path.
The sandbox artifact runtime is available only on the deployment image, so
build a custom image `FROM` the release sandbox image and keep that in mind for
document/presentation/spreadsheet tools.
