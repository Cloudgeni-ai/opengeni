# Product integration

Audience: product teams integrating a standalone Opengeni deployment through
`@opengeni/sdk` or `@opengeni/react`.

Opengeni should normally remain a service behind the product backend. The
product owns its users, tenant admission, business data, navigation, and Skill
catalog. Opengeni owns durable agent sessions, turns, events, approvals, files,
tools, and execution.

## Native app AI processing consent

`GET /v1/me/ai-processing-consent` returns `{ required, disclosure, consent }`
for a signed-in human (browser or native app). Render the server's `disclosure`
as-is and ask explicitly; opening the screen is not consent. `POST` to the same
path with `{ "version": "<disclosure.version>" }` grants permission. `DELETE`
withdraws it. Both return the same state shape. A browser mutation must be
same-origin. API keys, delegated callers and agents cannot use these routes.
The SDK methods are `getAiProcessingConsent`, `grantAiProcessingConsent`, and
`withdrawAiProcessingConsent`.

The version is an opaque digest of the rendered title, body, provider names
and privacy URL. The response contains only the current active grant or `null`.
Granting a new version ends the previous grant and preserves the old receipt.
The server keeps the rendered disclosure with each receipt. When `POST` returns
409 with `error.details.code = "ai_processing_consent_version_mismatch"`,
reload and show the new disclosure; do not accept it automatically.

Requests from an iOS app session that start new model processing are refused with 403 and
`error.details.code = "ai_processing_consent_required"` until the person grants
the current version. This includes chat submission, realtime voice and
dictation. Reading chats, pausing work and settling or stopping an existing
call remain available. Finalizing already-recorded audio saves the capture,
but without consent the transcript returns `state: "failed"` with
`errorCode: "ai_processing_consent_required"` and can be retried after consent.
Only iOS enforces consent initially. Other native clients, ordinary web, and
API-key processing are unchanged. Withdrawal does not recall data from a
provider or cancel work already admitted.

Set `OPENGENI_AI_PROCESSING_CONSENT_PROVIDERS` to the comma-separated display
names of the deployment's providers that receive data from AI features, and
`OPENGENI_AI_PROCESSING_CONSENT_PRIVACY_URL` to an HTTPS privacy page (defaults
to `OPENGENI_LEGAL_PRIVACY_POLICY_URL` if set). Configure the real names before
distributing a native app; the generic upstream disclosure is not a deployment
provider list. The disclosure also covers providers people or their organizations
connect through a subscription or API key. Keep these settings consistent across
API replicas.

## Chat client response shape

The console, mobile and packaged chat UI explicitly select `client.withSessionResponse("chat")`.
These SDK clients send `Accept: application/json; opengeni-session=chat` on JSON requests. Session
responses for chat reads, lists and mutations then omit `instructions`, `skills`
and `effectiveTools`. Console/mobile chat views and embedded conversations use this
small response. The console's Agent tool details and “create agent from chat” read
`client.getSessionConfiguration(workspaceId, sessionId)` explicitly. The SDK's
default remains the full response with required `Session` fields, so upgrading a
server or SDK alone does not break existing field readers. Compact clients return
`ChatSession`; callers needing configuration use the explicit method, or
`GET /v1/workspaces/{workspaceId}/sessions/{sessionId}/configuration`, with
`sessions:control` and access to the session. The packaged relay refuses that read
and `model-context` when `createSession` makes setup server-owned. This does not
change stored configuration, worker input or agent-facing MCP reads. Older APIs
retain their old response until upgraded. Requests without this Accept preference retain the
historical full response for previously shipped clients. Custom browser relays
must add this Accept preference themselves, not let a browser choose the legacy response.
The packaged relay does this automatically. This is an additive rollout; a future
default change requires a separate compatibility decision after old clients migrate.
Using the existing `Accept` header adds no CORS preflight requirement on older APIs.

```ts
const client = new OpenGeniClient({ baseUrl }); // existing full SDK contract
const chatClient = client.withSessionResponse("chat"); // separate client; leaves client unchanged
const chat = await chatClient.getSession(workspaceId, sessionId); // ChatSession
const configuration = await chatClient.getSessionConfiguration(workspaceId, sessionId); // Session
```

Public React hooks, `OpenGeniProvider` and `createEmbeddedSessionClient` honor the
client supplied by the application; they do not switch an existing full client
to compact responses. For a custom chat, pass `chatClient` to the provider or
hook. Passing the compact client directly to a hook also selects its compact
return type; existing default/full hook callers retain the full `Session` type.
The packaged chat's own clients explicitly opt in.
Exported structural clients and annotated hook options also default to full
responses. Custom compact wrappers can write `SessionClientLike<ChatClient>` or
`UseSessionOptions<ChatClient>` (with `ChatClient` imported from the SDK). The
embedded adapter preserves the input client's full or compact return contract.

For cross-origin relays, use the SDK's `OPENGENI_BROWSER_REQUEST_HEADERS` for CORS
allowed request headers and `OPENGENI_BROWSER_RESPONSE_HEADERS` for exposed response
headers. The API and packaged relay share the response list; server-route adapters
inherit it. Preserve those headers at every hop, including same-origin relays.
Missing history metadata produces one SDK console warning per client, naming the
unreadable headers and the exposure configuration to fix. See
[the proxy guide](../docs-site/integrate/proxy-from-any-backend.mdx#headers).

API and SDK/embedded requests use credits, not monthly app-plan credit.
Connected AI subscriptions are for paid-plan app work and cannot serve API
requests; an explicit selection returns `subscription_api_unavailable` (403),
and an omitted model skips subscription defaults. Own provider API keys remain
supported. Their platform fee is configuration-driven; at
`OPENGENI_BYOK_PLATFORM_FEE_BPS=0` there is no fee or paid-credit admission
requirement for it. See [billing-origin.md](billing-origin.md) for funding and
the existing internal-account legacy terms.

A self-hosted operator that owns the subscriptions it connects can let its own
product's API requests use them by setting
`OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED=true` on the deployment (default
`false`); the operator is responsible for its provider's terms. See
[deployment.md](deployment.md) and
[billing-origin.md](billing-origin.md#connected-subscriptions-and-api-work).

The canonical server-side integration uses:

- one **organization API key** held only by the external backend;
- one Opengeni **organization workspace** for each smallest product group that
  may share workspace-scoped agent authority and resources;
- workspace-scoped session and file APIs after the backend resolves that
  mapping; and
- inline session Skills loaded from the external backend's own Skill store.

An organization workspace has wire `kind: "shared"`. Use “organization
workspace" in customer-facing integration guidance; `shared` is the exact wire
value. Personal workspaces are excluded from this service-provisioning model.
The separate verified `asUser` lane can access its own provisioned Personal
workspace; an unscoped service key cannot. See the external-user section below.

The repository Skill `.agents/skills/opengeni-client` guides the coding agent
that builds this integration, not the resulting product chatbot. Use it in the
implementation session; never attach implementation guidance to customer-facing
runtime sessions. The product continues to own its own session Skill catalog.
When a create uses an idempotency key, its ordered `installedSkillIds`
selection is immutable: a retry may repeat it exactly, but changing or removing
the selection conflicts instead of replaying a differently configured session.

## Default integration: the full conversation

The default is Opengeni's complete conversation experience inside the product:
`@opengeni/react`'s `SessionConversation` (plus `@opengeni/react/compiled.css`,
branded with `--og-*` tokens), backed by the normal session SDK through
`createSessionProxyHandler`, a tenant/user-scoped same-origin proxy on the
product server. Streaming, replay, queue, steer, approvals, structured human
input, attachments, and pause/resume all work without a hand-written proxy.
Deviate only when the product needs a materially different interaction model
(headless `@opengeni/react/session` hooks), a non-React frontend (SDK only), or
compute surfaces (the workbench); see
[Browser and React integration](#browser-and-react-integration).

```bash
bun add @opengeni/sdk @opengeni/react
```

The embedder speaks only its own ids (user, tenant): one backend route plus
one component. Workspaces are created on first use, Opengeni adds each user to
the workspace on their first request, and the organization id is derived from
the API key.

```ts
// lib/opengeni.ts. Server only: the organization API key never reaches the browser.
import { Opengeni } from "@opengeni/sdk/chat";

export const og = new Opengeni({ apiKey: process.env.OPENGENI_API_KEY! });
```

```ts
// app/api/opengeni/[...path]/route.ts (Hono, Express, Bun.serve and workers: see below)
import { createSessionProxyRoute } from "@opengeni/sdk/next";
import { og } from "@/lib/opengeni";

export const dynamic = "force-dynamic";
export const { GET, POST, PUT, PATCH, DELETE } = createSessionProxyRoute(og, {
  resolve: async (request) => {
    const me = await authenticate(request); // the product's existing session check
    if (!me) return new Response("Unauthorized", { status: 401 });
    return { user: me.id, tenant: me.orgId }; // or { user: me.id } for one workspace per user
  },
});
```

```tsx
// app/assistant/assistant.tsx (browser): no provider, client, or workspace id.
"use client";
// session-ui has no optional peers; the root also exports the workbench.
import { OpenGeniChat } from "@opengeni/react/session-ui";
import "@opengeni/react/compiled.css";

export function Assistant() {
  return <OpenGeniChat baseUrl="/api/opengeni" />; // or <SessionConversation baseUrl=... sessionId={id} />
}
```

`baseUrl` makes the component create the browser `OpenGeniClient` for the
mount and use the workspace the proxy resolved for the signed-in user, which
the proxy reports in its client config (`workspaceId`). The provider form,
`<OpenGeniProvider client={client} workspaceId={workspaceId}>`, keeps working
for several components or the headless hooks.

`resolve` returns `{ user, tenant }` (one workspace per tenant; chats are
private per user by default), `{ user }` (one workspace per user), or
`{ user, workspaceId }` (bring your own workspace). `og.workspaceId({ tenant })`
and `og.workspaceId({ user })` translate the same ids to the workspace the
proxy uses. Without a `createSession` hook the browser creates chats with
Opengeni's own create request, limited by the user's permissions. With the
hook, chat setup is server-owned: the hook returns the complete create
request, so it is where the server chooses the agent, Skills, tools, and model
policy, and the proxy refuses the routes that would change that setup later:

<!-- doc-snippets: excerpt SessionProxyHandlerOptions from "@opengeni/sdk" -->

```ts
createSession: ({ initialMessage, idempotencyKey }) => ({
  initialMessage,
  idempotencyKey,
  agent: { identity: "You are Acme's support assistant. Friendly and brief.", capabilities: "none" },
  skills: productSkills,
  tools: [{ kind: "mcp", id: "acme" }],
  sandboxBackend: "none", // pure chat/tool agent: no sandbox to start
  reasoningEffort: "medium", // faster replies; omit for the deployment default (slower, deeper)
}),
```

A server that creates sessions itself uses the same mapping and identity:
`og.client.asUser(user.id, { source: og.source }).createSession(await og.workspaceId({ tenant }), ...)`.

Mount the handler with a framework adapter: `createSessionProxyRoute` from
`@opengeni/sdk/next` (App Router catch-all route), `toNodeMiddleware` from
`@opengeni/sdk/express`, or `toHonoHandler` from `@opengeni/sdk/hono`.
`OpenGeniChat` lists the chats Opengeni lets the resolved user read
(`listProps={{ mineOnly: true }}` for only their own) and starts new ones.

The proxy is a relay. It calls `resolve` on every request and acts only
through `asUser(user, { source })`; there is no fallback to the key's service
authority. Inside the resolved workspace it forwards every Opengeni route and
method as that user, so the browser can use what Opengeni lets the user do
there with the same requests the Opengeni web app makes, and Opengeni's
permission checks decide each one. A path naming another workspace is a 403.
Outside the workspace only the bootstrap reads answer, scoped to the resolved
workspace: `GET /v1/workspaces`, `GET /v1/access/me` (the user's effective
grant there) and `GET /v1/config/client`. The user's own inbox also passes:
`GET /v1/inbox` and `PATCH /v1/inbox/items/{id}` limited to the resolved
workspace's items, and `GET`/`PUT /v1/inbox/settings` (keep settings
read-only with `authorizeMutation` if your product owns them). So does
`GET /v1/billing/checkout/{id}`, read for the resolved workspace's
organization only and only if the user may read its billing, so a credits
payment page opened in the chat confirms there once paid. Everything
else is a 404. An external user has an inbox like an Opengeni member: their
sessions' questions, approvals, paused goals and agent notifications land
there, and the stock app shows it, so a product needs no notification
pipeline of its own. Phone pushes need the Opengeni native app and do not
reach external users.

The product narrows that surface in three places, from coarse to fine:

1. **The organization key.** An `asUser` request holds only the permissions
   both the key and the user's membership hold. A key without `schedules:*`
   or `knowledge:*` gives no user those, whatever their role.
2. **Member permissions.** Automatic membership grants the conversation
   permissions below; `addExternalWorkspaceMember` and
   `updateExternalWorkspaceMember` choose others per user.
3. **`refuse(route, context)`.** Routes Opengeni would allow but the product
   keeps closed: return `true` for a 404, or a `Response`. `route` is
   `{ method, segments, sessionId }`, with the path segments after
   `/v1/workspaces/{workspaceId}`; every hook also finds it in
   `context.route`.

`authorizeSession(sessionId, context)` adds a product-level check to every
`sessions/{id}/...` route and every request that names a chat in
`x-opengeni-session-id`. With `createSession`, the proxy refuses the routes
that would change server-owned chat setup (a chat's agent, tool policy, Skills,
variable sets, usage limit, visibility, active sandbox and Codex account,
forks, and `chat/completions`); browser MCP credential rotation is always
refused. Every action that starts model work passes through
`beforeForwardMessage` with its `delivery` and the browser's action key
(`clientEventId`): messages (`create`, `send`, `steer`, `submit`), the
person's `approval` and `answer`, `resume`, `retry`, `queue-steer` and
`realtime` voice. It is where a product admits work (billing, rate limits)
and adds per-message context. It also sees the context the browser attached
(`browserContext`, an unverified claim; for voice, once per entry) and can
keep, replace or drop it; return a `Response` to refuse. Bodies are
bounded (`maxBodyBytes`, default 1 MiB) and `modelSelection: false` removes
per-message and retry model choices. `afterForward(route, response, context)`
sees Opengeni's answer to every forwarded request before the browser does,
so the product can record what it keeps beside Opengeni (an uploaded file's
owner, a new chat's id, activity) or answer differently. When the hop to
Opengeni fails or answers 408 or 5xx for a keyed action the relay read, it
sends the action once more; Opengeni answers a repeated key with the first
outcome. Without
`authorizeMutation`, cross-site mutations (by `Sec-Fetch-Site`) and the content
types a cross-site form can send are refused, so cookie-authenticated products
should pass their CSRF check.

What users see is the UI's decision, not the proxy's: component props
(`newChat`, `listProps`, `attachments`, `voiceInput`, `realtimeVoice`,
`modelPicker`, `renderInteractiveBlock`) and `SessionApp` presets and
`features` choose the surfaces, and the stock UI also hides controls the user's
permissions do not allow. See
[Product relay](design/product-relay.md) for the design.

For a host view that should not edit another view's draft or queued prompts,
pass `composerOptions={{ draftPersistence: "local" }}` and
`chromeProps={{ queueReadOnly: true }}` to `SessionConversation` (or under
`OpenGeniChat`'s `conversationProps`). The local draft lives in memory; Send
and Steer use the regular message routes, not the server draft. Queued prompts
can still be steered, but not recalled, edited, removed, or reordered in that
view. These are UI choices, not an authorization boundary: enforce host
permissions in the relay too. Without these props, draft syncing and queue
controls are unchanged.

The handler is JavaScript. A Django, Rails, Go, PHP, or Java backend implements
the same relay in its own framework instead of running a Node sidecar: see
[Proxy from any backend](../docs-site/integrate/proxy-from-any-backend.mdx)
for the routes, headers, stripped fields, security rules, and a Django example.

Membership is automatic. When the organization key acts as a user (`asUser`)
on a shared workspace of its own organization and that user has no membership
there, the API creates one once with the conversation permissions (workspace
read, session create/read/control, file upload/read, `mcp_servers:attach`; no
admin) and continues the request. It requires exactly the authority explicit
`addExternalWorkspaceMember` requires: the key holds `members:manage` (or a
legacy `workspace:admin`) and every one of those permissions, with the
workspace in the key's scope (full-access keys qualify); otherwise the request
is a `403` as before. It is serialized on the organization membership fence,
so parallel first requests write one row. It never runs for agent attempts,
delegated or bearer user tokens, browser sessions, service-initiator requests,
linked native identities, Personal workspaces, or another organization, and it
never changes an existing membership. It also never runs for SDK per-user
workspaces (external source `opengeni-sdk:user-isolation:*`): those stay
single-user, and the SDK adds their owner explicitly with a stable onboarding
key. It never runs when the request needs a permission outside the defaults.
That includes renaming a workspace, its instructions and its custom model
entries: those take people who can start chats there acting as themselves,
which a product's user never is, so a refused request creates nothing.
The identity is re-checked as active under the same lock, and the grant
writes the same receipt and `organization_workspace_lifecycle_events` row as
explicit onboarding, attributed to the key. A user removed from a shared
workspace is added again on their next authenticated request (no tombstone: the
product owns its users; stop resolving a user it no longer admits), while a
suspended or offboarded identity stays refused. A fresh re-check of an open
stream never re-adds a membership removed while it was open.

Explicit membership still works for products that manage access themselves:
`addExternalWorkspaceMember` with an `operationId` you store first (see
[external membership operations](external-membership-operations.md)) chooses
permissions up front, and `updateExternalWorkspaceMember` with a new
`operationId` changes an existing member's permissions, including one created
automatically. Explicit onboarding after a user's first request returns a `409`
when its permissions differ from the automatic defaults; update instead.

Products that already own their users' roles can skip that mirroring:
`asUser(user, { source, membership: { permissions } })` states the user's
permissions on every request, and the API makes the stored grant equal to them
before it authorizes the request. It creates a missing member, writes only when
the grant differs, applies the same ceiling and last-administrator rules as the
explicit endpoints, and loses to a revoke that happened while the request was in
flight. Work that runs later without a request uses the last stated grant.
Removing a user is still an explicit revoke. See
[state membership on each request](external-membership-operations.md#state-membership-on-each-request).

### Configure the agent

Every session takes one `agent` object: `capabilities`, `identity`,
`instructions` and `renderer`. Sessions, the proxy's `createSession` hook, the
chat facade, scheduled tasks (`agentConfig.agent`), workspace defaults
(`settings.sessionAgentDefaults`) and a running session
(`updateSessionAgent`, from its next turn) all use the same object, and every
session reports the result as `session.agent` and `session.effectiveTools`.

`capabilities` starts from `"all"` (everything the workspace offers) or
`"none"` (the session's own tools plus asking questions and reading Skills)
and switches single capabilities: `{ from: "none", webSearch: true }`.

| Capability | Lets the agent |
| --- | --- |
| `humanInput` | pause and ask the person for a decision or missing detail |
| `notifications` | notify the person, withdraw notifications, tidy their inbox and call them (off in `"none"`) |
| `privacyFacts` | answer privacy, retention and provider questions from the deployment's facts (off in `"none"`) |
| `webSearch` | search the public web |
| `media` | generate images and videos |
| `goals` | work toward a goal across many turns |
| `subagents` | start, message and follow other sessions; list models |
| `skills` | `"read"` installed Skills, or `"manage"` them too |
| `artifacts` | publish files, documents and Sites |
| `browser` | use a browser or desktop computer |
| `schedules` | create and manage scheduled tasks |
| `knowledge` | search and save workspace Knowledge, task notes and instructions |
| `workspaceFiles` | read files uploaded to the workspace |
| `workspaceConnectors` | use the workspace's connected apps and integrations, and show Connect cards for the person to connect one (or their own computer) |
| `secrets` | use saved secrets by `{{secret:…}}` reference, save new ones and ask for them with a secure card |
| `workspaceAdmin` | manage projects, rigs, machines and connector setup |

Tools the session attaches itself (its `mcpServers` and named `tools`), sandbox
tools and runtime mechanics are not capabilities and are never toggled. A
capability the deployment does not offer is reported off in `agent.unavailable`;
requesting it returns 422 `agent_capability_unavailable`. Child sessions may
only narrow their parent (`agent_config_widening`), and a goal needs `goals`.

Every built-in tool and prompt section follows what the session can use, so
`"none"` pays only for what is relevant on each call: a neutral identity
without a shared workspace; `request_human_input` with the secret kind only
under `secrets` and Skill reviews only under `skills: "manage"`, and not at all
when nobody can answer (a session created with `unattended: true`, or
`humanInput: false`; an API-started session keeps it because the backend can
answer, and a child session because its parent agent can);
`wait_for_input` only with a sandbox, `subagents`, `goals`, `schedules`,
`browser`, `media` or `workspaceAdmin` (an answer to a question resumes the turn
on its own), and the Codemode guidance only with a sandbox or `run_on`; tool
search only when a tool is
deferred (an `optional` or connection-backed eager server still counts as
deferred); no Skill index without Skills. Sessions with a feature get the same
prompt as before. Saved workspace defaults and schedules keep notifications
and privacy facts under `"none"`. `GET .../model-context` returns the latest
request's provider body; on the native Anthropic route it also lists the
instructions, their layers and each tool.

`identity` replaces only how Opengeni introduces the agent; set it per session
(a workspace default identity, `sessionAgentDefaults.identity`, is deprecated
and ignored). `instructions` is the session `instructions` field. The prompt
order is identity, Opengeni's working style, workspace instructions, session
instructions; instructions take priority over Opengeni's default working style,
never over its safety rules or how it runs tools. `renderer` is `"opengeni"`
for Opengeni's React components (`sandbox:`/`artifact:` links and inline
visuals) or `"markdown"` for any other UI; the chat facade defaults to
`"markdown"`.

`agent` is always admitted; a new session that omits it resolves to the
workspace default or `"all"`. Sessions created before agent settings keep
`agent: null` and their exact tools and prompt. See [Agent configuration](design/agent-configuration.md)
for the design and enforcement details.

### Console agents

An organization can define its agents once instead of sending the full
configuration on every create: in Console, or as YAML files in Git deployed
with `npx opengeni agents deploy` (Console agents, off by default per
organization). Name one with `agent: "<key>"` or `agent: { ref, ... }`; the
other fields change settings for that chat only, and `instructions` are added
after the agent's. A create that names no organization agent behaves exactly
as above. With the session proxy, name it in `createSession`; the proxy drops
an organization agent sent by the browser. Server-side administration and code
deploys: `@opengeni/sdk/organization-agents`. See
[agents.md, "Console agents"](agents.md#console-agents) and
`docs-site/integrate/agents-as-code.mdx`.

### Choose who shares chats

Every session lives in the customer's workspace, so all of them share that
customer's documents, workspace instructions, Connections and integrations.
`chats` on the proxy and the chat facade decides who sees and shares the
conversations themselves:

| `chats` | Who sees the chat | Agent reach | Knowledge written to | Workspace |
| --- | --- | --- | --- | --- |
| `"private"` (default) | only the user | its own session tree | the user's personal Knowledge | the tenant's |
| `"shared"` | the workspace | the workspace | the workspace | the tenant's |
| `"isolated"` | only the user | its own session tree | the user's personal Knowledge | one per tenant user |

`chats` sets the create fields `visibility`, `agentAccess` and `memoryScope`;
explicit values in the `createSession` hook still win, and the API authorizes
each one. Private chats need the organization's private-session setting;
without it the SDK throws `OpenGeniSetupError`, which names who can enable it
(an organization owner or admin, in the API, SDK or web app). For one
workspace per user, return `{ user }` from `resolve` instead of a tenant: the
SDK provisions the workspace and adds that user as its only member through
`og.workspaceIdFor({ user }, { isolation: "user" })`, and the API never admits
anyone else to it. Legacy `"isolated"` needs the `Opengeni` facade as the proxy
target; with `{ tenant, user }` it does the same per tenant user (standalone:
`createWorkspaceIdResolver` from `@opengeni/sdk/tenant-workspaces`).
`memberPermissions` replaces that first owner grant's permissions; a
retry never restores a revoked owner grant. Set `memberPermissions` on the
facade for tenant workspaces too when your users need a role other than the
defaults (for example `artifacts:read` or `documents:search`): the SDK then
adds each signed-in user the relay or facade resolves with exactly those
permissions before their first request, with the same stable onboarding key. A `resolve` that returns a
`tenant` or `workspaceId` key with an empty or undefined value is refused
rather than falling back to the per-user workspace.

Without `memberPermissions`, automatically added users (and anonymous
visitors) receive workspace read, session create/read/control (including
Send), file upload/read, and `mcp_servers:attach` for the host's per-session
servers, never admin permissions. Per-user workspaces also get
`connections:personal`, so each person can connect their own accounts from
the chat (see [Capability connection offers](./embedding.md#capability-connection-offers)).
Set `identities: "per_user"` on the facade when each `user` you resolve is one
real person, to give tenant users the same, or `identities: "shared"` when one
`user` stands for many people, to keep it off everywhere. The organization key remains a
permission ceiling on every request. Change an existing member's permissions
with `updateExternalWorkspaceMember`; Opengeni never overwrites them. Supply
MCP URLs and credentials only in the server's `createSession` hook, not
browser input.

`agentAccess` is enforced for agents in the single session-authorization seam:
a session's own tree is always reachable, and peers are reachable when the
caller's task scope and ordinary target authorization allow it. Personal
Knowledge belongs to the verified user of the active turn, not an arbitrary
product label. Use task notes for temporary conversation-tree coordination.
Use the same Opengeni session ID for collaborators; identity must not change the
conversation address. See [Choose the credential boundary](#choose-the-credential-boundary).

### Chat facade fallback

`@opengeni/sdk/chat`'s `createChatHandler` is a fallback, not the default. Use
it only when the product already has a chat UI speaking Vercel `useChat` or an
OpenAI-shaped protocol and wants a compatible drop-in backend that reuses that
UI, or for server-side bots through `og.chat(...).send()`. It is a text-only
projection: tool outputs are dropped (the Vercel adapter emits only
`output: { status }`), there are no files, attachments, artifacts, or images,
no goals, queue, or steer UI, and reopening restores only a text snapshot.

```ts
import { Opengeni, createChatHandler } from "@opengeni/sdk/chat";

const og = new Opengeni({
  baseUrl: process.env.OPENGENI_API_BASE_URL!, // omitted = production app.opengeni.ai
  apiKey: process.env.OPENGENI_API_KEY!, // the organization id is derived from the key
});

export const POST = createChatHandler(og, {
  resolve: async (request) => {
    const me = await authenticate(request);
    if (!me) return new Response("Unauthorized", { status: 401 });
    return { tenant: me.accountId, user: me.userId };
  },
  format: "vercel", // or "openai-chat" / "openai-responses"; default streams native chunks
});

const chat = await og.chat({ tenant: "acme", user: "u_42", conversation: "c_9" });
const reply = await chat.send("What did we decide about the invoice?");
```

`tenant` becomes one organization workspace through `ensureWorkspace` (omit it
for one workspace per `user`), `conversation` one deterministic session created
on the first message, and the `user` is added to the workspace on their first
request. With a `user`, `chats`
defaults to `"private"` (personal Knowledge on; `memory: false` turns authoring
off); without one, omitted `chats` keeps workspace visibility, session-only
reach and Knowledge off. `og.chat(...)` and `resolve` also take `agent`, and the
facade's renderer defaults to `"markdown"`. The
adapters send only the latest user message. Earlier messages from the app are
imported only when the session is first created, as context on its first
message; after that Opengeni owns the history, and messages the app shows but
never sends are not added. Reopen
legacy user-namespaced conversations with `chatBySessionId`. `og.client`,
`chat.workspaceId`, and `chat.sessionId` address the same session through the
full client, so `SessionConversation` can take over without a migration. The
runnable [chat quickstart example](../examples/chat-quickstart) is one backend
server file.

## Migrating from embedded Opengeni

Use `@opengeni/sdk/session-history-import` for a backend migration from an
in-process runtime to a standalone deployment. It creates read-only historical
archives, not model-facing history or live sessions. Check the installed SDK and
target service support this contract before running the migration.

Create requires `sessions:create`; appending requires `sessions:control` and the
same authenticated importer. Grant both for a complete migration. With `asUser`,
the user's permissions apply, not the organization key's permissions.

Preserve the original external tenant and user mappings. Call `ensureWorkspace`
with the same stable external source/tenant ID, explicitly onboard admitted users
with `addExternalWorkspaceMember`, and persist the resulting workspace ID.
Imports do not grant membership or create external workspace mappings. Never
fall back to a Personal/default workspace or invent new identities to clear an
authorization failure.

Preserve title, original session/event timestamps, creator and visibility. Use
the organization-key client through `.asUser(originalExternalUserId, { source })`
for the verified external creator/owner. Without `asUser`, an organization key
creates only an ownerless workspace-shared archive. `user_private` requires the
verified owning user and the existing private-session organization enablement;
do not silently turn private source history into shared history. Keep source IDs
and any additional metadata not accepted by v1 in a host-owned migration ledger.

Before freezing event requests, re-upload retained files through the destination
workspace's existing `uploadFile` / begin-upload-complete APIs. Persist an
old-to-new file/reference map and replace payload references. Source file IDs,
signed URLs, storage and sandbox paths are not transferable authority.

The focused functions take `client` first and use its normal `requestJson`
transport:

| Function | Remaining arguments |
| --- | --- |
| `importArchivedSession` | `workspaceId, ImportArchivedSessionRequest` |
| `appendArchivedSessionEvents` | `workspaceId, importId, AppendArchivedSessionEventsRequest` |
| `importExternalWorkspaceArchivedSession` | `source, externalId, ImportArchivedSessionRequest` |
| `appendExternalWorkspaceArchivedSessionEvents` | `source, externalId, importId, AppendArchivedSessionEventsRequest` |

Create sends `{ importId, title, createdAt, visibility?, events? }`; omitted
events default to `[]`. Each event is `{ type, createdAt, turnId?, payload }`,
with a finite supported historical event type, ISO timestamp, optional UUID/null
turn correlation and a JSON-object payload. Append sends
`{ batchId, offset, events }` with a non-empty batch and zero-based event offset.
Import IDs, batch IDs and titles are at most 200 characters; each request is at
most 100 events / 1 MiB serialized UTF-8 JSON and each event at most 256 KiB.

Source timestamps support at most millisecond precision; normalize finer dates
explicitly and keep their originals in the ledger. Negative-zero JSON is rejected.

Create returns `{ session, importId, created, nextOffset }`; append returns
`{ sessionId, importId, nextOffset, replayed }`. Store the source-session to
destination-session mapping and each exact request before sending it. After an
uncertain response, retry the same actor, workspace/mapping, IDs, offset and
events. Repeated exact creates replay with `created: false`; repeated exact
append batches replay with `replayed: true`, without duplicate events. New
batches use the acknowledged `nextOffset`. Changed key reuse or an out-of-order
new offset conflicts with `409`; reconcile the ledger instead of bypassing the
conflict with new keys. The SDK performs no automatic mutation retries.

Routes are `POST /v1/workspaces/:workspaceId/session-imports` and
`POST /v1/workspaces/:workspaceId/session-imports/:importId/events`; external
mapping forms substitute `/v1/workspaces/external/:source/:externalId` for the
workspace prefix. Import functions are not root exports or eager client methods
and are not exposed by `createSessionProxyHandler` to browsers.

Completed messages, tool calls/results and goals are optional historical facts.
No event executes a tool, restores a pending approval/question, creates an active
goal, seeds `session_history_items`, starts a workflow or enqueues a model turn.
Use native payload shapes for rendering; prefer completed messages rather than
fabricating streaming activity. `session.importedArchive` is
`{ importId, importedAt, readOnly: true }`, independent of ordinary personal
archive/restore preferences. Leave `SessionConversation` unchanged behind the
existing proxy; open the returned session ID in a view-only conversation with no
Send or Steer. Continuing an imported archive is unsupported in v1; new work
needs a separate new session, not silent history injection.

The public walkthrough is in
[`docs-site/guides/integrate-your-product.mdx`](../docs-site/guides/integrate-your-product.mdx#migrating-from-embedded-opengeni).

## Boundary and ownership

For included-usage plans, per-seat equal splits, administrator sliders, custom
shares, top-ups, and monthly team budgets, see
[Usage allowances](usage-allowances.md). Allowance amounts are integer USD
micros and govern actual Opengeni credit debits; they are soft post-call
ceilings, not reservations or organization-credit purchases. Keep budget
configuration/grants in organization-authorized backend flows and use the
session proxy's own-usage route for a browser meter.

To stop one task (a root session and its child agents) at an API-equivalent
model-usage amount, set `usageLimitMicros` from your server on create or with
`setSessionUsageLimit`; see [task usage limits](session-usage-limits.md). The
browser proxy never accepts a limit from an end user.

```text
product browser / mobile client
             |
             | product session and tenant-safe routes
             v
external product backend
  - authenticates product users
  - maps product tenant -> Opengeni workspace id
  - stores the organization API key
  - stores/version-controls product Skills
             |
             | @opengeni/sdk
             v
standalone Opengeni API
  - organization workspaces
  - sessions, turns, events, files, tools, execution
```

The browser should normally call same-origin product routes. The backend must
authenticate the product user, resolve the allowed product tenant, load the
corresponding Opengeni workspace id, and reject caller-supplied workspace or
session ids that do not match that relationship.

Do not expose the organization API key to browser bundles, mobile apps, MCP
tool output, prompts, logs, or generated Skills. A short-lived signed storage
URL returned by the upload flow is scoped file-transfer authority; it is not an
Opengeni API credential.

## Choose the isolation unit first

The workspace is the unit that shares documents, workspace instructions,
Connections, and integrations. Session isolation inside it is a per-session
setting, so the default is one workspace per customer:

| Product rule | Default Opengeni mapping |
| --- | --- |
| Everyone in one product tenant may collaborate across chats | One workspace per tenant, `agentAccess: "workspace"` |
| Each user's chats must be private from other users | One workspace per tenant, `asUser()` and `visibility: "user_private"`; choose agent reach separately |
| Every chat must be isolated, including from the same user's other chats | One workspace per tenant, `agentAccess: "session"` |
| Several users access the same upstream data but their chats are private | One workspace per tenant; shared data lives there, chats use `visibility: "user_private"` |
| Groups need different Connections, integrations, or workspace instructions | One workspace per group |

This is an agent-authority decision, not only a UI visibility decision. A live
agent attempt may read, message, and control another session in the same
workspace only when the caller's `agentAccess` and target resource authorization allow it; the seam in
`packages/core/src/session-authorization.ts` enforces outbound-only task scope,
always allows a session's own tree, and filters `sessions_list` and the session
list routes the same way. Agent learning Off prevents Knowledge authoring while
existing authorized retrieval remains available. The compatibility `memoryScope`
field selects personal or workspace authoring; `off` initializes authoring to Off.

A top-level session created by an unscoped organization service key is
`workspace_shared`. The owning-user `user_private` / **Only me** capability
requires verified native-cookie or external `asUser` provenance, plus the
existing platform/organization readiness policy. An unscoped service key cannot
claim that provenance. External identity admission does not create an Opengeni
login. Broader personal-resource and durable external execution guarantees must
be verified separately from core private-session access.

An organization-admin backend may read and update
`/v1/organizations/:organizationId/private-session-settings` with its organization
key (`workspace:admin`), without a browser login or synthetic membership. Every
organization is session-tenancy activated (migration 0611), so enabling needs no
separate platform readiness. Updates require `expectedVersion`
and `operationId`; retries preserve their result and recheck live key authority.
This product setting grants no private-session access: create and use sessions
through the intended user's `asUser` context.

`firstPartyMcpTools` and `firstPartyMcpPermissions` still narrow what a session
can do, and narrowing is monotone: a child session, an agent updating its own
tool policy, a scheduled task created by an agent, and the Codemode SDK proxy
can never widen tools, permissions, `agentAccess`, canonical scope identity, or `memoryScope`
beyond the creating session. Omitting `firstPartyMcpTools` inherits the
deployment's non-connector default catalog, and omitting `tools` inherits
workspace MCP defaults; explicit empty arrays suppress those respective
selections.

A scheduled task the app creates takes the same two fields in its
`agentConfig` for the chats it starts; without them its runs get the
deployment defaults, not the selection of the app's other chats. They are set
once at creation, so give an older task the app's selection by creating it
again. Create a user's schedules as that user (`asUser`): an ownerless task has
nobody to notify, and its runs are not offered `notify_user` or `call_user`.

Creating a workspace does not create a dedicated cluster or permanently
running sandbox. It adds control-plane state and may require per-workspace
settings, Connections, and Integration installations. Provisioning hundreds of
workspaces is therefore reasonable, but a per-chat design needs automated
reconciliation and cleanup rather than repeated manual setup.

## Choose the credential boundary

| Credential | Use it when | Do not use it for |
| --- | --- | --- |
| Organization API key | One server-side product integration provisions or manages many organization workspaces in one organization | Browser/mobile clients or Personal workspaces |
| Organization API key with an explicit policy | A backend needs individually selected permissions across all or selected shared workspaces | Personal workspaces or treating a preset label as a grant |
| Organization API key with legacy `access: "read"` | A reporting backend needs shared-workspace inventory, sessions, events, and files | Creating sessions, controlling turns, or minting keys |
| Workspace API key | One backend or automation is deliberately constrained to a single organization workspace | Multi-workspace provisioning or organization administration |
| Delegated token | A host acts with short-lived, explicit user/workspace authority | A standing multi-tenant backend credential |
| Deployment access key | An operator needs a coarse configured/self-hosted deployment perimeter | Tenant identity, account selection, or workspace authorization |

An organization API key is the default for the product shape on this page. A
full-access organization key with all-shared-workspace scope is all the integration needs: it creates
workspaces, adds external members, and creates and controls sessions as those
users (`asUser`). Its `/v1/access/me` `accountGrants` (`account:read`,
`workspace:create`, `api_keys:manage`) and empty `workspaceGrants` do not list
that workspace authority. Check `credential.policy`, `credential.workspaceScope`,
and `credential.effectiveWorkspacePermissions`; the legacy `credential.access`
label alone does not establish an explicit policy's grants. On a deployment that
omits `credential`, make the idempotent call (`ensureWorkspace`) rather than
concluding the key is too weak.
Choosing it does not remove the product backend's obligation to authenticate
its own users and resolve their allowed tenant before every proxy call.

Organization-key inventory and operational requests honor the key's live
shared-workspace scope and exact permissions. To read authorized transcripts
without touching each workspace, call
`listOrganizationSessions(organizationId, { limit, cursor, scopeSubjectId?, status? })`
or iterate `iterateOrganizationSessions`; the route is
`GET /v1/organizations/:organizationId/sessions`, every row carries its
`workspaceId`, and events are then read through the ordinary workspace routes.
Personal workspaces and managed-human **Only me** sessions are never included.

Workspaces your organization key creates are **managed by the product**. Your
organization's owners and admins can review them in
[Opengeni Console](opengeni-console.md) (`/console` in the web app): sessions
of your end users, including their private ones, with transcripts, ratings and
metered cost, under a review level the organization sets (full transcripts,
metadata only, or off). Every transcript open is audit-logged. Only me chats of
Opengeni accounts are never shown, and API keys cannot use Console. You do not
need to store transcripts yourself for review.
For the legacy sessions-and-files-only tier, use
`createOrganizationApiKey(organizationId, { name, access: "read" })`.
An explicit `read_only` preset is broader: it includes every canonical
read/list/view/search permission except plaintext secret values.

## Canonical provisioning flow

### 1. Create and store an organization API key

Organization API-key administration uses the organization control plane:

| Operation | SDK method | Route |
| --- | --- | --- |
| List keys | `listOrganizationApiKeys` | `GET /v1/organizations/:organizationId/api-keys` |
| Read key metadata and policy | `getOrganizationApiKey` | `GET /v1/organizations/:organizationId/api-keys/:apiKeyId` |
| Create a key | `createOrganizationApiKey` | `POST /v1/organizations/:organizationId/api-keys` |
| Edit key metadata or policy | `updateOrganizationApiKey` | `PATCH /v1/organizations/:organizationId/api-keys/:apiKeyId` |
| Revoke a key | `deleteOrganizationApiKey` | `DELETE /v1/organizations/:organizationId/api-keys/:apiKeyId` |

Creation returns `{ apiKey, token }`, with the token shown once. Detail and PATCH
return the raw `ApiKey`, not a wrapper, and never return the token. List returns
`{ apiKeys }` over HTTP; the SDK unwraps it to `ApiKey[]`.
Store the token in the product's secret
manager and persist only non-secret key metadata in ordinary application data.
Rotate by creating the replacement, switching backend traffic, and then
revoking the old key. Do not use the legacy workspace-scoped API-key routes for
a new multi-workspace product integration.

Upgrades that introduce explicit organization-key provenance revoke ambiguous
historical null-workspace keys. If an integration predates the organization
API-key control plane, create a new organization key through the route above,
replace the stored backend secret, and discard the legacy token.

Full organization keys can provision shared workspaces, external members, and
sessions through `asUser`. Their effective workspace permissions include
`sessions:create` and `members:manage`; user requests additionally require the
user's live membership and intersect it with the key's permissions.
Read-only keys cannot provision workspaces or members, create sessions, or mint
keys. For legacy keys, workspace admin implies ordinary workspace operations
but not the literal `secrets:read` permission. For explicit policies, every
permission is selected individually: `workspace:admin` is not a wildcard.
Neither form reaches Personal workspaces directly or
bypasses session visibility. `api_keys:manage` also permits issuing narrower
workspace keys when an integration component should be constrained to one tenant
workspace. Those
child keys cannot receive account, member, workspace-creation, billing, or
plaintext-secret permissions that the workspace grant does not literally hold.

#### Explicit organization-key policies

`OrganizationAccessPolicy` has three required fields:

```ts
type OrganizationAccessPolicy = {
  preset: "read_only" | "full" | "custom";
  permissions: Permission[];
  workspaceScope:
    | { kind: "all" }
    | { kind: "selected"; workspaceIds: string[] };
};
```

| Preset | Permission selection |
| --- | --- |
| `read_only` | Every canonical permission ending in `:read`, `:list`, `:view`, or `:search`, except the secret-value read `secrets:read` |
| `full` | Every canonical, non-deprecated `Permission`, including explicit administration and plaintext-secret permissions |
| `custom` | Exactly the permissions chosen, including an empty list; no implicit permissions or workspace scopes |

The supplied preset is only a label: it never adds grants. For example,
`preset: "full"` with only `permissions: ["sessions:read"]` grants only
`sessions:read` and is returned as `custom`, not full access. The contracts
helpers in `packages/contracts/src/organization-access.ts` are canonical:
`organizationAccessPresetPermissions` builds preset permission lists;
`normalizeOrganizationAccessPolicy` maps deprecated aliases to canonical names,
deduplicates and orders permissions, and recomputes the preset from the actual
set. The SDK has handwritten wire mirrors and sends the supplied list unchanged;
it does not import contracts at runtime or expand labels.

`{ kind: "all" }` includes all current and future shared workspaces in the
organization. `{ kind: "selected", workspaceIds }` takes up to 500 unique UUIDs
for existing shared workspaces in that same organization; cross-organization,
missing, and Personal IDs are rejected. When selected workspaces are deleted the
key simply stops reaching them; an empty selection reaches none. Personal workspaces are excluded from
both scopes, regardless of preset. Workspace and organization-session lists
filter to the live scope; a selected scope never silently falls back to all.

Create a narrowly scoped reporting key from an authorized administrative backend:

```ts
import type { OrganizationAccessPolicy } from "@opengeni/sdk";

const policy: OrganizationAccessPolicy = {
  preset: "custom",
  permissions: ["workspace:read", "sessions:read", "files:read"],
  workspaceScope: { kind: "selected", workspaceIds: [authorizedWorkspaceId] },
};
const { apiKey, token } = await adminClient.createOrganizationApiKey(organizationId, {
  name: "Tenant reporting",
  policy,
});
await secretManager.store(token); // creation is the only token-returning response

const current = await adminClient.getOrganizationApiKey(organizationId, apiKey.id);
const updated = await adminClient.updateOrganizationApiKey(organizationId, current.id, {
  description: null, // clear it; omit the field to leave it unchanged
  policy: { ...policy, permissions: ["workspace:read", "sessions:read"] },
});
```

PATCH accepts `name?`, `description?: string | null`, and `policy?`, and requires
at least one change. A policy replaces the complete prior policy; it is not a
permission append or a merge of workspace IDs. Permission or scope narrowing
takes effect on the next request with the same token. Metadata-only edits
preserve legacy stored permissions and their historical `workspace:admin`
wildcard. Supplying `policy` transitions that key to `permissionMode: "explicit"`:
every `Permission`, including `workspace:admin`, must then be chosen individually
and grants no unselected permission. No token rotation is needed for an edit.

Legacy creation remains additive: omit `policy` and retain `access: "full"`,
`access: "read"`, `access: "developer_setup"`, or the top-level
`preset: "developer_setup"` alias. Omitting both policy and legacy selectors
retains full legacy semantics, not the new explicit full preset. Do not combine
an explicit policy with a legacy access tier or setup preset. `ApiKey` adds
optional `policy`, `workspaceScope`, and `permissionMode: "legacy" | "explicit"`;
`AccessGrant` adds optional `permissionMode`. Older servers may omit these fields.

### 2. Ensure an organization workspace

For each product tenant, user, chat, project, or other chosen isolation
boundary, call:

| Operation | SDK method | Route |
| --- | --- | --- |
| Idempotently resolve or create the mapped workspace | `ensureWorkspace` | `PUT /v1/workspaces/external` |

Use a stable external source/id pair from the product, not a display name, as
the idempotent mapping identity. The returned workspace is an organization
workspace and therefore has wire `kind: "shared"`. Persist the returned opaque
workspace id beside the product tenant record so later session requests do not
depend on a name lookup.

`ensureWorkspace` never selects, returns, or creates a Personal workspace.
Personal workspaces belong to individual native or external identities and are
not product tenant containers. Only an authenticated owning-user lane can use
its exact Personal pointer. Do not use `/v1/access/me`'s personal/default
workspace as a fallback for an unscoped service integration.

A server-side setup flow has this shape; use the request types exported by the
installed SDK as the exact schema authority:

```ts
import { OpenGeniClient } from "@opengeni/sdk";

const client = new OpenGeniClient({
  baseUrl: process.env.OPENGENI_API_BASE_URL!,
  apiKey: process.env.OPENGENI_API_KEY!,
});

const organizationId = process.env.OPENGENI_ORGANIZATION_ID!;
const { workspace, created } = await client.ensureWorkspace({
  accountId: organizationId,
  externalSource: "acme-product",
  externalId: productBoundary.id,
  name: productBoundary.displayName,
});

if (workspace.kind !== "shared") {
  throw new Error("Product integrations require an organization workspace");
}

await productBoundaries.storeOpenGeniWorkspaceId(productBoundary.id, workspace.id);

await client.updateWorkspaceSettings(workspace.id, {
  agentHumanInputEnabled: true,
});

const selectedSkills = await productSkillStore.resolveForSession({
  boundaryId: productBoundary.id,
  agentType: "support-agent",
});

const session = await client.createSession(workspace.id, {
  initialMessage: userMessage,
  idempotencyKey: productRequest.id,
  skills: selectedSkills,
  // Headless customer-facing sessions should choose an explicit minimal set.
  firstPartyMcpTools: selectedFirstPartyTools,
  tools: selectedIntegrationServers,
});
```

`created` is `true` only for the first successful insert. A retry returns the
same nested `workspace` with `created: false` and does not overwrite its name,
slug, or agent instructions with stale retry data.

The external source/id pair is unique within the organization. Two organizations
may independently use the same pair; neither can discover or replay the other's
workspace through this mapping. Within one organization, retries preserve the
existing workspace ID and presentation. Namespace `externalSource` to the product
to avoid collisions between products in the same organization.

The organization API key identifies the organization boundary. Never accept an
organization id, external mapping identity, or Opengeni workspace id directly
from an unauthenticated browser request.

The `externalId` identifies the product boundary; it does not create an
Opengeni human or membership. Provision lazily on first use, from the product's
user/tenant lifecycle, through a bounded backfill, or a combination. Every path
should call the same idempotent reconciler.

`getAccessContext()` / `GET /v1/access/me` intentionally returns the
organization account grant without enumerating every organization workspace in
`workspaceGrants`. Use `listWorkspaces()` / `GET /v1/workspaces` for the complete
authorized organization-workspace inventory; an empty `workspaceGrants` array does not mean
the organization has no workspaces.

Direct organization and workspace API-key requests also return optional
`credential` metadata, separate from the unchanged `accountGrants` and
`workspaceGrants`. It contains `kind` (`organization_api_key` or
`workspace_api_key`), organization-only legacy `access` (`full`, `read`, or
`developer_setup`), `accountId`, `workspaceId`, `effectiveWorkspacePermissions`,
and a plain-language `note`. Organization keys also expose optional `policy`
and `workspaceScope`. Their null `workspaceId` identifies an organization key,
not an all-workspaces grant: consult its all/selected shared-workspace scope.
Personal workspaces are always excluded; a workspace key names its one workspace.
`credential.effectiveWorkspacePermissions` expands `workspace:admin` only for
legacy keys, preserves exact explicit-policy grants, excludes account-only permissions, and includes
`secrets:read` only when explicitly granted. Full organization keys include
`sessions:create` and `members:manage`, so the backend can provision workspaces,
external members, and `asUser` sessions. User requests still require live
membership; this metadata bypasses neither session visibility nor
literal secrets authority. It is omitted for `asUser`/external-actor requests,
humans, delegated tokens, and other caller contexts. Older servers may omit
`credential`; do not infer missing authority from an absent field.

### 3. Create sessions inside the mapped workspace

Once the backend has resolved the authorized workspace id, ordinary operational
routes remain workspace-scoped:

- create a session with
  `POST /v1/workspaces/:workspaceId/sessions` / `createSession`;
- replay events with
  `GET /v1/workspaces/:workspaceId/sessions/:sessionId/events`;
- stream events with
  `GET /v1/workspaces/:workspaceId/sessions/:sessionId/events/stream`;
- send messages and control events through the documented workspace-scoped
  session methods; and
- upload files through `POST /v1/workspaces/:workspaceId/files/uploads` before
  attaching them to a session.

Use a stable session `idempotencyKey` when a product request may be retried. If
the product must persist its cross-reference before the initial turn starts,
also preallocate `requestedSessionId` and store it with that same logical
operation.

## Automated work

For product jobs, bots, and webhooks, keep the organization or workspace API key
on the backend and use `client.asService(name, context?)`. It returns a new
client of the same class without changing the original. Attribution is not
permission: the API still checks the key's authority, and service work cannot
impersonate a human or borrow their Personal workspace, personal Connections,
Knowledge, or Only me vaults. Do not use a synthetic `asUser` identity for a job.

The helper sends `x-opengeni-service-initiator` (a name matching
`^[a-z0-9][a-z0-9:._-]{0,63}$`) and, when supplied,
`x-opengeni-service-context` (a flat JSON object with string, finite-number, or
boolean values, at most 2 KiB of serialized header bytes). Context is non-secret
attribution, not credentials or a permissions request. `asService` and
`asUser` / `asLinkedUser` are mutually exclusive; start each lane from the
unscoped client. Reapplying `asService` replaces its name and context.
The server rejects mixed user/service headers with 422. Opengeni-owned
provenance fields such as `via` and `label` are reserved context keys.
Session create, Send, and Steer freeze this service principal with no initiating
human; a scheduled task created in this lane freezes it for its occurrences.

For a private repository owned by the product, configure a
[workspace credential provider](workspace-integrations.md#credential-provider)
once during provisioning, then select the repository in the job:

```ts
const { secret } = await client.putWorkspaceCredentialProvider(workspace.id, {
  url: "https://product.example/opengeni/credentials",
});
await productSecrets.storeCredentialProviderSecret(workspace.id, secret);

const job = client.asService("acme:reports", { jobId: jobRecord.id });
const session = await job.createSession(workspace.id, {
  initialMessage: "Read the repository and summarize the latest report changes.",
  idempotencyKey: `reports:${jobRecord.id}`,
  resources: [{
    kind: "repository",
    uri: "https://gitlab.com/acme/reports.git",
    ref: "main",
    provider: "gitlab",
    access: "read",
  }],
  skills: productSkills,
  tools: [],
  firstPartyMcpTools: [],
  bundledSkillIds: [],
});
```

The product endpoint verifies the signed request and independently authorizes
its exact workspace/session scope before returning short-lived `git` credentials
for `gitlab.com` and an `expiresAt`. It must not treat the service name or context
as authorization. Keep tokens out of the repository URI and prompt. Use managed
compute for cloning; a Connected Machine owns its existing checkout and Git
authentication, so Opengeni does not clone repositories or inject Git tokens there.

## Skills are external product data

Ordinary Opengeni sessions include `builtin:opengeni-client` for product
integration and `builtin:opengeni-help` for general product questions. Both are
readable with `skill_read` without a sandbox, installation, Pack, or repository
attachment. The client guide helps discover/connect required resources and adapt
implementation, verification and handoff to the product. Only descriptors enter
the initial prompt; the agent reads relevant guidance on demand.

`.agents/skills/opengeni-client` is the single authored source, also usable by
coding agents in a cloned repository. `bun run sync:client-skill` copies it exactly
to the runtime's bundled assets and renders the public docs mirror
`docs-site/reference/opengeni-client-skill.mdx`; `bun run check:client-skill` and
the unit suite check both for drift. These assets ship with runtime packages and production process
bundles, so managed, self-hosted and local deployments use the same guide without
fetching GitHub at runtime. Edit the canonical source, not the generated copy.
The old `opengeni-product-integration` Pack is not needed or restored.

Control Opengeni's bundled guidance separately from your product Skills with
`CreateSessionRequest.bundledSkillIds`. Omit it for the default bundles; pass
`[]` for none, or explicit IDs such as `"builtin:documents"`. An agent
that starts from `capabilities: "none"` has no default bundles: create freezes
an omitted selection as `[]`, and only an explicit list opts in. Selection
only narrows each bundle's normal inclusion conditions and grants no tool
permissions. Child sessions inherit the choice and may only narrow it.
Scheduled-task `agentConfig` and automation `sessionTemplate` accept the same
field. Keep the same effective choice when retrying keyed session creation.

This does not disable workspace-authored/installed Skills or your inline
`skills`. Those keep their own ownership and sharing rules. The eager
`skill_read` tool remains available even with no bundled guidance. Bundle
selection does not wait for lazy tool discovery or sandbox startup.

`builtin:schedules` provides schedule-creation guidance when
`scheduled_tasks_create` is configured. Like other bundles, it can be excluded
by an explicit selection and does not grant tool permissions.
`builtin:event-triggers` does the same for event triggers when the session also
has `event_sources_list`. Leave `event_sources_list` and `events_get` out of a
session's `firstPartyMcpTools` to keep its agent from setting event triggers.
`builtin:agents` guides creating an agent from a plain description when the
session has `bot_template_save`.

For an embedded support bot, start the agent from `capabilities: "none"`, which
already omits the bundled guides; for any other agent, put
`bundledSkillIds: []` in the raw create request or
`create: { bundledSkillIds: [] }` in the chat facade's resolved options. Select
only the product's own inline Skills and intended tools, and use a workspace
whose shared Skills match that product. For example, a documents-capable bot
can select only `builtin:documents`. Removing bundled guides does not
remove mandatory runtime rules or independently authorized Skill/tool surfaces.

The external backend owns its reusable Skills. Store and version them with the
product's integration code or in the product's own Skill store, then pass the
selected Skill definitions inline in `CreateSessionRequest.skills` for each
product-created session.

```ts
const selectedSkills = await productSkillStore.resolveForSession({
  tenantId: productTenant.id,
  agentType: "support-agent",
});

const session = await client.createSession(workspace.id, {
  initialMessage: userMessage,
  idempotencyKey: productRequest.id,
  skills: selectedSkills.map((skill) => ({
    files: skill.files.map((file) => ({
      path: file.path,
      content: file.content,
    })),
  })),
});
```

Every inline Skill must include a top-level `SKILL.md` with valid YAML
frontmatter containing `name` and `description`. Those values are the source of
the context index metadata; do not maintain a separate short description.
Submit `files` alone. Legacy `name` and `description` fields are optional
consistency assertions and, when supplied, must exactly match the frontmatter.
Additional reference files remain relative to that Skill directory. Skill
content is session configuration, not a secret store.

There is no organization-wide Skill registry or Skill inheritance for this
integration contract. Installing or selecting a Skill in the external product
does not make it ambiently available to all organization workspaces or later
sessions. The external backend remains the source of truth and passes the exact
selected Skills inline per product-created session.

Do not confuse inline session Skills with workspace `agentInstructions`,
session `instructions`, instruction policies, preference descriptors,
or MCP tools. Those have separate authority and lifecycle contracts.

## Product context and tools

Use each prompt surface for its actual lifetime:

| Information | Contract | Lifetime |
| --- | --- | --- |
| Stable Opengeni workspace persona | session `agent.identity`, or Agents | One session, or every chat of that agent |
| Tenant-wide standing guidance | workspace instructions (earlier form: `agentInstructions`, only while no instructions are active) | Every session in that workspace |
| One agent/session role refinement | session `instructions` | One session |
| Selected inline capabilities or procedures | session `skills` | Fixed onto one session |
| Current product route/selection snapshot | `modelContext` | One accepted user message |
| Visible user request | `initialMessage` or later message text | Durable conversation |

`modelContext` and Skill content are not secrets. Full audit or session readers
may return them. If the agent needs current product state or must mutate product
records, expose a tenant-scoped tool surface instead of copying the product's
database into Opengeni or embedding long-lived credentials in a prompt.

### Your own tools as the signed-in user (Node)

A Node backend that already mounts the session proxy gets per-user product
tools from one option. Build the MCP endpoint with any MCP library (the
official `@modelcontextprotocol/sdk` or `mcp-handler`), call
`verifyToolRequest` first, and scope every tool to the returned user:

```ts
createSessionProxyHandler(og, {
  resolve, createSession, // unchanged
  toolServer: {
    url: "https://app.example.com/api/mcp", // public HTTPS, reachable by Opengeni
    approvals: { ask: ["rename_post"] }, // writes wait for the user's approval
  },
});

// app/api/mcp: verify, then run tools for that user only.
const { user, tenant } = await verifyToolRequest(request); // throws ToolRequestError (401)
```

On every session the `createSession` hook creates, the proxy attaches the
server as a per-session `mcpServers` entry with an HS256 bearer token for the
user `resolve` authenticated (plus an eager `tools` ref when the hook returns an
explicit list). Name the everyday tools the agent should have from its first
model request with `toolServer.eager` (for example
`eager: ["search_posts", "get_post"]`): the agent can call them without a
`tool_search` round trip, while the rest of the server's tools stay searchable.
Keep that list short and stable, since every listed schema is part of each
request; `eager: true` puts every tool on it. It rotates that token through `mcpCredentialUpdates` on every
send, steer, composer submit, approval decision, and human-input answer, only
for sessions that carry this exact server, and only when the chat's creator acts
(tools act as the creator, also in shared chats). Tokens last 24 hours by default.
The signing key is derived from `OPENGENI_API_KEY` (or an explicit `secret` on
both sides; `deriveToolTokenKey()` gives non-Node verifiers that key); `aud` is
the full tool URL, which `OPENGENI_TOOL_SERVER_URL` can supply to both sides.
List write tools in `approvals.ask`. Members need `mcp_servers:attach`. A non-Node tool server
verifies the same documented JWT (`docs-site/integrate/your-data.mdx`); runnable
reference: [`examples/tool-server`](../examples/tool-server/README.md).

### Existing APIs without MCP

A customer that has suitable APIs does not need to build an MCP server first.
Opengeni can deterministically compile a focused OpenAPI 3.0/3.1 document or a
GraphQL endpoint into the same model-visible tool shape through the API
Integration lifecycle:

1. Host the provider endpoint where the Opengeni control plane can reach it
   under the deployment network policy. The API description can be hosted too,
   or sent inline as `source: { kind: "openapi_document", sourceKey, document,
   baseUrl? }` (JSON/YAML text up to 8 MiB; `sourceKey` is the stable
   installation identity; server URLs must be absolute or `baseUrl` given; the
   preview echoes only `documentSha256`; resend the document on install).
   Inlining removes only the need to host the description: calls still obey
   the network policy, so a product on localhost or a private network needs a
   public tunnel unless the operator enables private targets.
2. Create a workspace Connection when authentication is required.
3. Call `previewApiIntegration` with the source and Connection.
4. Apply the customer's policy to the compiled operations, safety metadata,
   warnings, and approval modes.
5. Call `installApiIntegration` with the exact preview revision and digest,
   stable instance key, Connection, and selected operations. Operations the
   preview marks `approvalMode: "ask"` pause for human approval on every call;
   for unattended or scheduled work, list the ones policy permits in
   `autoApprovedTools` (`capabilities:manage`; members, who hold
   `connections:write`, install without it; curated definitions may keep
   specific operations human-approved; re-checked against organization
   integration policy; an update that omits it keeps an earlier choice only for
   the same account and unchanged operations, otherwise approval is restored).
   Connector Block, session approval policy, and action policies still apply.
6. Persist the returned non-secret instance/server identifiers and select that
   server in sessions.

Preview/install is deterministic backend control-plane work, not an agent
re-reading and approving the same documentation for every workspace. It can be
automated for many workspaces. Definitions, Connections, and installations are
workspace-scoped, so a per-user/per-chat workspace design needs a versioned
reconciler; do not preview or reinstall on every message.

The SDK cannot turn arbitrary in-process customer backend functions into
remote tools. Existing functions must be exposed through an authorized network
API described by OpenAPI/GraphQL, or through MCP. A narrow agent-facing API
description may reference existing endpoints and omit irrelevant or dangerous
operations.

An installed API Integration and a remote MCP server remain distinct
control-plane resources even though both become model-callable tools at
runtime. Their installation identifiers, failure surfaces, and credential
lifecycle should not be described as interchangeable.

API-key Connections may carry validated header, query, or cookie placement;
exact supported auth behavior comes from the live preview and installed SDK.
The credential bundle is `{ headers: { "<Header-Name>": "<value>" } }` or
`{ placements: [{ carrier, name, value, prefix? }] }` (SDK type
`ApiKeyConnectionCredential`); create and update reject any other `api_key`
shape with 422, and `previewApiIntegration` warns when the selected Connection
does not place its credential at the description's declared carrier and name.
Rotate an ordinary API-key Connection with `updateConnection` and its expected
version. OAuth Connections use the supported reconnect flow. Installed API
Integrations continue to refer to the stable Connection ID.

A session-specific remote MCP server may instead be supplied in
`createSession.mcpServers` with a URL, allowed tools, approval policy, and
write-only credential headers or a non-secret `connectionRef`. Credential
headers are encrypted at rest and omitted from session/event responses. A later
accepted message can carry the supported MCP credential update for rotation.

Opengeni credential brokerage is not zero knowledge: the trusted control plane
can decrypt a stored credential to construct the authorized provider request.
The model and sandbox receive the tool schema and bounded result, not the
credential itself. The customer API must still enforce tenant/user scope on
every call and must not trust a model-supplied tenant id.

### Credentials, completion events, and the sandbox image

A standalone product does not need an in-process host port to give the agent
short-lived cloud or Git credentials, to learn when a turn finishes, to know
which turn called its MCP server, or to choose the sandbox image. Configure a
workspace credential provider, workspace webhooks, and an allowlisted
`defaultSandboxImage`, and read `_meta.opengeni` on MCP calls. See
[`docs/workspace-integrations.md`](workspace-integrations.md) for the protocol,
signature scheme, and SDK helpers.

Each turn's terminal event, its webhook and the turns API carry the Opengeni
credits the turn charged as `usage.creditsMicros`, and chat completions return
`usage.cost`; read them with your server credentials to track cost per answer
([what a turn cost](workspace-integrations.md#what-a-turn-cost)). Opengeni leaves
both out of what the session proxy relays to the browser.

### Model and runtime behavior

Use `settings.sessionDefaults` for a workspace's default model and reasoning,
and `model` / `reasoningEffort` on session or message requests for deliberate
overrides. A session or scheduled task created without `model` gets the
server-resolved default: the saved workspace default, then a usable connected
subscription, then the configured credits model while the organization holds
Opengeni credits, then the deployment default. `GET
/v1/workspaces/:workspaceId/model-catalog` reports it as `defaultSelection`. Workspace model access policy is the hard allowlist. Model ids and
availability are live deployment facts; do not hard-code a remembered catalog.

Opengeni credits are held at the organization account. All of that
organization's workspaces using the Opengeni-credits model path draw from the
same account balance; creating one workspace per user or chat does not create
separate wallets. Connected subscriptions and workspace-owned provider
credentials can use their separately reported external billing path. Retain
workspace and product-boundary identifiers in usage reporting when the customer
needs per-user or per-tenant attribution over the shared balance.

Customer-facing runtime behavior belongs in customer-owned configuration:

- workspace `agentInstructions` for stable behavior shared by that workspace;
- session `instructions` for one agent role or conversation;
- Skills for conditional procedures and tool-use guidance;
- `modelContext` for current dashboard/route/filter state; and
- explicit first-party and external tool selections for capability.

Inline Skills are sent once at `createSession` and stored with that session;
they are not retransmitted on each turn. Existing sessions retain the exact
selected content. Version the customer runtime profile and apply updates to new
sessions, with an explicit migration decision if old sessions must change. Do
not attach implementation guidance about integrating Opengeni to the end-user
runtime agent.

### Links, files, artifacts, and Sites in replies

Agents link the objects they produce directly in chat Markdown. None of these
is a URL the host's browser can navigate: `artifact:` and `sandbox:` are
application schemes, and the `/workspaces/...` forms are Opengeni console
routes, which resolve against the product's own origin and 404 there.

| Agent writes | Target | `SessionConversation` default |
| --- | --- | --- |
| `[Report](artifact:<file uuid>)` | Retained workspace file (exports, published files) | Downloads through a short-lived URL |
| `[Code](sandbox:src/app.ts:12)` | File in the session's working directory | Downloads when the user has `files:read` |
| `[Weekly report](/workspaces/<ws>/artifacts/editable/<id>)` | Live editable document, workbook, or presentation (`artifactReference` from the artifact tools) | Opens in the host viewer with `onOpenArtifact`; otherwise unavailable |
| `[Dashboard](/workspaces/<ws>/artifacts/<uuid>)` or an `opengeni-site` fence | Saved Site / published HTML | Fence renders the inline Site preview; links open with `onOpenArtifact` |

With `SessionConversation` (or `OpenGeniChat`) behind the proxy, both
download as they do in Opengeni: the user needs `files:read`, and Opengeni
applies its own session and Connected Machine access checks. A product that
keeps sandbox reads closed refuses `sessions/{id}/fs/*` with `refuse` and
routes `sandbox:` links with `resolveLink`.

#### Inline previews and the artifact viewer

The conversation renders assistant `opengeni-site` and `opengeni-html` fences
as the same inline preview the Opengeni console shows (fixed height, reload,
full screen, version picker, "Open Site"). To open editable artifacts and
Sites, mount `SessionArtifactViewer` from `@opengeni/react/artifacts` in any
sized container (for example the product's main area beside an assistant
panel, or a full-screen sheet on phones) and let the conversation open it:

```tsx
import { SessionArtifactViewer } from "@opengeni/react/artifacts";
import { editableArtifactKernelRuntime as document } from "@opengeni/artifact-kernel-wasm-document";
import { editableArtifactKernelRuntime as spreadsheet } from "@opengeni/artifact-kernel-wasm-spreadsheet";
import { editableArtifactKernelRuntime as presentation } from "@opengeni/artifact-kernel-wasm-presentation";
import workerUrl from "@opengeni/sdk/editable-artifacts/worker?worker&url"; // Vite

const [artifact, setArtifact] = useState<OpenGeniViewerTarget | null>(null);
<SessionConversation sessionId={sessionId} onOpenArtifact={setArtifact} />;
{artifact ? (
  <SessionArtifactViewer
    sessionId={sessionId}
    target={artifact}
    onClose={() => setArtifact(null)}
    editableRuntimes={{ document, spreadsheet, presentation, workerUrl }}
  />
) : null}
```

The viewer owns its header (kind, title, optional Back, Close) and fills its
container; the host owns placement and closes it when the session changes.
Documents, spreadsheets, and presentations open in the first-party editor;
users with the `artifacts:publish` grant can edit, everyone else reads. Sites
render in the sandboxed frame without workspace tool access.

Every built-in string in the viewer and inline previews (header, kind
subtitles, loading and error states, Site toolbar, counts) is English by
default and overridable: pass `labels` (a partial `ArtifactLabels`) to
`SessionArtifactViewer` or `ChatInteractiveBlock`, or wrap a subtree in
`ArtifactLabelsProvider`. Unspecified keys keep the defaults, and count and
version labels are functions so the host applies its own plural rules.

Both read through the proxy like every other Opengeni route, as the resolved
user and under Opengeni's own checks (`artifacts:read` to read,
`artifacts:publish` to edit or change a Site). The viewer and conversation
name their session in `x-opengeni-session-id`, so `authorizeSession` also runs
for those requests. Site HTML keeps Opengeni's headers: it is a sandboxed
download, never a page on the product origin. The editor's live socket is
ticket-authenticated and connects to the Opengeni API directly
(`editableLiveUrl` overrides the derived URL); the client config advertises it
with the user's browser cache partition, and permission changes produce a new
authorization epoch. When an older API lacks the effective-grant endpoint, the
proxy reports `artifacts: false` and the conversation shows Sites as
unavailable. A host with its own proxy adds the same capability to its
`/v1/config/client` response with `artifactViewerCapability({ client:
og.asUser(user, { source }), workspaceId, source })` from `@opengeni/sdk`.

Pages that belong to the workspace rather than to one chat (for example a
dashboard several sessions keep current) work the same way: `SiteList` and
`SiteDetail` from `@opengeni/react/sites` read and, with `artifacts:publish`,
change Sites through the proxy.

For any other routing, `resolveLink` returns `{ href }` for a host page or
`{ open }` for an action, and `null` to keep the default; `viewerLinkResolver`
builds the same "open in host viewer" action for a custom `MessageTimeline`.
`MessageTimeline` has no defaults (compose `sessionLinkResolver({ client,
workspaceId, sessionId })` for downloads and pass `renderInteractiveBlock`),
and its resolver also applies to `Markdown` rendered by a custom
`renderMessageText`. `OpenGeniLinkProvider` sets a resolver for a whole
subtree. An unresolved target renders as text marked unavailable, never as a
broken link, and the Site tool row hides its Open action.

In React, `resolveLink` also receives `file` targets for sent attachments.
An image keeps its thumbnail and opens in the lightbox by default, even if
your resolver handles files. To open it beside the conversation instead,
return `{ open: () => showFile(target.fileId), openImageAttachments: true }`
for a `file` target. This also works with `href`. Resolve during render and
open only in the callback. Images still in the composer are unaffected.

#### Interactive answers

When an agent offers concrete options to choose from, the bundled `visualize`
Skill has it write an `opengeni-ui` fence: one JSON object with the options,
the fields to compare and whether the person may pick. The conversation draws
it natively (no frame, no script) as cards, a sortable table and an optional
bar chart, and picking sends one ordinary user message such as
`Compare these in detail: A and B`.

`SessionConversation` and the React Native `NativeSessionScreen` wire this up
themselves: the pick goes through the composer's Send, and the answer is read
only when the session has ended or is an imported archive. What a person
picked or sent is remembered per browser in `localStorage`; on React Native,
pass `answerStore` (any `{ get, set }` such as AsyncStorage) to keep it across
launches. A custom `MessageTimeline` wraps itself in
`InteractiveAnswerProvider` with `send`, `scope` (the session id), `store` and
`readOnly`; without `send`, options can still be filtered and compared but not
picked. The renderer-neutral parser and selection logic are in
`@opengeni/react/interactive-answer-model`. Older clients and other channels
show the fence as a JSON code block.

Your product's own links are separate from Opengeni objects. When your
instructions or tools teach the agent to link your records and pages, for
example `[order 42](myapp:order/42)` or an in-app path, pass `renderLink` to
`Markdown` or `OpenGeniLinkProvider` to draw and open them yourself, such as a
chip that navigates in place. It receives the exact authored `href`, the
rendered link text, and `standalone: true` when the link is the only content of
its paragraph or list item, which lets you draw a card. That paragraph then
renders as a block. Return `undefined` to keep the default: web links open in
a new tab and unknown schemes show as unavailable. The `href` is not sanitized,
so check it before navigating. Opengeni object links (`artifact:`, `sandbox:`,
`session:`, `meeting:`) reach `renderLink` too, after `resolveLink`, with
`target` (what the link names, such as `{ kind: "meeting", recordingId }`) and
`resolution` (how the resolvers would open it, or `null`). Draw them your own
way, such as a chip for a meeting, or return `undefined` for any link with a
`target` to keep Opengeni's drawing.

A non-React frontend applies the same rule with `parseOpenGeniLink(href)` from
`@opengeni/sdk`, which classifies an agent href into `file`, `sandbox-file`,
`editable-artifact`, or `site` (or `null` for an ordinary link). Download a file
with `createFileDownloadUrl(workspaceId, fileId, { sessionId })` and a sandbox
file with `fsRead(workspaceId, sessionId, { path, encoding: "base64" })`.

Editable artifacts are live collaborative objects, not files. The artifact
export tool advertises the formats the deployment serves in its description;
the stock deployment serves spreadsheet XLSX, document DOCX and presentation
PPTX. Each editable artifact result and artifact catalog item reports the same
list for its type in `exportFormats` (empty when it can't be downloaded; absent
from older servers), so a host offers only downloads that work. Custom exporters supply
their own supported formats; the exact profile and options are preflighted
before any snapshot or version pin. Unsupported requests are refused with
`unsupported_format` and configured-format guidance. Agents are told
to share the live artifact link instead of promising an unlisted format such as
PDF.

### Your own components in the answer

A tool on your MCP server can ask the chat to draw one of your own components
in the agent's answer, such as a weather card or an order list someone can
filter and pick from. The tool result carries a display block in its `_meta`
under the key `opengeni/display`:

```json
{
  "content": [{ "type": "text", "text": "Showed the forecast for Oslo as a card." }],
  "_meta": {
    "opengeni/display": {
      "component": "weather-card",
      "props": { "city": "Oslo", "celsius": 4 },
      "fallback": { "label": "Forecast for Oslo", "url": "https://example.com/oslo" }
    }
  }
}
```

The block is never model input: not in the turn that produced it, not on
replay, after compaction or in child sessions. The model learns that something
was shown only from the tool's own text, so write that text yourself (as above)
and say what the person sees. The answer's text is still the model's, so tell it
in your instructions not to repeat what the card shows.

Register your components by key, the same keys on web and React Native, with
`displayComponents` on `SessionConversation` or `NativeSessionScreen` (or wrap
a custom `MessageTimeline` in `ToolDisplayProvider` with `components`, `send`
and `readOnly`). Each component receives `props`, `component`, `callId`,
`readOnly` and, unless the chat is read-only, `send(text, { modelContext })`,
which starts a turn like the composer's Send without touching the person's
draft or your `sendExtras`; `modelContext` is hidden context for that one
message, frozen when it is sent. The composer's own `send`, `sendToQueue` and
`steer` take the same options.

- The component is drawn when the tool finishes, right after the turn's work
  row and before the final answer text, in call order. It stays outside the
  calm view's fold, is kept after the turn, and is drawn again on reload and
  for every reader of a shared chat.
- Props are untrusted plain JSON written by a tool: validate them, and never
  render them as HTML or code. They are capped at 32 KiB (UTF-8 bytes of their
  JSON) when the turn records them, so every reader gets the whole props from
  the ordinary event stream; a bigger or malformed block is refused, and a
  short note (with the fallback link, if any) is drawn in its place. The
  tool's output is unaffected.
- No component registered for the key: the fallback is drawn as an ordinary
  link (`http:` or `https:` only); without a fallback, only the tool's usual
  row in the turn's work. A component that throws shows a short note instead.
- A host that registers nothing sees no change. Calls made from Codemode
  programs draw no component.

## Live browser and computer viewers

`BrowserViewer` and `ComputerViewer` from `@opengeni/react/interaction` use
your product's session proxy to request an attachment and send user actions.
The viewer opens the returned live frame endpoint directly.

1. Set `interactionViewerOrigin: "https://app.example.com"` in
   `createSessionProxyHandler` (or its framework adapter). Use the exact origin
   where the viewer runs, with no trailing slash. Mount the proxy on the same origin.
2. On the Opengeni API deployment, include that origin in
   `OPENGENI_INTERACTION_VIEWER_ORIGINS` (comma-separated exact origins; in Helm,
   set it in `api.extraEnv`). Do **not** add it to `OPENGENI_CORS_ALLOW_ORIGIN_REGEX`.
3. The external user and organization key must have `stream:view` for live
   frames and `sessions:control` for input, in addition to ordinary session
   access. Connected Machine desktop input still requires screen-control consent.
   The browser must be able to reach the returned frame endpoint; if your product
   uses a Content Security Policy, allow that endpoint in `connect-src`.

The proxy checks the browser's `Origin` on each attachment POST and asserts the
configured value on the authenticated server-to-server request. It doesn't
accept a browser-provided assertion. The origin is not a credential; Opengeni
still checks the source session and issues the same expiring view grants.

For a compact browser viewer, pass `showAdvancedControls={false}`. You can
also render `InteractionInterventionBanner` independently from the same
subpath.

`BrowserViewer` scales the existing frame by default, including in the console.
An embed can pass `fitViewport` to reflow a managed Chromium page to the space
below its toolbar without cropping. This can change the page layout, screenshot
size and pointer coordinates the agent sees. An explicit viewport change takes
precedence on its tab until reset; only a viewer-fitted size can carry to new
tabs. Attached Chrome, other engines and controllers that do not support the
fit request keep scaling their existing frame.

### Secret question display labels

Use React message overrides such as `humanInputModel.username`,
`humanInputModel.password`, `humanInputModel.oneTimeCode` and
`humanInputModel.apiKey` for the form, and `humanInputModel.privateVaultName`,
`humanInputModel.sharedVaultName` and `humanInputModel.taskVaultName` for the
built-in vault names in the answer timeline. Custom field and vault names are
shown as written. None of these overrides renames a stored field or vault, or
changes a secret reference.

## Browser and React integration

For organization-wide server-enforced Connect acquisition choices, use the
[organization integration policy](organization-integration-policy.md). Its
catalog exposes named stable keys, and its revisioned update API is administered
with the backend's organization key rather than a browser-only filter.

Use `SessionConversation` behind `createSessionProxyHandler` (see
[Default integration](#default-integration-the-full-conversation)). On
sign-out or user/tenant changes, clear private UI state and abort old requests
before restoring another conversation. Backend authorization remains mandatory
regardless of UI state.

Deviate only for a stated reason. A materially different interaction model can
use `@opengeni/react/session` headless hooks and projections, or compose
`MessageTimeline` and `ChatComposer`; their client contracts are structural,
and the packaged proxy serves the conversation subset of them. A non-React frontend
(Svelte/SvelteKit, Vue, mobile) builds framework-native components against
authenticated product backend routes that use the TypeScript SDK or the public
HTTP contract. Products that expose agent compute add the workbench. Styling is
not a reason to deviate: brand the scoped compiled CSS with `--og-*` tokens.
In a custom route, `proxySessionEventStream` re-streams SSE with the SDK's
reconnect, replay-by-sequence, gap backfill, and deduplication. Unknown
additive event types must not crash the product UI.

The runnable [Northstar support example](../examples/northstar-support) is the
default path end to end: explicit external-member onboarding, server-side
session creation with an explicit tool selection and stable idempotency key,
`createSessionProxyHandler`, `<OpenGeniProvider>` + `<SessionConversation>`,
and an authenticated product MCP server. It uses one preselected workspace and
a fixed demo operator, and separates anonymous browsers with a signed visitor
cookie checked in `authorizeSession`, a per-visitor copy of its product data,
and a server-set signed visitor header on each session's MCP server; use the
organization-key `ensureWorkspace` flow above and your own authentication for
production tenants.

The product controls whether it renders final answers only, assistant progress,
selected tool calls, or a full operational timeline. Presentation filtering
does not remove the corresponding durable events from authorized Opengeni
history. A minimal UI must still surface actionable approvals, human-input
requests, failures, cancellation, reconnect state, and credit/policy denials.

## Failures and next steps

| Failure | Meaning | Next step |
| --- | --- | --- |
| Organization-key copy failed | Clipboard access is unavailable; the create dialog still contains the only full token view | Select the full token manually, store it in the server-side secret manager, then close the dialog |
| `401` | The key is missing, malformed, expired, or revoked | Load the intended server-side secret, verify against `/v1/access/me`, or complete key rotation |
| `403` | The credential does not hold the requested organization/workspace authority, or the target is Personal | Resolve the persisted organization-workspace mapping; never retry against a Personal/default workspace |
| `409` from `ensureWorkspace` | The external source/id pair is already owned by another organization or resolves to a non-product workspace | Verify the stable product namespace and tenant ID instead of treating the response as replay success |
| API-key creation limit denial | The managed plan's active-key cap was reached | Rotate by revoking an unused key or change the plan; do not delete tenant mappings |
| SDK response validation/version mismatch | The installed SDK and server are not compatible or the client hard-coded a stale shape | Read `/v1/config/client`, inspect installed SDK types, and align supported major versions before retrying |

An ambiguous network result is not itself a provisioning failure. Retry
`ensureWorkspace` with the exact same external source/id pair; a successful
replay returns the original workspace with `created: false` and preserves its
settings.

Connection creation accepts an `operationId`. After an ambiguous response,
`getConnectionCreationResult(workspaceId, operationId)` recovers that initiating
actor's committed, secret-free connection metadata. Use the same `asUser` identity;
an organization administrator does not inherit another actor's creation receipt.
The lookup does not refresh, reconnect, or restore a revoked connection. A `404`
is not proof that an earlier request is no longer in flight. Exact creation
retries still require the original payload; changed credentials with the same
operation ID are rejected instead of overwriting accepted credentials.

Personal connections use the authenticated initiating user's authority, whether
created interactively or provisioned through `asUser`. No conversation-use grant
or shared-output acknowledgment is required. `initialUseContexts` is rejected as
obsolete. Account choices narrow the owner's accounts without granting access;
sharing a conversation does not share its participants' credentials. Creation
replay never restores a revoked connection.

## Delivery checklist

Before calling a product integration complete, verify:

1. The organization API key exists only in the product backend's secret store.
2. Every product user request resolves an authorized product tenant before an
   Opengeni workspace or session id is used.
3. The chosen product sharing boundary maps to the expected distinct or shared
   `kind: "shared"` workspaces; Personal workspaces are rejected rather than
   used as a fallback.
4. Workspace provisioning retries call `ensureWorkspace` with the same stable
   external mapping identity.
5. Session creation retries reuse one stable `idempotencyKey`.
6. The effective first-party and external tool policy is explicit and contains
   only capabilities the customer-facing agent needs.
7. Cross-user, cross-tenant, and manipulated workspace/session-id tests fail
   closed at both the product and provider-data boundaries.
8. The external backend loads and passes the selected inline Skills for every
   product-created session; no organization-wide registry or inheritance is
   assumed.
9. SSE reconnect resumes by sequence, backfills gaps, and does not duplicate
   product-side effects.
10. File upload succeeds from every intended browser origin, including signed
   storage PUT CORS and upload completion.
11. Product API/MCP tools independently enforce the same tenant/user boundary
   as the product API and support credential rotation.
12. The integration checks `/v1/config/client`, uses installed SDK types, and
    pins a compatible SDK/server major version instead of hard-coding volatile
    model, tool, or compute catalogs.

For typed method details continue with the [SDK README](../packages/sdk/README.md).
For credential distinctions see [Credential taxonomy](credentials.md). For the
underlying organization authority model see
[Organization tenancy](organization-tenancy.md). The optional workbench is
documented separately in [Embedding the workbench](embedding-workbench.md);
advanced in-process router/core embedding is a different architecture covered
by [Embedding](embedding.md).
