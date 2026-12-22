# Advanced In-Process Embedding

> Most customer products do **not** need this integration shape. When Opengeni
> remains a standalone service and the product presents an Opengeni-backed agent
> in its own UI, mount `OpenGeniChat` or `SessionConversation` from
> `@opengeni/react` behind the packaged `createSessionProxyHandler` from
> `@opengeni/sdk` (adapters: `@opengeni/sdk/next`, `/express`, `/hono`). See
> [product integration](product-integration.md) and the `opengeni-client` skill. This guide is for the rarer case where the
> host mounts Opengeni's router or calls its core domain packages in-process.

This guide is for a host application that embeds Opengeni instead of running it only as the stock API + worker service. Embedding means binding host-owned concerns (identity, tenancy, billing admission, credentials, persistence, worker process, and event bus) into the same Opengeni domain/runtime code the standalone stack uses.

The contract is simple: **all ports unset means standalone**. The defaults in `apps/api/src/index.ts`, `apps/worker/src/activities.ts`, and `packages/db/src/database.ts` preserve the normal local/self-hosted deployment behavior. An embedded host opts in by binding only the seams it owns.

## Consumption Shapes

For a non-React frontend talking to the standalone service, see the runnable
[Vue conversation recipe](../examples/vue-conversation/README.md): published
`@opengeni/sdk`, the existing Bun Fetch proxy, and host-rendered Vue components.
It is not an in-process runtime embed and adds no new core port or API contract.

### Participant-owned MCP connections

Use ordinary native connections, optionally scoped to the canonical user.
The integrating backend uses `asUser()` to provision that user's connection
through the ordinary connection API. Each accepted Send selects its own native
connection authority; configuration and conversation visibility alone do not
grant another participant's connection access.
An empty `startMode: "realtime"` create has no turn and takes no selection;
the first text `sendMessage` captures its own explicit selection normally.
Native OAuth refresh rotates credentials without changing the captured user.
Schedules and children use native captured execution context, not a callback
registry or the scheduler's technical identity. See the
[architecture map](architecture.md) and [cutover notes](remote-mcp-credentials.md).

### Skill reading in direct runtime hosts

For direct `buildOpenGeniAgent` use, pass `skillActivations` to provide immutable
Skill files. The runtime derives a bounded descriptor catalog and an eager
in-memory `skill_read` from those same files, independently of compute backend.
The reader supports default `SKILL.md`, explicit multiple `paths`, and
`listFiles: true` inventory. It does not start a sandbox or install a Skill.

Alternatively, a host that owns its catalog and reader supplies `skillCatalog`
and its authorized `skill_read` through the tool gateway, as the stock worker
does. An explicit catalog, including `[]`, prevents implicit runtime bundles or
a duplicate reader. Do not combine that host-owned mode with `skillActivations`.
The descriptor layer is rendered when the agent is constructed, not appended as
a history message or rewritten by lazy tool discovery. See
[turn-attempt catalog timing](run-lifecycle.md).

The stock worker also supplies lazy management and filesystem checkout tools;
direct runtime construction alone does not provision those workspace services.
Repository Skill discovery remains a separate index of files already on disk.

### Product UI

**Host-rendered product UI.** A host that keeps its own visual shell can consume
`@opengeni/react/session`. The subpath exposes the session event, composer,
queue and control hooks plus pure timeline projection, without importing the
styled workbench graph. Pass a proxy implementing the subpath's narrow
`SessionClientLike` plus host-safe workspace/session aliases through each
hook's `{ client, workspaceId }` override when workspace-global provider
behavior is not appropriate. The proxy does not need billing, sandbox environments, files,
terminal, workbench, or workspace-administration methods; workspace-level
Resume is optional.

**Opengeni-rendered product UI.** A host that mounts the styled React surfaces
should use `SessionConversation` from `@opengeni/react` (or `/session-ui`) for
a complete existing-session chat: `<SessionConversation sessionId={id} />`
under `OpenGeniProvider`. A standalone product backs both with
`createSessionProxyHandler`. It wires queue actions, composer drafts, model policy,
Stop, tool approvals, attachments, human-input forms, live voice, optimistic delivery, and paged timeline history. It follows the host page's light/dark theme and background by default and hides the model picker unless the host opts in (see the `@opengeni/react` README).
`ChatComposer` alone is only the input surface. Hosts with deliberately custom
flows can still compose the individual hooks and components.

### Public text choices

If the product offers its own choices rather than a model picker, mount a
dedicated `createSessionProxyHandler` with `textChoices` instead of `modelSelection`.
Supply either `createSession` or `textChoices.existingSessionsOnly: true` if
the product already creates chats on its own server. The latter refuses all
creation through this mount. This is a **text conversation** endpoint, not a
filter on a general-purpose API. It serves `/v1/text-choices/…` only. Point
both the SDK and `createTextChoiceFetch` from `@opengeni/sdk/browser` at the
same base URL (the mount, without `/v1`), passing the adapter as the SDK's
`fetch`. Supply the resolved workspace ID or read it from client config.
Do not expose a second unrestricted relay to the same client. A client on an
older handler gets a refusal, not a retry against the unrestricted route.

The three required `textChoices` hooks can be async. They run on the server, in the
resolved actor's `SessionProxyContext`:

- `catalog(context)` returns `{ choices: [{ id, label, available }], defaultChoiceId }`.
  Use distinct stable public IDs and display labels, not deployment names.
  Keep a retired choice with `available: false` for history. Use an empty
  array and null default to offer no choice. The default shown must match
  what `createSession` uses when no choice was made.
- `resolve(input, context)` authorizes `create`, `send`, `steer`, `save`,
  `submit` and `retry`. `choiceId` is null for omission: return `"inherit"`
  to leave the request unset, including a draft following its session.
  For an available explicit choice return the complete `{model, reasoningEffort,
  latencyMode}`. Return null to refuse. This replaces only the selection;
  message text, server context, credential refresh and API revision checks
  still follow the ordinary relay path.
- `identify(input, context)` maps a session, exact turn, or draft revision
  back to its **original** choice ID, or null when unknown. Only catalog IDs
  are returned. Two choices may resolve to identical settings. Don't infer
  a choice from the most recent turn or guess at ambiguous historical data.

The host owns durable identity. At resolution, bind the scoped actor,
workspace, action, session, operation ID and public request (including omission)
to the frozen selection before forwarding. Reject changed input under the same
key. For a matching retry return `{ replay: true, policy }` with that exact
policy, even after retiring the choice. A save uses `expectedRevision`, not
an operation key; keep its choice with the committed revision. A submit must
use the policy for `expectedDraftRevision`, not the newest draft. Use the
native response in `afterForward` to associate accepted IDs and revisions.
The SDK doesn't store receipts or guarantee idempotency for unkeyed requests.

The public response contains choices, conversation fields, files and action
reviews, not inference policy, telemetry or raw failures. The adapter uses the
public ID as the local model key with one inert effort (`low`) and an ordinary
speed (`standard`); configure custom picker levels with these display values.
It does not change event data. Unshown events keep their sequence with empty
payloads. Even forensic replay is a projection, not an exact audit export.
This protects **service metadata**, not words in titles, user/agent messages,
files, tool display values, or labels supplied by your product. Message and
tool IDs remain opaque correlation keys; approval IDs must round-trip. Use
product-facing tool names and reviews. A client cannot recover raw tool
arguments or output here. Configure a review loader for approvals; access
upgrades, secret and Skill questions, and MCP elicitation are outside this
contract. Don't enable tools that require those flows on a text-only client.

To offer speeds, list each variant as its own stable public choice in `catalog`.
The client groups those IDs under levels. Both the web and native level controls
read their availability from this catalog. For example, with `thorough` and
`rush` in the catalog:

```ts
import { createTextChoiceFetch } from "@opengeni/sdk/browser";

const fetchChat = createTextChoiceFetch({
  baseUrl,
  fetch: authenticatedFetch,
  speedChoices: [{ levelId: "thorough", choiceId: "rush", speed: "ultrafast" }],
});
```

Selecting that speed sends only `choiceId: "rush"`. A normal selection sends
`"thorough"`; no selection (including an empty local ID at standard speed)
inherits. Use `levelId: null` for a separate choice with a nonstandard speed
and no explicit level. The default must be a level, not a variant. Always ship
the historical mapping, including after retirement: a retry can happen before
the first catalog fetch. The host still authorizes each choice and supplies
the exact original settings. A display speed is not an inference setting.

Optional `textChoices` settings:

- `features` enables companion routes individually. Import `textChoiceFeatures`
  from `@opengeni/sdk/text-choice-features` **on the server** and pass, for
  example, `features: textChoiceFeatures("artifacts", "fileReads", "machines",
  "sharing", "browserViewer", "connections", "apps")`. Omit any arguments
  you don't need. These are retained files and screenshots, scoped file reads,
  the machine picker and its grants, visibility changes (only with
  `existingSessionsOnly`), browser sessions and interventions, the Connect
  account panel, and app snapshots and frames. These routes still run as the
  resolved user; keep the same `authorizeSession`, `refuse`, mutation, origin,
  admission and `afterForward` hooks. Set `interactionViewerOrigin` for a
  viewer. A browser intervention is authorized against its actual originating
  session, not a client-supplied ID. The Connect panel does not add credential
  or capability setup cards to the conversation.
- `apps` uses `getWorkspaceArtifact` and version-pinned `html` or `content`
  reads for display only, never editing or source export. Give `createSiteToolBridge`
  the same client and authenticated fetch adapter, forwarding its frame headers.
  The API enforces the frame's own chat scope and pinned app. The page can use
  its records, sync status, files, named SQL queries, server code and notifications.
  App HTML, records, server responses, files, clipboard contents and browser
  pages are user content, not filtered service metadata.
- With `apps`, optionally supply `appTools.identities(context)` returning an
  array of exact `{serverId, toolName}` pairs whose definitions and schemas are
  public. `appTools.project(identity, result, context)` must explicitly select
  public `{text?, structuredContent?}` for **each** result, including failures.
  Never return the raw result. Returning null withholds the response; it does
  not undo the call. If the result cannot be confirmed, the relay reports
  `outcomeUnknown: true` and `retryable: false`. Reconcile the operation before
  attempting another write. No tool gateway routes open without these hooks. Targeted
  calls resolve as the viewer and bind to that definition before running.
  Readiness accepts exact identities. The relay does not mint or relay approval
  tokens, expose declarations, or give pages administrative routes.

- `admissionCodes` lists public refusal codes from `beforeForwardMessage`.
  Only the code survives, never a private explanation. An upstream failure
  cannot claim one of these additional product codes.
- `approvalServerIds` lists public server IDs. The existing approval controls
  read their policy on the session, PATCH `mcp-servers/:id/approval-policy`,
  and refresh on a policy event. Selective tool names are public too. This
  does not enable tool-policy changes or return connection details.
- `toolPresentation.connections(context)` returns the product's trusted
  `{serverId, connectionId}` pairs (canonical server, native connection) for
  this viewer and session. Never accept a browser-supplied pair. The product
  server checks events in batches with the matching API **as that user**.
  It needs session event read access. Use this only after updating the API.
  The read compares the original turn's frozen account and verified attempt
  catalog; an approval or resumed result must match the action ledger too.
  An ambiguous, unbound or historical event without proof gets no effects.
  A binding identifies the selected route, not proof a write succeeded.
- `toolPresentation.project(input, context)` receives `kind` (`created`,
  `approval`, `output`), the verified `connection` and `toolName`, `sessionId`,
  `turnId`, `eventId`, `callId`, `failed`, `output`, and `await input.readArguments()`
  for the call (including an output-only page). Treat tool data as untrusted.
  Arguments or output may be absent or partial on bounded reads. Return null
  or a public `presentation` with optional `title`, `action` and `target`
  strings. Resolve any labels and targets under the current viewer's rights.
  The result goes on the projected call/result payload or the individual
  approval. The hook must be read-only: live delivery and replay both run it.
- For `approval`, return `review` as a public `ToolActionReview` with `id`
  equal to `input.callId`. The web and native `loadReview` hooks can read it
  from the individual `PendingApproval.raw.presentation.review`. Use the
  normal review loader where you don't supply a card. The relay keeps your
  wording, consequences, labeled previews and subjects, never account labels,
  private policy or links into the original argument details. It reads the
  current user's saved review once per distinct card per event page, scoped
  to the originating turn (`expectedTurnId`). The server owns status and
  decision rights: your actions may only narrow the available buttons.
  A mismatched or missing review or an access upgrade gets no host card.
  Use the normal pending fold, not historical requests as a list of decisions.
- Results can also supply `refresh: {all, records, jobs}` (boolean, string
  list, target list), `highlights` (target list), and `open` (one target).
  A target is `{kind, id, domain?, parentKind?, parentId?, related?}` with
  public string values and an optional list of `{kind, id}` references for
  additional context, such as a collection and a focused item. For a known
  write with incomplete change details, refresh broadly. Preserve invalidation
  after a partial write even if it failed. Only return highlights or navigation
  for a confirmed success. The relay drops both on error, and drops `open`
  unless `toolPresentation.initiatedHere({sessionId, turnId, eventId, callId},
  context)` confirms the initiating device using host records.
- When only a particular screen should open a link, return `show: {link,
  forMessage, onCall?}` **instead of** `open`. Supply a public link your app
  validates and the originating message's `clientEventId` from a trusted
  result. This is inert data on both event pages and streams, not a command.
  In the client, mark initial history as seen and deduplicate later results by
  event ID, including on reconnect. Only act if this tab remembers sending
  `forMessage` in memory, or, for `onCall: true`, if this screen is on the
  call for this chat. Resolve links through the app's own allowed routes;
  never send an arbitrary tool string to a URL opener. A failed call gets
  no link, and `show` never falls back to device-wide `open`.

Use this mount for client config and catalog, session creation/list/detail,
attention, pins, archive, existing-chat drafts, queue, turns, control, retry,
approvals and review details, ordinary questions, goal and lineage reads,
message events, SSE, replay and file transfers. Workspace bootstrap and live
invalidation hints support the existing-session provider. The full sessions
index's new-chat draft storage, admin, editable-artifact sockets and voice are outside this
mount. Use `compact=1` for coalesced event pages; `resultMode=compact`
(also `result=compact`) is a separate, unsupported audit read.
A direct media connection is
not hidden by projecting HTTP responses. Existing relays without `textChoices`
are unchanged.

**Automations in the host.** `AutomationsPanel` from
`@opengeni/react/automations` lists, creates and edits automations inside the
host's own dialog or page, so people can have the agent pick a chat up again
on a schedule or when something happens without leaving the product. Scoped to
a chat, new automations continue that chat with its settings; without a chat,
each run starts a new chat with the workspace's defaults and the owner's
access. Event triggers show when the deployment runs them.

```tsx
import { AutomationsPanel } from "@opengeni/react/automations";

<AutomationsPanel
  client={client}
  workspaceId={workspaceId}
  sessionId={chatId}
  // The host's own MCP server, offered before the person has a source for it.
  eventServers={[{ serverId: "acme-mcp", name: "Acme" }]}
  // Subscription arguments new triggers start with, such as the open project.
  argumentDefaults={{ projectId }}
  onOpenSession={(id) => openChat(id)}
/>;
```

Its words come from the `automations.*` keys of the message catalog, so
`OpenGeniMessagesProvider` translates it. `AutomationForm`,
`AutomationWhenField` and the pure helpers behind them (`automationCreateRequest`,
`automationWhenSentence` and the rest) are exported for hosts that build their
own layout.

**Skills in the host.** `SkillsPanel` from `@opengeni/react/skills` is a
workspace's Skills page: list, view, a folder editor with save and remove,
version history and restore when the client can read them, and upload of a
SKILL.md, a folder or a .zip. The host passes its client (or a relay that
forwards the Skill routes as the person), the scopes it offers and who may
change them; the server still authorizes every save and removal, so
`canManage` only decides what the page offers. The page's list and skill view
use `@opengeni/react/connect.css`, so the host imports it once.

```tsx
import { SkillsPanel } from "@opengeni/react/skills";
import "@opengeni/react/connect.css";

<SkillsPanel
  client={client}
  workspaceId={workspaceId}
  scopes={["workspace"]}
  canManage={() => canManageWorkspace}
/>;
```

`NewConversation` exposes the same new-chat flow that `OpenGeniChat` uses.
For a persistent shell, `useNewConversation`/`NewConversationView` and
`useSessionConversation`/`SessionConversationView` separate ownership from
layout without introducing another send implementation. A host creation
adapter returns the session ID; stock keeps the immutable retry request,
preserves newer unsent content, and supplies an `initialDraft` handoff for the
native composer. Voice-first creation uses `startMode: "realtime"` with no
synthetic prompt. See the [conversation UI guide](../docs-site/integrate/conversation-ui.mdx)
for optional hooks and their scope/lifetime boundaries. Simple embeds still
use one `OpenGeniChat` component.

**The full session app.** A page that already holds the person's own
credential (a delegated token, a native-app token, an API key) can render the
Opengeni web app's session UI itself: the chat list with search, projects,
pins and archive, the session page with its header, timeline, approvals,
questions and dock, the new-chat page, and the composer with its pickers.
`SessionApp` from `@opengeni/react/session-app` is that UI, the same
components the web app renders, backed by the same app state, with in-memory
navigation. Pages it does not show (settings, billing, schedules) open the web
app (`consoleUrl`) through `openUrl`.

```tsx
import { SessionApp } from "@opengeni/react/session-app";
import "@opengeni/react/compiled.css";

<SessionApp
  apiBaseUrl="https://api.example.com"
  headers={() => ({ Authorization: `Bearer ${token}` })}
  consoleUrl="https://app.example.com"
  workspaceId={workspaceId}
  features={{ dock: true }}
  messageContext={[
    { id: "page", text: "The person is on the billing page of Acme." },
    { id: "invoice", label: "Invoice #1042", text: "They have invoice #1042 open: …" },
  ]}
  onUnauthorized={() => refreshToken()}
/>;
```

`consoleUrl` is the Opengeni web app's origin, which the embed links to for
pages it does not show. `sessionId` and `onSessionChange` let the page own
which chat is open; `onSessionChange` runs only when the person opens another
chat. `onSessionState` follows the open chat: it receives the chat's status
and the events the chat holds each time they change, read from the chat's own
stream, so the page can show that the agent is working or refresh what a turn
changed without a second connection. `openUrl` receives everything that leaves the embed (app pages, provider
sign-in, checkout, files opened in full); a host that cannot open browser tabs,
such as an Office add-in, passes its own. `onUnauthorized` runs on any 401,
from the client or a raw app request. `compiled.css` is the only stylesheet
the embed needs; it uses the Inter font when the page loads it. Server rendering
produces only its loading state; the app starts in the browser.

A preset decides which features show and single keys switch them:

| Feature | `app` (web, desktop) | `companion` (first-party side panes) | `embed` (default; customer page) |
| --- | --- | --- | --- |
| `chatList`: search, filters, projects, pins, archive, subagent rows; on the new-chat page, the project picker and recent chats | on | on | on |
| `dock`: files, terminal, desktop, browser, artifacts, inspector | on | on | off |
| `adminAccess`: workspace-admin access indicator and grant | on | off | off |
| `keyboardShortcuts`: ⌘K menu, shortcut keys and the ⌘/ sheet (`newChatShortcut` is a deprecated alias) | on | off | off |
| `brand`: the Opengeni row at the top of the chat list and the mobile header | on | on | off |
| `starters`: Opengeni's suggested first tasks under the new-chat composer | on | on | off |
| `shareLinks`: Share in the chat header, a read-only link anyone holding it can open | on | on | off |
| `addCredits`: the new-chat page's "Add credits" button for people who manage billing (card billing only); the credits notice still shows when a model's credits run out | on | off | on |
| `workbench`: the calm chat header (Share, panel and "…"; model, machine and Find in "…"; no status), the panel opening one tool at a time from a short list (with the chat's Details), and chats side by side on wide screens | on | on | off |
| `messageRepositories`: a chip above each of the person's messages for every repository that message attached (`showMessageRepositories` on `MessageTimeline` and `SessionConversation`, default off); an override only, `SESSION_UI_PRESETS` doesn't list it | on | on | off |

Everything else (model and effort, capabilities, repositories, runs on,
secrets, usage limit, approvals and questions, goals, attachments, voice, find
in chat, message actions) is always on and follows the server's client
configuration and the person's permissions, as in the web app. A switch only
hides; it never grants. `slots` adds host sections to the shell (a workspace
picker or account row under the chat list, banners above the canvas),
`theme` follows the host application (the embed sets its own `data-og-theme`
and never touches the host page's `<html>`), and `messageContext` adds
per-message model context (never instructions) to every new chat and message:
text, one item or a list of items. An item with a `label` shows as a pill above
the composer (its `detail` in the tooltip), and the person can leave it out of
their messages; a new label brings it back. Pass a new value whenever the
context changes (the Excel add-in passes the current selection). A function is
also accepted; it is read when each message is sent and shows no pill.
An item may also name the `tools` it is for, such as the tool that reaches the
open document it describes, or the tools your own MCP server publishes for the
record the page shows (by the names it publishes). A new chat that starts with that item
loads those tools before its first model request, as a tool search by name
would, so the agent can call them in its first step without searching. The
chat's instructions and tool list stay the same as any other chat's, and its
timeline shows that tool search. On Claude models (Anthropic Messages) nothing
is loaded ahead and the agent searches as usual. This is decided once, when
the chat is created: context that arrives later never loads tools, and names
outside the chat's tool selection are ignored, so it grants nothing. Through
the HTTP API, send the same names as `modelContextTools` next to
`modelContext` when creating a session; the session proxy forwards them only
with the browser's own context.
With the dock off, entries that only open a dock panel hide with it.

`starters` replaces Opengeni's suggestions under the new-chat composer with
the host's own, such as tasks that fit the app the chat sits in (the Excel
add-in suggests explaining a sheet or writing a formula). Each one has an
`id`, a `title`, an optional `description` and `icon`, and the `prompt` it puts
in the composer for the person to edit and send. An empty list shows none, and
the `starters` feature still turns them off. The new-chat page's recent chats
lead with the ones the person opened there most recently.

Links in agent messages to Opengeni objects (files, Sites, editable
artifacts) open in the dock when it is on, and otherwise open the object's
page in the web app through `openUrl`. `resolveLink` lets the host open them
its own way, for example on its own page for that object: return
`{ open }` (an action) or `{ href }` (a link) for the links it handles, and
null for the rest. `renderLink` draws the host's own links (its scheme, its
in-app paths). Both take the same functions as `OpenGeniLinkProvider`.

The dock's heavier pieces are opt-in so a page that does not show them never
downloads them. Call `enableWorkbench()` from `@opengeni/react/workbench` once
(ideally from a lazily loaded module) to turn on highlighted diffs, the
terminal, the desktop viewer and the code editor. `surfaces` supplies the PDF
preview and the editable document, spreadsheet and presentation editor; without
an editor, those artifacts show a link that opens them in the web app.

Everything stays inside the embed: menus, popovers, dialogs and tooltips
render in its own root with its theme, its toasts stay out of the page's own
toaster (two embeds on one page share one stack), ⌘/Ctrl+F is only caught
while focus is inside it, and it never changes the page title or navigates the
page. The exceptions are deliberate: Reload, offered when part of the app fails
to download, reloads the page, as the embed's code is the page's; connecting a
GitHub account opens GitHub's sign-in popup; creating a GitHub App posts its
manifest to GitHub in a new tab; and links in a sandbox terminal open in a new
tab. Two
`SessionApp`s on one page keep separate state, navigation and events.
The Excel add-in (`apps/web/office`) is the reference `companion` host.

`SessionApp` calls the Opengeni API directly, so it needs a credential with the
person's own workspace permissions. `OpenGeniChat` and the session proxy
(`createSessionProxyHandler`) stay the path for products that must not hand the
browser a credential: the proxy forwards the routes of one fixed workspace, for
the conversation components above, `SessionListPanel` below and your own calls.

Embedded defaults keep Opengeni's own product choices out of the host's
product. The Opengeni web app renders its session UI from the same
`@opengeni/react` components as `SessionApp`. Existing explicit settings keep
working.

### The chat list beside your own conversation

`SessionListPanel` from `@opengeni/react/session-list` is the web app's own
chat list for a page that keeps its own navigation, conversation, composer and
new-chat flow: search in titles and messages, projects, pins, unread and
running state, subagent rows, rename, archive and delete. It renders under the
page's `OpenGeniProvider`, makes every call through that provider's client
(so through your proxy), and shares its live stream.

```tsx
import { OpenGeniProvider } from "@opengeni/react";
import { SessionListPanel } from "@opengeni/react/session-list";
import "@opengeni/react/compiled.css";

<OpenGeniProvider client={client} workspaceId={workspaceId}>
  <aside style={{ width: 300, height: "100%" }}>
    <SessionListPanel
      sessionId={openChatId}
      onOpenSession={(sessionId) => showChat(sessionId)}
      onNewSession={({ channelId }) => showNewChat(channelId)}
      sessionHref={(sessionId) => `/assistant/${sessionId}`}
      theme="light"
    />
  </aside>
  <YourConversation sessionId={openChatId} />
</OpenGeniProvider>;
```

- `client` is an `OpenGeniClient` or `OpenGeniBrowserClient` with your proxy as
  its `baseUrl`.
- Your page decides what opening means: `onOpenSession` only asks, and the row
  is highlighted when the id comes back as `sessionId`. A search result opens
  its chat, not the message that matched.
- `sessionId` also marks that chat read while the page is in front. Pass null
  while the chat isn't on screen, for example on a phone that shows the list.
- `onNewSession` names the project (`channelId`) when the person pressed "+" on
  one; pass it on when you create the chat. It also runs, without a project,
  from the button in an empty list and after the open chat is deleted. The list
  has no other new-chat button, so your page keeps its own.
- `sessionHref` gives rows a real address and adds "Copy link".
- When another person signs in on the same page, create a new client, or remount
  `OpenGeniProvider` with their id as its `key`. The conversation and the list
  hold what they have read for as long as `client` and `workspaceId` stay the
  same, and can't see that your proxy now answers for someone else.
- The panel fills its container and scrolls. Menus and dialogs open in a layer
  on `document.body`, so a drawer doesn't clip them.

Links to the app's other pages, Sites, side-by-side chats and keyboard
shortcuts are left out. Use `SessionApp` when you want Opengeni's conversation
and new-chat page too: it always renders its own, its `features` and `slots`
only hide or add parts, and it loads the whole app.

**Routes.** `createSessionProxyHandler` forwards all of these already. A proxy
with its own list must forward query strings unchanged (the client rejects a
page that ignored its filters) and keep the response headers in
`OPENGENI_BROWSER_RESPONSE_HEADERS`. A refused route never breaks the rest of
the list. Refused actions stay in the menus, say that they failed and change
nothing. A `401`, `403` or `404` counts as refused; the list asks again after any
other failure.

| Route | For | Without it |
| --- | --- | --- |
| `GET /v1/workspaces/:workspace/sessions` | the list, its pins, counts and title search | no list; the panel offers to try again |
| `GET /v1/workspaces/:workspace/sessions/:session` | the open chat | it isn't marked read, and its place in a tree of chats isn't followed |
| `GET /v1/config/client` | live updates | the list and the open chat are polled |
| `GET /v1/workspaces/:workspace` | live updates | the list and the open chat are polled |
| `GET /v1/workspaces/:workspace/live-events/stream` | live updates | the list and the open chat are polled |
| `GET /v1/access/me` | who is looking and what they may do | no Archive; view settings are kept per browser, not per person |
| `GET /v1/workspaces/:workspace/channels` | projects | every chat is under Default |
| `GET /v1/workspaces/:workspace/members` | names on colleagues' chats | no names |
| `GET /v1/workspaces/:workspace/sessions/:session/lineage` | the open chat's parents and subagents | only rows the list already loaded |
| `GET /v1/workspaces/:workspace/agents/:agent` | the icon of a chat's agent | the chat's own saved icon or initials |
| `GET /v1/workspaces/:workspace/artifacts/:artifact` | picture avatars | initials |
| `GET /v1/workspaces/:workspace/artifacts/:artifact/content` | picture avatars | initials |
| `GET /v1/workspaces/:workspace/session-message-search` | search | search says it is unavailable and offers to try again |
| `GET /v1/workspaces/:workspace/sessions/:session/events` | search: the messages around a result | the same; allow all three search routes or none |
| `GET /v1/workspaces/:workspace/sessions/:session/events/:event/message-preview` | search: the text of a result | the same |
| `PATCH /v1/workspaces/:workspace/sessions/:session` | Rename, Edit profile | the action fails |
| `DELETE /v1/workspaces/:workspace/sessions/:session` | deleting an archived chat | the action fails |
| `POST /v1/workspaces/:workspace/sessions/:session/control` | stopping a chat that still runs when it is deleted | that chat isn't deleted |
| `PUT /v1/workspaces/:workspace/sessions/:session/pin` | Pin | the action fails |
| `PUT /v1/workspaces/:workspace/sessions/:session/attention` | read and unread | chats stay unread after they are opened |
| `PUT /v1/workspaces/:workspace/sessions/:session/archive` | Archive | the action fails |
| `PUT /v1/workspaces/:workspace/sessions/:session/retention` | keeping an archived chat's workspace | the action fails |
| `PUT /v1/workspaces/:workspace/sessions/:session/channel` | moving a chat to a project | the action fails |
| `POST /v1/workspaces/:workspace/channels` | creating a project | the action fails |
| `PATCH /v1/workspaces/:workspace/channels/:channel` | changing a project | the action fails |
| `DELETE /v1/workspaces/:workspace/channels/:channel` | deleting a project | the action fails |
| `PUT /v1/workspaces/:workspace/channels/order` | reordering projects | the action fails |

### Computer connection offers

The agent offers `api:connected-machine` without deciding whether the person is
in a desktop app or browser. `SessionConversation` recognizes that offer and
renders `ThisComputerCard` with the host's `computerConnection` props. Supply the
same props through `OpenGeniChat.conversationProps` or `SessionConversationView`.
The existing `timelineProps.renderAuthNeeded` override still takes precedence.

```tsx
import "@opengeni/react/this-computer.css";

<SessionConversation
  sessionId={sessionId}
  computerConnection={{
    productName: "Acme",
    // Inside your desktop app: useThisComputer(yourHost, workspaceId).
    computer: desktopComputer,
    // Only needed for outstanding operating-system permissions.
    onSetup: () => setPermissionGuideOpen(true),
    // Outside it: your OS-appropriate installer and account/workspace handoff.
    downloads: [{ label: "Download Acme for Mac", url: yourMacDownloadUrl }],
    openAppUrl: yourConnectUrl,
  }}
/>
```

If a download opens a local app store, set `shareUrl` on that download to the
store's HTTPS listing. The install button still opens `url`. The note for a
colleague and the link shown if copying fails use the first download's
`shareUrl`, falling back to its `url`.

For a product using the desktop kit, build `yourConnectUrl` with
`computerConnectUrl({ scheme: "acme", webUrl, subjectId })` from
`@opengeni/sdk/app-links`; `webUrl` is the product deployment's native workspace
or chat destination. Other desktop architectures can supply `onConnect` to open
their own connection flow instead. A callback finishing does not claim that a
computer is online: provide the actual `computer` status or personal `machines`
inventory for that. Keep these props bound to the current signed-in person and
workspace; callbacks and links come from the host, never the model's event.

Inside the desktop app one click invokes the host connection; on the web, the
person installs the product's app and returns to **Open app and connect**. System
permissions and sign-in/consent are not bypassed. Without host configuration the
default offer explains that computer setup is unavailable. It never substitutes
an Opengeni download, setup token, shell command, or model-supplied setup URL.

On the web, once a computer is connected the card still offers **Connect another
computer** as a secondary action when the host supplied `onConnect`,
`downloads`, `openAppUrl` or `downloadUrl`, so a person whose connected computer
isn't the one they meant can add another. With `onConnect` it calls the host;
otherwise it opens in place and says the steps happen on the computer they want
to connect, with this device's links under "If it's this computer:". The phone
timeline from `@opengeni/react-native` can't connect the phone itself; give
`useNativeInChatConnect` a `shareConversation` callback and its computer offer
adds **Share link to this chat** so the person can open the chat on the computer
they want to connect.

### Capability connection offers

When the agent asks the person to connect a catalog OAuth integration (its
`capability_authorization_request` card), `SessionConversation` and
`OpenGeniChat` render the same connect card as the Opengeni web app, with no
host code: the person picks who can use the connection, signs in through a
popup, the card adds the integration to the chat, and the agent continues on
its own. The popup's sign-in returns to the host page; the card follows the
attempt's state through the API, so the page needs no return handler, and the
person closes the popup.

The card appears only when the person's own grant can finish every step: chat
control (`sessions:control`) plus one of these:

- `connections:personal`: connect their own account (personal ownership only)
  and, if the integration is not on yet, turn it on for personal accounts. This
  works only for a reviewed catalog integration that signs each person in with
  OAuth and that the organization's integration policy allows. It never covers
  custom MCP servers, shared or workspace connections, other people's
  connections, or removing or reconfiguring an integration, and an
  organization can reserve turning integrations on for admins.
- `connections:write` with `connections:read`: any account, shared or
  personal, turning the integration on if it is not on yet.
- `connections:read` alone, when the integration is already on and bound to a
  shared workspace account.

Otherwise the card says the integration can't be connected from here.

Turning an integration on is a workspace change: once someone turns it on for
personal accounts, the other members of that workspace see it as an optional
integration that each of them must connect with their own account before
their chats can use it. Nobody gets access to anyone else's account.

Who gets `connections:personal` by default depends on whether each product
user is their own Opengeni user, set with `identities` on the facade or on
`createWorkspaceIdResolver`, because a personal connection belongs to the
Opengeni user:

| Setup | Default |
| --- | --- |
| One workspace per user (`resolve` returns `{ user }`, or `chats: "isolated"`) | On |
| `identities: "per_user"` (each `user` is one real person) | On, also in tenant workspaces: the SDK adds each signed-in tenant user with the defaults plus `connections:personal` |
| Tenant workspaces with `identities` unset | Off (users are left to the API's first-use grant) |
| `identities: "shared"` (one `user` stands for many people, for example a team) | Off everywhere, so one person's Gmail is never usable by everyone behind that identity |

`memberPermissions` overrides these defaults either way. The SDK never changes
an existing member's permissions; use `updateExternalWorkspaceMember` for
people added earlier. If the organization key's custom policy covers neither
`connections:personal` nor `connections:write`, defaulted onboarding falls back
to the conversation defaults instead of failing. A proxy with a
`createSession` hook owns each chat's tools, so it reports
`chatConnections: false` in client config and the stock conversation leaves
these cards to the host. `timelineProps.renderAuthNeeded` still takes
precedence, and host-managed connections (`authoritySource: "host"`) keep their
own row.

The agent's cards for the deployment's reviewed Microsoft integrations
(Outlook Mail, Calendar and Contacts, OneDrive, SharePoint and Teams) render the same way,
with `SessionIntegrationCapabilityCard`. Each person connects their own
Microsoft account, which installs the integration's reviewed tools for that
account alone, so these cards need `sessions:control` plus
`connections:personal` (or `connections:write`), not `connections:read` or
`capabilities:manage`. The per-user defaults above already include both, so
the host does not pre-install anything; a shared identity without
`connections:personal` sees the card as unavailable. The session proxy
forwards the Connect, integration, tool-policy and continuation routes the
card uses as the signed-in end user.

### Embedded defaults

| Default in `SessionConversation` / `OpenGeniChat` | How the host changes it |
| --- | --- |
| Live voice is off: a call spends the workspace's credits and asks for the microphone. | `realtimeVoice={true}` (or `conversationProps`). A product that never offers voice can also `refuse` the realtime routes in the proxy. |
| The working indicator says "Thinking…" with a "Show details" action, not the console's playful copy. | `genieLoading` (`phrases`, `messages`, `orb`, or `render`); omitted fields keep the neutral defaults. `MessageTimeline` keeps the console copy. |
| Anonymous visitors (`resolve` returns `visitor: true`) get no attach button; the proxy reports `fileUploads.enabled: false` and refuses the upload routes. | Proxy `visitorUploads: true`. Signed-in users follow their `files:write` permission, and `attachments={false}` hides the control. Agent-produced media still loads for visitors. |

Live voice is the same realtime protocol the console uses, not a second
transport. The proxy forwards the workspace realtime model catalog and the
session `realtime` routes (begin, provider connect, heartbeat, connection
activate, ledger sync, end) as the resolved user, after `authorizeSession`,
like every other Opengeni route. Owner/connection/epoch proof, Steer-based delegation, transcript
truth, credit admission, and per-minute metering stay in the API exactly as for
the console. `beforeForwardMessage` receives `delivery: "realtime"` once when a
call starts (refusal, MCP credential rotation through the standalone rotate
route, including the `toolServer` token) and before each sync that carries
delegation or finalized transcript entries (refusal, `modelContext` placed
before the browser's on those entries; it must be stable across a retry,
because ledger replay requires an identical entry). When voice is opted in
(see the defaults table above), `SessionConversation` fetches the catalog and
mounts the lazily loaded voice button only when a model is available.

The host owns available space; `SessionConversation` fills its container by
default. Use a sized page/panel with `min-height: 0` on intervening flex/grid
children. The SDK scrolls the timeline internally and keeps the composer at
the panel bottom. Do not add a second timeline scroller or fixed/sticky composer.

Agent replies link files, sandbox paths, editable artifacts, and Sites with
`artifact:`, `sandbox:`, and Opengeni console paths that do not exist on the
host origin. `SessionConversation` downloads retained files by default and
displays generated images and video, published files, and screenshots through
the same session scope (`createWorkspaceRetainedArtifactLoader`,
`createSessionRetainedScreenshotLoader`, and
`createWorkspaceRetainedVideoLoader` are its defaults and the web app's
loaders); behind the proxy these follow the user's `files:read` and
`artifacts:read`, and the conversation names its session in
`x-opengeni-session-id` so `authorizeSession` checks those reads too. Sandbox
paths follow `files:read` and Opengeni's own session and Connected Machine
checks.
The session goal shows in the conversation chrome with Pause, Resume, and
Clear (the goal read uses its `?absent=null` opt-in, so a goal-less chat reads a
200 `null` instead of logging a failed 404). Rows for spawning,
messaging, and hearing from another agent call `onOpenSession`; `OpenGeniChat` opens the child
chat in place. Those rows name the agent with the title it was spawned with; pass
`resolveSessionTitle` to show current titles (the web app reads them from session lineage).
The host hides actions it does not offer with props (`newChat`, `listProps`,
`attachments`, `voiceInput`, `realtimeVoice`); the composer microphone follows
`voiceInput.available`. Older proxies that still report `sessionCreation`,
`archive` or `realtimeVoice` as `false` keep hiding those actions.
`opengeni-site` fences render the console's inline Site preview (a static
"Site preview unavailable" card when the client config reports
`artifacts: false`), and `onOpenArtifact` plus `SessionArtifactViewer`
(`@opengeni/react/artifacts`) open editable artifacts and Sites in a host
container through the proxy. The proxy's client config refreshes effective
workspace grants for the browser cache partition. Live source authority is
rechecked in the mutation commit transaction; lease expiry runs independently
of pending authorization. Older APIs omit only artifact capability, leaving
conversation bootstrap available. Site HTML keeps Opengeni's sandbox and
download headers through the proxy.
The proxy's `toolServer` option attaches a product MCP endpoint to every session
it creates with a short-lived per-user token and rotates it on every message,
approval, and answer; the endpoint checks it with `verifyToolRequest` from
`@opengeni/sdk/tool-auth`
([your own tools](product-integration.md#your-own-tools-as-the-signed-in-user-node)).
Other routing uses `resolveLink` (also on
`MessageTimeline` and `OpenGeniLinkProvider`), or `parseOpenGeniLink` from
`@opengeni/sdk` outside React. Your product's own links (its scheme, in-app
paths) are drawn with `renderLink` on `Markdown` or `OpenGeniLinkProvider`. See
[links, files, artifacts, and Sites](product-integration.md#links-files-artifacts-and-sites-in-replies).

A host that mounts the styled React surfaces
can import `@opengeni/react/compiled.css` once. That package-owned artifact is
already compiled from the component source with Tailwind v4, contains no global
Preflight or `--tw-*` property registrations, and scopes rules to the `.og-root`
roots applied by the components. The host therefore needs no Tailwind compiler
or source scan. SDK form controls include a scoped baseline reset before their
utilities, so they do not depend on the host loading Preflight. Generic host
button styles do not replace those defaults; avoid targeting SDK descendants
with higher-specificity host selectors. `packages/react/demo/standalone-controls.html`
exercises this standalone path with deliberately conflicting host button CSS.
Tailwind runtime variables are initialized only within those
roots, in Tailwind's lowest `properties` cascade layer, so host content
rendered inside a root keeps what its own layered utilities set; independent
defaults inherit without replacing host `--og-*` values,
while scoped effective values keep derived tokens live. `compiled.css` is for
hosts that don't use Tailwind v4. A Tailwind v4 host must use the
`@opengeni/react/styles.css` bridge instead (the setup is in
[packages/react/README.md](../packages/react/README.md#tailwind-v4-hosts-use-the-bridge)):
`compiled.css` is a separate Tailwind build with the same utility names, so on
the host's own markup inside a root its unlayered copy of a utility such as
`inline-flex` beats the host's layered `hidden` or `content-[…]`, while the
bridge compiles both in one build. Import one styling
path, not both. Theme, density, and brand overrides remain runtime `--og-*`
tokens; portalled surfaces copy the effective tokens from their trigger onto
their own standalone `.og-root`.

**V1: mount the router.** Import `createApp(deps)` from `@opengeni/api-router/app` (`apps/api/src/app.ts`) and mount the returned Hono app under the host's route prefix. The dependency bag is `AppDependencies` from `@opengeni/core` (`packages/core/src/dependencies.ts`): `settings`, `db`, `bus`, and `workflowClient` are required; `documentIndexer`, `documentServices`, `observability`, `managedAuth`, `sessionAuthorization`, `sandboxClient`, and `resumeBoxById` are optional host bindings. The routes remain `/v1/...` inside the mounted app. If the mount prefix makes worker loopback wrong, set `OPENGENI_MCP_INTERNAL_URL` / `settings.opengeniMcpInternalUrl`. `OPENGENI_MCP_URL` remains the sandbox/external route used by Codemode and remote placements; `firstPartyMcpInternalBaseUrl` and `firstPartyMcpBaseUrl` in `packages/config/src/index.ts` own the split.

**V2: call core directly.** Import from `@opengeni/core` and call domain helpers without HTTP. The main session surface is:

```ts
createSessionForRequest(deps, grant, workspaceId, rawPayload);
acceptSessionUserMessage(deps, grant, workspaceId, sessionId, input);
submitComposerDraftForRequest(
  deps,
  grant,
  workspaceId,
  sessionId,
  submitComposerDraftRequest,
  {
    authorization,
    additionalResources: hostAuthorizedResources,
  },
);
controlHumanSessionWorkstream(deps, context, {
  action: "cancel",
  clientEventId: crypto.randomUUID(),
  reason: "host record deleted",
});
```

The create/message helpers live in `packages/core/src/domain/sessions.ts` and
expect the documented dependency slice plus an `AccessGrant`.
`submitComposerDraftForRequest` lives in
`packages/core/src/application/composer-submit.ts`; it is the composer-shaped
application boundary used by both the stock HTTP route and an in-process host.
It validates and accepts the submitted content, appends the event, creates or
steers the turn, clears the draft if it still holds what was sent, and returns
the native `SubmitComposerDraftResponse`. Send is never refused because the
saved draft changed: `expectedDraftRevision` (and `expectedNewSessionDraftRevision`
on create) is the revision the sender last saw, the basis for that clear. The
draft is cleared when it is still at that revision or holds exactly the sent
content; otherwise another device saved something newer, which stays and is
returned as `draft`. A sender that saw no saved draft names revision 0. Retries
stay idempotent through `clientEventId`. An in-process host may provide
`additionalResources`; they join the accepted command, idempotency hash, turn,
and durable session resource set atomically. This avoids a trusted draft PUT solely to add host-authorized
repositories or files. Terminal control lives in
`packages/core/src/application/session-commands.ts` and uses an explicit
authenticated command context. Scheduled-task validation/sync helpers live in
`packages/core/src/domain/scheduled-tasks.ts`. V2 skips Hono parsing/routing,
but it does not skip Postgres, EventBus, Temporal wakeups, or worker execution.

### Host prepare → native accept → host project

An embedding host may need its own business record before Opengeni accepts
work. Keep that integration as three explicit phases rather than rebuilding the
composer protocol:

1. **Prepare:** authenticate the host actor, authorize the product operation,
   create or replay the host record with the browser's original
   `clientEventId`, and freeze host-owned policy/context.
2. **Native accept:** call `submitComposerDraftForRequest` once with the same
   `clientEventId` and return its exact response. Do not PUT a trusted draft,
   guess revisions, construct raw event JSON, or encode a host record id into
   the Opengeni operation key.
3. **Project:** correlate the accepted event/turn/receipt back to the prepared
   host record. A projection failure after native commit must not mark native
   work failed; reconcile it from the idempotent receipt/export stream.

Host preparation and Opengeni acceptance are not a distributed transaction.
A definite pre-acceptance failure may fail the host record. An ambiguous
network/process outcome must remain retryable and use the same request bytes and
`clientEventId`; Opengeni then returns the committed replay or a hard
idempotency conflict.

For a host-rendered React session, construct the narrow client once instead of
copying/binding methods manually:

```ts
import { createEmbeddedSessionClient } from "@opengeni/react/session";

const sessionClient = createEmbeddedSessionClient(openGeniClient, {
  overrides: {
    // Calls the host's authenticated prepare/native-accept/project endpoint.
    submitComposerDraft: hostSubmitComposerDraft,
  },
  // Optional presentation/policy projection for read/save/submit responses.
  mapComposerDraft: (draft) => sanitizeHostDraft(draft),
});
```

Delegated SDK methods retain their original receiver, overrides retain the
override object as theirs, and construction fails immediately when a required
session method is missing. The native submit response is not replaced with a
fabricated success value.

**Runtime dependency isolation.** `@opengeni/runtime` bundles its OpenAI Agents
implementation together with the Zod 4 instance that defines those runtime
schemas. An embedding host does not need to adopt Opengeni's Zod major and must
not patch or symlink the Agents dependency tree. The published type declarations
still reference the public Agents types, so the Agents packages remain declared
dependencies, but Opengeni's executable `dist` contains no external Agents or
Zod import. The publish-closure guard enforces that boundary.

### Agent configuration

Sessions with an agent configuration (`CreateSessionRequest.agent`, the
workspace's `settings.sessionAgentDefaults`, a scheduled task's
`agentConfig.agent`, or a parent's configuration) freeze one resolved
`sessions.agent_config`: `capabilities` (`"all"`, `"none"`, or a starting point
plus toggles over fourteen capabilities, including `secrets`), `identity`, `renderer`, and the
instructions alias. Workspace defaults contribute capabilities and renderer
only; their `identity` is deprecated and ignored. Workers gate every tool family and compose a modular prompt
(identity, base behavior, runtime mechanics, then only the modules of enabled
capabilities and attached resources) from it; `session.agent` and
`session.effectiveTools` report the result, and `PUT
/v1/workspaces/:workspaceId/sessions/:sessionId/agent` changes it from the next
turn under the tool-policy version. Sessions without a configuration
(`agent: null`) keep the legacy instruction and tool composition below byte for
byte. Agent configuration is always on; a new top-level session that omits
`agent` resolves to the workspace default or `"all"`. The product-facing model is in
[Product integration](product-integration.md#configure-the-agent); the design
and enforcement details are in [Agent configuration](design/agent-configuration.md).

The Skills a session carries itself (`skills` on create) can be replaced later
with `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/skills` (SDK
`updateSessionSkills`): send the complete list and the session's
`toolPolicyVersion` as `expectedVersion`. The change applies from the next turn
and is recorded as a `session.skills.updated` event with the Skill names. An
agent can only remove Skills this way. A session Skill shadows a workspace
Skill with the same name.

Repositories attached to a session can be removed with
`POST /v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove` (SDK
`removeSessionResources`) and a body of `{ resources: [{ kind: "repository", uri }] }`.
The repositories are removed from the session and its child sessions, each
recording a `session.resources.removed` event. Matching ignores letter case
and a trailing `.git`. Removing a repository that is not attached is a no-op,
so a retry completes a partial removal.

When a person approves an agent's `github_repository_attach` call, the
repository is added to the session and a `session.resources.added` event
records it (see [An agent asking for a repository](github-app.md#an-agent-asking-for-a-repository)).

Access through Opengeni ends on the next call: the personal Git broker, the
GitHub tools and every new Git credential mint check the session's current
repositories each time, including for a running turn, a child or a goal
continuation. A token already written into a sandbox is not recalled: a
shared GitHub App token stays valid until it expires (at most an hour). When
Opengeni's own GitHub App minted a token for that repository alone, the next
managed-sandbox turn best-effort revokes it; a token supplied by a host
credential callback is never revoked. A sandbox shared with another session
that still attaches the repository keeps its folder and credentials.

Each session keeps a record of the removal (`session.removedRepositories`)
until a person attaches the repository again with a message. Until then an
agent cannot attach it again (to the chat or to a child it creates), turns
queued earlier leave it out, and child sessions created later inherit the
record. An agent acting through `admin_action_call` acts with the person's
own authority and counts as that person. The next turn in a managed sandbox
removes the repository folder and credential binding before the agent starts
and then sets the record's `sandboxCleanupPending` to false; files on a
Connected Machine are left alone. Check `session.git.read` status first if
the folder may hold uncommitted or unpushed work.

### Agent instructions and per-message application context

For sessions without an agent configuration, a host has two system-level instruction scopes, composed as **deployment default
template → workspace persona → per-session instructions**, with the
non-bypassable CORE (goal-loop ownership) always
substituted in. Exact-message application context does not enter this prefix.

- **Workspace `agentInstructions`** (`Workspace.agentInstructions`, set at workspace create/update) — the earlier form of workspace instructions: a white-label persona for every session in a workspace while no workspace instructions are active (activating any workspace instruction, including through Agent learning, turns it off for every session). For a persona that must always apply, set a per-session `agent.identity` or use Agents. It may embed the `{{core}}` marker to place the non-bypassable CORE; if it omits the marker, CORE is appended.
- **Per-session `instructions`** (`CreateSessionRequest.instructions`) — an optional, per-_session_ refinement layered after the workspace persona. Use it to deliver a **per-agent-type prompt** (reviewer vs. planner vs. fixer) when many personas share one workspace, without minting a workspace per persona. It is org-visible metadata (returned on the session record, exposed like `title`/`goal`), never a timeline event, carries system-level authority, and is capped at 65536 characters.
- **Per-message `modelContext`** (`CreateSessionRequest.modelContext`,
  `SendMessageInput.modelContext`, and supported realtime inbound entries) —
  optional application context for one exact accepted message. Opengeni stores
  it with the accepted turn/realtime entry, includes it as a separate
  `input_text` part in that same canonical user-role history item, and preserves
  it through queueing, steering, retry, approval resume, worker recovery, and
  realtime handoff. Standard timeline rendering displays only the visible
  message text; full event/audit reads retain `modelContext`. It is **not**
  secret, private, privileged, or system-level authority. For realtime voice,
  SDK/React hosts may provide `getModelContext`; Opengeni captures its current
  bounded value once when each durable delegation or finalized transcript entry
  is created, without restarting the controller when the callback changes. A
  failing or oversized callback omits only that entry's context and does not
  discard or block the provider message.
- **Preallocated session identity** (`CreateSessionRequest.requestedSessionId`) — an optional UUID an embedding host may persist in its own projection before calling Opengeni. Opengeni creates that exact session and rejects collisions with `409`, so the initial worker claim cannot outrun the host link. Pair retries with the same workspace-scoped `idempotencyKey`; a replay that changes the UUID is rejected. A create answered with a `4xx` keeps neither the session nor its key, so a corrected request may reuse both (for a keyed create, from the release that grants migration 1501's discard). The UUID is identity/correlation only and grants no access.

Use workspace instructions (or, while none are active, workspace
`agentInstructions`) for stable tenant-wide behavior and session `agent.identity`
or `instructions` for a durable session persona. Use `modelContext` for concise
submit-time route, selection, viewport, or entity context that belongs to the
user's current message but should not clutter the ordinary chat presentation.
Do not put secrets in it: authorized full event/audit surfaces may return the
exact value. When current product state must be read or mutated, prefer a
tenant-scoped tool over a large context snapshot.

Because `modelContext` is appended in the newest user history item rather than
composed into `Agent.instructions`, changing it does not rewrite the persistent
provider prefix or invalidate otherwise reusable prompt-cache bytes. Opengeni
adds the message's acceptance time (minute-precision UTC with the weekday) to
that same history item as its own part, so hosts do not need to put the current
date or time in `modelContext`. Initial
`modelContext` requires `initialMessage`; a realtime shell attaches context to a
later delegation or finalized transcript entry instead. Values are trimmed,
non-empty, and capped at 32768 characters.

For the stock `useSessionConversation` and `useOpenGeniNativeSession` composers,
return the current selection's `modelContext` and an opaque, non-empty
`hostAttachmentId` together from `composerOptions.sendExtras`. Keep this getter
pure: it also runs during render. `composerOptions.onSubmitted` gets the message
input and its `clientEventId` at local submission, before delivery, without the
local ID. Clear the submitted selection here, not when a network reply arrives.

- The ID identifies an immutable snapshot in the host's own account-scoped
  store. Read it on `composer.optimisticMessages` to identify pending or failed
  messages. It follows the existing local queue's lifetime, including restarts
  with persistent storage. It is not sent to the server, included in shared
  drafts or available from history. `draftPersistence: "local"` is memory only.
- A refused marked message stays on its failed row instead of returning text
  alone. Retry uses the original context, even with a different selection in
  the box. An uncertain retry keeps the same request ID; retry after a known
  refusal gets a new one. Neither is another local submission.
- For Edit, implement `composerOptions.restoreHostAttachment(id)`. Return true
  only after synchronously restoring the same ID **and** original context to the
  getter. If unavailable, explain this in the host and return false without
  changing the selection. The row stays put. Editing starts a new draft; the
  host owns its selection from then on. See the [native selection example](../packages/react-native/README.md#attach-the-current-selection-to-a-message).

Omit the ID for ambient context that should not follow a refused message back
to the composer. This keeps the ordinary draft and refusal behavior.

For [optional native context collected on Send](../packages/react-native/README.md#optional-context-collected-on-send),
use `prepareModelContext` with acknowledged persistence. Enrich the original
operation before delivery, never the transport on each retry.

## Ports

### Identity Resolver Chain

Canonical source: `packages/core/src/access/index.ts`.

HTTP routes use `requireAccessContext(c, deps)` and `requireAccessGrant(c, deps, workspaceId, permission)`. The chain is selected by `settings.productAccessMode`:

- `local`: calls `bootstrapWorkspace` for the default local account/workspace.
- `configured`: accepts an `ogd_` delegated bearer when `settings.delegationSecret` is set; otherwise bootstraps a configured workspace using `x-opengeni-subject`.
- `managed`: tries a delegated bearer, then hashed API key, then `managedAuth.api.getSession(...)`.

There is no separate exported `IdentityResolver` type in this pass. A V1 host binds identity through `managedAuth`, delegation/API-key settings, and HTTP headers. A V2 host may resolve identity itself and pass an `AccessGrant` directly to core domain functions.

### Immutable turn identity

Canonical sources: `TurnInitiator` in `packages/contracts/src/index.ts`,
`packages/db/src/turn-initiator.ts`, and the producer transitions in
`packages/db/src/sessions/` / `packages/db/src/session-queue-commands.ts`.

Every session response carries a frozen `createdBy` principal and every turn
response carries its own frozen `initiator`. They are deliberately different
facts: the creator is used only for creation attribution and idempotent repair
of that create command's first turn. A later Send or Steer records the
authenticated actor of that command. Queue move/edit/resubmit preserves the
original turn authority. Recovery, approval, and retry update the existing turn
and cannot replace it.

`TurnInitiator.kind` is `subject | service`; `subjectId` remains opaque to
Opengeni. Hosts must not encode or infer the kind from a subject-id prefix,
because the host owns that namespace. Agent-created work inherits the caller's
frozen principal only through the HMAC-signed session/turn/attempt claims minted
by the worker, and records a bounded `via` provenance chain. Scheduled,
compaction, goal-continuation, and mixed service-only internal-update turns use
named service principals. When ordinary machine notices coalesce with an Agent
Steer, the Steer's inherited subject remains authoritative and the notices are
context rather than a replacement principal. Pre-contract and rolling
old-writer rows are explicitly
`{ kind: "service", subjectId: "unattributed-legacy" }`; a host credential
resolver must deny that sentinel rather than substitute the session creator,
API-key owner, sandbox token, or current worker.

A trusted V1 embedding host may also sign `serviceInitiator` plus optional
`serviceInitiatorContext` into a domain-bound `ogd2_` delegated bearer. Opengeni continues to
authorize the request with the bearer's ordinary `subjectId` and permissions,
but freezes the separately asserted service principal as causal provenance for
the new session/turn. The claim accepts only `kind: "service"`, cannot coexist
with exact agent turn/attempt claims, and is consumed only by commands that
create work; it cannot impersonate a human or change access. V2 core callers
can provide the same typed fields on their trusted `AccessGrant`. The optional
display label belongs on `serviceInitiator`, not in its context. Identity fields
and context are bounded; Opengeni-owned lineage/backfill keys and the
`unattributed-legacy` migration sentinel are reserved.

Ordinary delegated and first-party/Codemode credentials remain `ogd_`. The
`ogd2_` prefix is included in its HMAC input so a service-provenance token fails
closed on an older verifier during rolling deployment and cannot be downgraded
by changing its prefix.

The normal first-party orchestration MCP and Codemode use distinct bearer
purposes but the same exact attempt authority. The worker re-signs first-party
requests with the current turn, attempt, and execution generation; an
agent-created child is accepted only while that attempt owns the turn, and the
ownership proof plus child insert share one transaction. The renewable sandbox
Codemode bearer carries that same attempt fence and can invoke every tool in the
frozen catalog—including admitted first-party tools—through the same executor.
It cannot widen the catalog, attach servers, mint authority, or survive a
successor attempt.

### Unified workspace tool gateway

Canonical sources: `@opengeni/tool-gateway`,
`prepareWorkspaceToolGatewayTools` in `@opengeni/runtime/workspace-tool-gateway`,
and the current-human adapters in `apps/api/src/workspace-tool-gateway.ts`.

Runtime preparation is the one provider-assembly seam for enabled first-party
and integration tools. Model MCP, Codemode, current-human MCP, HTTP/SDK, and
Site adapters project protocol-specific names from the same canonical catalog
and dispatch the same executor closures. Model names and generated JavaScript
paths are presentation only; authority is always the exact
`{ serverId, toolName }` identity plus the active catalog digest.

Attempt-frozen connector Allow/Ask/Block policy and connector-action request
rows belong to model/Codemode execution. Direct current-human HTTP/SDK and
workspace MCP calls use `requireApproval`; Sites use their separately verified
active-version bypass. Direct calls keep operation ids for provider-specific
handling but do not create a second generalized execution journal.

The ordinary browser SDK uses `/tools/catalog`, `/tools/calls`, and
`/tools/declarations`. Approval-required HTTP calls cannot trust a caller
boolean: the authenticated parent first creates a five-minute, hash-only,
single-use approval capability bound to the current human, operation, catalog,
identity, and arguments, then presents that token on the exact matching call.
An organization API key acting as itself has no person to approve, so it cannot
create approvals; a host approves as the verified external actor who saw its
approval UI.
After consumption, its hash-only row remains as an operation tombstone so the
same operation id cannot be approved again after an ambiguous provider outcome.
Live approval issuance and expiry queries use a subject-scoped partial index
that excludes consumed tombstones.
Sites use a different host-owned boundary: an active immutable Site version may
call its retained tool identities directly without per-call approval, while the
parent intersects that allowlist with the viewer's live catalog and the API
revalidates the active version on every call. The opaque-origin Site iframe
never receives a token. External MCP clients use the aggregate workspace MCP route;
deployments may opt into its resource-bound OAuth authorization server as
documented in `docs/deployment.md`. Because that MCP adapter has no
server-verifiable one-shot approval exchange, it omits tools classified for
human approval and rejects direct calls to their projected names. OAuth consent
does not satisfy that separate per-call approval requirement.

Workspace Sites retain a self-contained HTML runtime, bounded source bundle,
and requested tool identities per immutable version. The parent renders the
runtime in a sandboxed iframe and transfers one `MessagePort` only to that exact
`contentWindow`. It intersects the retained identities with the viewer's live
gateway, dispatches allowed calls directly, and aborts pending calls when the
Site reloads, stops, navigates, replaces its bridge port, or unmounts. Duplicate
live request ids are rejected, archived Sites receive no bridge, and no
credential, cookie, API URL, or parent DOM authority crosses into
publisher-controlled code. API response data may contain resource/workspace ids;
the Site cannot choose a different routing workspace.

### Session SDK inside a Site

`createOpenGeniSiteClient()` exposes `client` (the ordinary `OpenGeniClient`)
and `workspaceId` (the host-resolved `site-host` alias), alongside the existing
`tools` facade. Pass these directly to `OpenGeniProvider`. The shared session
HTTP surface includes sessions, durable drafts, and read-only provider context
(client config, workspace/model catalog and live event streams). Unrelated
administration endpoints are not exposed by this adapter.

Published frames forward requests through a response-specific MessagePort,
with pull-based chunks for SSE and cancellation on abort/unmount. The web host
supplies its current viewer authentication. Top-level sandbox previews use the
same `createCodemodeSiteRequestHandler()` mount: `/__opengeni/site-tools/sdk/*`
forwards to `/codemode/sdk/*`. That API validates the live attempt and frozen
catalog, then dispatches the ordinary REST handlers with an internal exact-
attempt credential limited to the session's existing session/workspace-read
permissions. It never changes the sandbox bearer or gives an agent human
approval authority. Normal resource authorization and command receipts apply.

See `examples/site-session-embed` for a standard React provider, timeline and
durable composer using this transport without knowing its execution location.

### Site Data inside a Site

`site.data` and `site.files` ([Site Data](site-data.md)) use the same HTTP
transport with `published-artifacts/current/...` paths. A host opts in by
building its bridge with `createSiteToolBridge({ artifactId, siteVersionId,
requestedTools, fetchResponse, ... })`: the bridge rewrites `current` to the
pinned Site, adds `x-opengeni-site-frame`, `x-opengeni-site-id` and
`x-opengeni-site-version`, and the frame advertises `siteData: 1`. The API
gives every framed request viewer reach, whoever is viewing. Hosts without
`fetchResponse` or a pinned Site (inline HTML, tools-only hosts, local
previews) do not advertise it, and Site code gets `site_data_unsupported`
without a request being sent; their bridges also refuse `current` Site Data
paths. No host forwards an explicit `published-artifacts/<id>/data|files`
path from a Site. `site.sql.run` (Site SQL) travels the same way on
`published-artifacts/current/sql/queries/<name>` and gets
`site_sql_unsupported` where Site Data is unsupported. `createOpenGeniSessionProxy`
does not forward Site Data or Site SQL routes yet.

### Viewers and published Sites

Hosts can answer `site.viewer` and `site.auth.signIn()` by passing `viewer`
(a `SiteViewer`) and optionally `onSignIn` to `PublishedHtmlArtifactFrame`
or `ArtifactSandbox`; the frame then advertises `viewer: 1`. The console
passes the signed-in member (`kind: "member"`, `id: "user:<subject>"`) and
resolves sign-in at once. Without `viewer`, Site code gets `null`. Sites
published to their own hostname run in the Sites gateway's shell, which
answers the same methods for members, invited people and guests and sends
sign-in through the app's `/site-auth/authorize` page. Products manage
publications with the `OpenGeniClient` methods in
[Published Sites](published-sites.md); they never need to proxy Site hosts.

### Session Authorization

Canonical sources: `SessionAuthorizationPort` in
`packages/contracts/src/index.ts`, the enforcement helpers in
`packages/core/src/session-authorization.ts`, and the mounted HTTP/MCP/SSE
surfaces in `apps/api/src/`.

Workspace permissions answer whether a principal may use a capability at all.
An embedding host may additionally own per-session ownership, sharing, and
revocation by binding `AppDependencies.sessionAuthorization` (a host that runs
the packaged `startApi` entry instead of mounting `createApp(deps)` passes the
same port as `startApi({ sessionAuthorization })`):

```ts
type SessionAuthorizationPort = {
  capabilities?: { modelAccountOperation?: boolean };
  authorizeSession(input: AuthorizeSessionInput): Promise<SessionAuthorizationDecision>;
  resolveListScope(
    input: ResolveSessionAuthorizationListScopeInput,
  ): Promise<SessionAuthorizationListScope>;
};
```

`authorizeSession` receives the account/workspace, requested operation and
surface, the immediate target plus its server-resolved lineage root, and either
the authenticated subject or a live exact agent attempt. Agent authority is
reconstructed from durable attempt ownership and includes the caller session,
caller root, turn, attempt, execution generation, and frozen initiator; caller
input cannot nominate those fields. A settled, superseded, interrupted, or
otherwise stale attempt is rejected before the host is called. Slack-private
and `user_private` owner checks also run before the host; the host may narrow
further and cannot grant those sessions. Cross-session agent access keeps
exact-target projection even when the host returns `relatedSessionAccess: "root"`.

Choosing a session's model account (any provider) is
`session.model_account.write` internally. By default the host receives its older
name, `session.codex_account.write`, on both the neutral PUT `/model-account`
and legacy POST `/codex-account` routes, preserving existing allow/deny policies.
After migrating policy keys to `session.model_account.write`, a host sets
`capabilities: { modelAccountOperation: true }` to receive the neutral name on
both routes. Omitted or false keeps legacy delivery. There is exactly one host
decision: a denial is never retried under another alias or combined with an
alternate allow. Standalone authorization without a host port is unchanged.

Both names remain valid `SessionAuthorizationOperation` values.
`canonicalSessionAuthorizationOperation` from `@opengeni/contracts` helps resolve
old names, but normalizing incoming operations alone is insufficient: comparisons
and policy keys must also migrate to the canonical name before opting in.

An allowed decision may set `relatedSessionAccess: "root"` when the principal
may see the target's full tree. The fail-closed default is `"target"`: detail,
lineage, control, parent, and tree-stat projections remove information derived
from other sessions. This projection choice never authorizes an operation on a
second session; that target always receives its own authorization decision.

`resolveListScope` returns either `all` or a bounded database-applicable scope:
`rootSessionIds` include their descendants while `sessionIds` authorize exact
rows only. Opengeni applies the scope inside search, pin, ordering, totals,
snapshot continuation, and MCP discovery queries. It does not hydrate a broad
page and filter afterward. Revocation between cursor pages skips newly hidden
rows and continues scanning to fill the next authorized page.

The same rule is load-bearing for advisory related-work discovery. The host
scope, Opengeni private-session checks, and exact live caller authority are
materialized before title/active-goal/typed-claim matching, rank, counts,
relevance cursors, or ancestor expansion. A host must not filter a completed
discovery page in its adapter, because hidden rows would already have affected
those aggregates. Work claims remain non-exclusive evidence and cannot grant a
host or caller access; see [`work-discovery.md`](work-discovery.md).

Once the port is bound, unknown session-addressed HTTP routes fail closed. The
same policy is enforced by shared core mutation entrypoints, cross-session
first-party MCP tools, every session-bound first-party MCP transport request,
and Codemode. SSE performs an initial decision and reauthorizes even while
idle; hosts may request a 1–60 second interval and the default is 15 seconds.
Denied targets are externally indistinguishable from missing sessions; invalid
responses or an unavailable host return a retryable unavailable failure. All
ports unset preserves standalone behavior without the added lookups.

This port authorizes Opengeni sessions; it does not replace Opengeni's internal
delegated/MCP/stream credentials. The host still mints its ordinary user-facing
delegated token, while Opengeni continues minting technical first-party tokens
and then consults this port with their durable caller authority.

#### Delegated tokens carry no personal-connection authority

A delegated grant never selects a subject's **personal** connections - not in a
personal workspace, and not in an ordinary shared workspace either. A session
created or steered through a host-minted delegated token gets workspace-owned
connections only; personal X/Reddit/Google Drive delegation is
omitted, exactly as it is for a member who never connected that provider.

This is deliberate and is a change in behaviour: before, a delegated grant did
pick up personal connections in shared workspaces, because a real
`workspace_memberships` row backed the lookup. A delegated payload's
`subjectId` and `workspaceId` are signed token fields with no database row
behind them (`delegatedAccessContext` builds the grant inline), so treating that
subject as authority to borrow someone's private provider credentials is not a
boundary Opengeni is willing to hold. Denying it everywhere is the honest
version of the rule; scoping the denial to personal workspaces would have left
the same defect one room over.

Hosts that need agent runs to act on a user's personal provider account should
have that user connect it from a canonical signed-in Opengeni session, which
freezes an ordinary personal-connection delegation onto the causal turn. See
`docs/organization-tenancy.md` for the authority model.

### Tenancy / Bootstrap Workspace

Canonical source: `bootstrapWorkspace` in `packages/db/src/workspaces/provisioning.ts`.

`bootstrapWorkspace(db, input)` receives external account/workspace identifiers, display names, a subject id/label, and optional permission arrays. It creates or updates the account, workspace, and membership rows, then returns an `AccessContext`.

The workspace remains the operational boundary. Route and core code must use the workspace id from the grant/path, not a resource id, as the access boundary.

### Entitlements / Admit Run

Canonical sources: `EntitlementsPort` in `packages/contracts/src/index.ts`, core `checkLimit`/`requireLimit` in `packages/core/src/billing/limits.ts`, worker-side `ensureRunAllowed` in `apps/worker/src/activities/agent-turn/admission.ts`.

`EntitlementsPort` is:

```ts
type EntitlementsPort = {
  admitRun(input: {
    accountId: string;
    workspaceId: string;
    action: string;
    quantity: number;
  }): Promise<EntitlementDecision>;
};
```

When bound on the worker through `ActivityDependencies.entitlements`, `admitRun` replaces local credit-balance admission for managed/Stripe-funded non-Codex turns. When unset, Opengeni uses its local ledger/static limits exactly as standalone. The port is admission-only; metering remains the idempotency-keyed usage writer. In this branch the core API admission path still calls `requireLimit`; do not document an API-side entitlements binding until source wires one.

### Connection Credentials

Canonical sources: `ConnectionCredentialsPort` in `packages/contracts/src/index.ts`,
the worker consumers in `apps/worker/src/activities/`, and the exact attempt
catalog/dispatcher in `packages/runtime` and
`apps/worker/src/activities/codemode-dispatcher.ts`.

The port can bind any combination of its four legs:

```ts
type ConnectionCredentialsPort = {
  gitCredentials?(input: GitCredentialsRequest): Promise<GitCredentials>;
  runCredentials?(
    input: RunCredentialsRequest,
  ): Promise<RunCredentialsResolution>;
  mcpCredentials?(
    input: McpCredentialsRequest,
  ): Promise<McpCredentialResolution>;
  // Added by `VaultConnectionCredentialsPort` in `@opengeni/vaults`.
  vaultProvider?: VaultProvider | null;
};
```

`gitCredentials` is provider-aware and remains GitHub-backward-compatible.
`RepositoryResourceRef.credentialBindingId` names one independently mintable,
host-owned credential; it is opaque, bounded to 256 characters, and never used
raw in sandbox paths. `access: "read" | "write"` tells the host what token scope
the repository needs (omitted retains the historical write-capable behavior).
One session may attach any number of repositories across GitHub, GitLab, and
Azure DevOps, including more than one account/installation for the same
provider. A host must not use `provider` alone as credential identity.

Repository mounts are resource identity, not host-to-runtime mapping. An embedding
host may omit `mountPath`; Opengeni then normalizes and persists
`repos/<encoded-host>/<owner>/<repo>`, including a non-default Git HTTPS port in
the encoded host segment. That keeps equal owner/repository names on GitHub,
GitLab, Azure DevOps, and custom hosts distinct. Explicit paths remain supported,
but are workspace-relative, separator-normalized, traversal-free, portable to
case-insensitive filesystems, and collision-checked before sandbox execution.
The normalized path is returned on the session resource and is the same value
used by the manifest, clone hook, agent filesystem, and workbench.
Repository URI normalization preserves the provider-defined HTTPS clone path;
Opengeni never manufactures or removes a trailing `.git` suffix. Credential
routing and resource identity use an exhaustive provider capability policy:
GitHub and GitLab explicitly declare `.git` and suffix-free paths equivalent,
while Azure DevOps and provider-neutral remotes use exact paths. Adding a Git
provider therefore requires choosing its path semantics rather than silently
inheriting GitHub behavior. Mount-path and display-name derivation are separate
from the clone transport URI.

A repository resource may carry `optional: true` to make its materialization
best effort: when its clone fails (for example the repository is empty, the
ref no longer exists, or an anonymous remote is unreachable), the clone hook
logs a warning, reports the mount path in `skippedOptionalRepositories` on the
`repository-clone` `sandbox.operation.completed` event, and the session
continues without it. Without the flag a failed clone fails sandbox setup, as
before. Opengeni sets it only on repositories it attaches on a person's behalf
(a Slack task's repositories from the person's new-chat form); it grants no
access and changes no credential routing. An optional clone is bounded to 60
seconds (90 seconds for all optional clones of one setup command) when the
sandbox has a `timeout` binary,
so a hung fetch is skipped the same way. Before each turn's strict GitHub App
allowlist recheck and installation-token mint, the worker also drops, for that
turn only, an optional GitHub App repository that the workspace allowlist no
longer admits or, when Opengeni's own App mints the token (no host
`gitCredentials` port), that the installation can no longer reach; it reports
them as `skippedOptionalRepositories` on a `sandbox.operation.completed` event
named `optional-repository-access`. This only removes repositories from the
turn. A repository without the flag keeps the strict checks and still fails
the turn when its access is gone.

The clone hook runs again on every turn and never deletes a repository folder
that may hold work. A folder that another user owns (Git reports "dubious
ownership", for example after `chown -R` on the chat's workspace machine) is
added to that machine's global `safe.directory` and kept as it is. A folder that
is not a readable work tree (a corrupt `.git`, or an interrupted clone), or that
was cloned for a different `expectedCommitSha` than the repository now has, is
renamed to the sibling `<mount path>.opengeni-recovered-<UTC yyyymmddThhmmssZ>`
(with a numeric suffix if that name exists) and a fresh clone takes its place. A
pinned clone records its commit as `opengeni.materializedCommit` in the
repository's Git config, so the agent's own commits and branches stay in place
while the pin is unchanged. Folders cloned before that record count while `HEAD`
is the pin or built on it. The model is told where the moved copy is, and the
`repository-clone` `sandbox.operation.completed` event
lists each move in `recoveredRepositories` as `{ path, movedTo }`
(workspace-relative). Only an empty folder, Opengeni's own temporary clone, or an
untouched empty-remote stub is removed.

When upgrading existing sessions that omitted `mountPath`, the new default
materializes the repository at the host-aware location. A host that must retain
an existing warm workspace path should persist the session's former effective
`repos/<owner>/<repo>` path explicitly before upgrading. Previously accepted
explicit paths that are non-portable or collide after Unicode normalization and
case folding must be renamed. A repository whose name cannot itself be
used as a portable path segment (for example, a Windows-reserved device name)
can still be attached with a safe explicit `mountPath`.

Every request carries the current `sessionId`, root-session lineage,
turn/attempt/execution generation, frozen initiator, and immutable initiator
provenance. A host must authorize that authority against its own session binding
and selected repositories immediately before minting either a token or stable
Git identity. Opengeni reuses the same frozen authority for initial provisioning,
deferred identity resolution, lazy provisioning, and proactive renewal; it fails
closed before calling a bound host broker when the authority is unavailable.

Legacy sessions with one binding for a provider retain the old request shape:
GitHub receives the authority plus `{ accountId, workspaceId, installationId, repositoryIds }`
with omitted `provider`; non-GitHub requests receive `provider` plus
`repositoryRefs`. An explicit binding, or multiple bindings for one provider,
adds `credentialBindingId`, `provider`, and (for a single canonical host)
`providerHost`. The host must echo those fields exactly in `GitCredentials`.
Opengeni validates those echoes together with `workspaceId` before accepting a
token. Provider-neutral repository refs carry the same binding/access fields
plus `provider`, `repositoryId`, `installationId`, `projectId`, and
`connectionId`; GitHub aliases remain accepted. `expiresAt` is per binding;
without it Opengeni uses a conservative bounded refresh cadence.

When the provider cannot mint a token whose authority is contained to those
selected repositories, the host may return `transport: { kind: "http_broker",
repositories }`. Every route must echo exactly one requested `repositoryUri`
and provide a unique, credential-free, canonical HTTPS `brokerUri`; the route
set must cover the binding exactly. `token` is then a short-lived bearer for the
host's smart-Git endpoint rather than a provider token. Opengeni keeps the
persisted remote canonical and installs selected-remote Git `insteadOf` rewrites in a
replaceable include file. The path-aware helper supplies the bearer only to the
returned broker URI. It rejects missing, extra, duplicate, non-HTTPS,
credential-bearing, query-bearing, or fragment-bearing routes before sandbox
setup.

The worker never writes token values into the sandbox manifest or attach-time
environment delta. The runtime stores each token at
`OPENGENI_GIT_CREDENTIALS_DIR/<sha256(binding-id)>-token` (on a managed sandbox
in `/tmp/opengeni-credentials`, outside the saved workspace; see
[`credentials.md`](credentials.md#platform-credential-files-in-sandboxes)), installs a Git
credential helper that selects by protocol + host + path with
`credential.useHttpPath`, and resets broader helpers so an unbound remote cannot
fall through to a sibling credential. Because that setup rewrites the executing
user's `$HOME/.opengeni` and global Git configuration, the generated scripts exit
without writing anything unless the runtime's sandbox lifecycle hook marks the
command with `OPENGENI_GIT_PROVISIONING_TARGET=sandbox`; running an exported
script builder directly on a host fails closed. Provider aliases (including
`OPENGENI_GIT_TOKEN_FILE`) are written only while that provider has exactly one
binding; they are removed when a second appears. `gh`, `glab`, and `az` select
an explicit `OPENGENI_GIT_BINDING`, then the current repository's `origin`, then
a sole direct-provider binding, and fail closed if selection remains ambiguous.
For a managed sandbox with multiple bindings for one provider, the model is told
to inspect the secret-free `$HOME/.opengeni/git-bindings.json` inventory. It maps
each opaque `credentialBindingId` to its provider, transport kind, repository URI,
and mount path, so an agent running outside a repository can deliberately set
`OPENGENI_GIT_BINDING` without guessing. The wrapper's ambiguity error points to
the same file. Connected Machines receive neither platform bindings nor this
instruction and continue using their own ambient Git authentication.
Broker bearers are never exported as provider tokens: a provider CLI selected
for a brokered binding fails with guidance to use the configured provider MCP
tools. Each binding renews independently, so one failed connection cannot block
or replace a healthy sibling token. Renewal may rotate a broker bearer but may
not change its exact routes during the admitted attempt; any route change fails
closed and waits for a newer turn. Renewal requires no model/MCP call and never
mutates the manifest.
The former `sandboxSecrets` leg is removed. A host that owns its own secret
store passes `vaultProvider` (a `VaultProvider` from `@opengeni/vaults`) on
`connectionCredentials`; Opengeni links it as a `source: "host"` vault and
resolves values from it live when a `{{secret:…}}` reference runs, so the host
never returns secret plaintext through the credential port. See
[`secrets.md`](secrets.md#providers).

For a product whose secret store lives behind another service, use a remote
`external` vault connection instead. One connection can expose multiple vaults;
separate user-owned connections keep user-specific inventories isolated. The
host verifies the signed request, maps the native account/workspace/subject to
its own tenant/user, and authorizes each metadata, read or supported write
operation. The same references work in tools, shells, browsers and Sites.
See [external-vaults.md](external-vaults.md) for setup, pending verification,
capabilities and freshness. Native secret ask cards remain hosted-only.

This is not a replacement for the renewable run-credential callback: that port
still owns short-lived per-attempt credentials, Git/MCP bindings, renewal and
cleanup. A vault read does not establish those lifecycle guarantees.

A standalone product can supply the same material without embedding: a
workspace credential provider ([`workspace-integrations.md`](workspace-integrations.md))
is a signed HTTP endpoint that Opengeni uses as that workspace's `runCredentials`
resolver, in place of the injected port.

`runCredentials` is the session-aware seam for credentials that programs inside
the sandbox need: cloud CLI variables, kubeconfigs, provider configuration files,
or equivalent host-owned material. It is independent of vaults. An embedding
host should resolve the Opengeni session through its own durable session
binding instead of creating a marker vault item or copying host connection
rows into Opengeni.

Every request carries account/workspace/session, parent and root session,
the shared `sandboxGroupId`,
turn/attempt/execution generation, frozen initiator and provenance, effective
sandbox backend and OS, and whether the call is initial provision or renewal.
The host decides which of its connections apply—including whether to deliver
anything to a connected machine—and returns provider-neutral environment
values, relative credential files, and environment names that point at those
files. One response may contain credentials for multiple providers and multiple
accounts; Opengeni does not infer or constrain provider combinations.
`not_applicable` is the explicit per-attempt opt-out for a target OS/backend or
host policy; it carries no material and must remain stable for the frozen
attempt. On a compatible command surface Opengeni still removes any prior
session credential root before agent or Channel-A commands run, so a worker
crash cannot leave an old pointer readable merely because the next attempt opts
out.

Run material is never added to the sandbox manifest or `/workspace`. The worker
validates scope echoes, paths, sizes, expiry, and reconnect metadata, then the
runtime writes an immutable generation under a session-specific `/tmp` root and
atomically replaces a small pointer file. Every new agent command and
session-scoped Channel-A terminal process sources that generation. Renewal is
single-flight and proactive; a stopped attempt rejects late host responses,
drains any physical write, and removes only its own generations before admitting
a successor or capturing the workspace. A successor's already-active generation
cannot be erased by stale cleanup; its initial provision also prunes orphaned
generations left by a worker crash after the prior attempt was fenced. Renewal
retains the active and immediately prior immutable generation, which gives an
already-running process one rotation of overlap while bounding disk growth;
processes do not receive live environment mutation and should restart or perform
their own provider refresh if they outlive rotating credentials.

Credential selection and renewal are pinned to the effective sandbox backend
and unproxied session established at turn start. If a user swaps the active route
mid-turn, Opengeni does not copy that turn's host material onto the new target;
the next admitted turn resolves and seeds credentials for that target. This is a
deliberate authority boundary, especially when the new target is a connected
machine. A chat-only lazy turn still resolves the host port so reconnect state
and model context are deterministic even if no sandbox is ultimately created;
hosts should therefore keep resolution bounded, idempotent, and inexpensive.

`sandboxGroupId` is also a security fact, not bookkeeping. Sessions in one group
share an OS user and filesystem; separate session directory names prevent
accidental activation collisions but are not an isolation boundary. A host must
therefore select credentials that are valid for the whole shared-box trust
domain (commonly the intersection or root-session policy), decline delivery, or
place differently trusted sessions in separate sandbox groups. Opengeni never
claims that `/tmp` path separation protects one same-user process from another.

Opengeni does not register environment or credential-file values for output
rewriting. Accepted model, tool, event, history, failure, and diagnostic content
remains exact even when it contains configured-secret-shaped text. Hosts should
return only the materialization and renewal facts required by the run;
`auth_needed` can coexist with usable material and becomes both bounded model
context and a structured `credential.auth_needed` reconnect card.

The box-global websocket `ttyd` server remains credential-free because one box
may be shared by several sessions. Session-scoped terminal exec and PTY calls do
receive the active generation. A future websocket terminal implementation must
first isolate its server/process by session; pointing the current group-global
server at one session's credential root would be a cross-session leak.

Materialization uses a POSIX `bash` command surface. Base64 decoding is probed
across GNU, macOS, and OpenSSL variants, and every file's decoded byte count is
verified before activation. Pointer updates prefer
`flock(1)` and fall back to an atomic, stale-reaped directory lock so macOS does
not require an extra package. A host targeting a non-POSIX command surface (for
example native Windows without a compatible shell/toolset) must return
`not_applicable` for that attempt.

Connection-backed MCP servers use ordinary native connections for both
model-visible tools and Codemode. Integrating backends provision connections
through the normal connection APIs under the canonical actor, then select the
resulting connection IDs. Personal selections remain bound to the named user
captured by accepted work and are revalidated at provider use.

The former host-specific MCP credential callback and host-provenance connection
refs are retired. Opaque host IDs must not be copied into native connection
references. See [MCP connection cutover](remote-mcp-credentials.md) for account
selection, refresh, and migration behavior.

`runCredentials` has no standalone fallback because ordinary standalone sandbox
credentials come from `{{secret:…}}` references and existing lifecycle hooks. This port does
**not** supply the first-party MCP delegated token: `firstPartyMcpRequestInit` in
`packages/runtime/src/index.ts` self-mints the `ogd_` bearer with
`signDelegatedAccessToken(settings.delegationSecret, ...)`.

An embedded host can narrow a root session with
`CreateSessionRequest.firstPartyMcpPermissions`. Agent-created descendants
inherit the creating session's effective first-party permission set when
`session_create` omits an override; an explicit override must still be a subset
of the creating grant. This preserves a host's capability boundary across the
session tree while top-level omissions continue to use the deployment's normal
standalone worker defaults. The inherited set is frozen on the child at
creation; later deployment-default changes do not rewrite existing sessions.

Model-visible first-party tool selection is a separate field:
`CreateSessionRequest.firstPartyMcpTools`. With an agent configuration it only
refines inside the enabled capabilities: a name owned by a capability that is
off is left out, so a client built against an older capability map keeps
creating sessions when a tool moves under a capability it turns off (an agent's
own `session_create` list is still a 422 `agent_config_conflict`); prefer
`agent.capabilities`. It accepts only names from
`FIRST_PARTY_MCP_TOOL_NAMES`; omission uses the safe default catalog and excludes
connector-wide `social_*`, `slack_bot_*`, `fiken_*`, and `atlassian_*` tools, while explicit `[]` remains
empty. Connector tools require an explicit selection and their independent
connection permission. A child omission snapshots its parent's exact effective
selection. Tool selection never grants a permission, and permissions never
implicitly select a tool. This separation lets a host keep a broad delegated
authorization envelope while exposing only the tools appropriate to one
embedded session.

Resources are unaffected by that selection. File/document/repository
attachments still materialize when `firstPartyMcpTools` is empty or contains
only `set_session_title`; the dedicated `files` and `docs` MCP servers are
selected independently through `tools`. Omitted top-level `tools` policy keeps
Files enabled by default; an explicit list, including `[]`, is exact and can
disable it for embedded products that require a narrower model-visible surface.

### Child execution context

An agent-created child normally needs the same working context as its manager,
even when the two conversations are separate. When the creating grant carries
the worker-signed parent `sessionId`, `createSessionForRequest` treats omitted
`resources` (repositories only), `skills`, `tools`, and `mcpServers` as inheritance from that trusted immediate
parent. The snapshot preserves inline session skills, mixed GitHub, GitLab, and Azure DevOps repository
resources, multiple credential bindings for one provider, selected MCP tool
refs, full per-session MCP policy, connection refs, and static credential
headers. Static header values move only as encrypted database ciphertext and
never enter a response, event, or core plaintext value.

The parent's session attachment keeps its existing overlay precedence if a
deployment or workspace capability with the same server ID was enabled after
the parent was created. Inheritance therefore does not silently switch the
child to a different endpoint merely because workspace configuration changed.

Each field remains independently caller-controlled. Supplying an explicit
array—including `[]`—replaces that field instead of inheriting it. If an explicit
MCP-server replacement makes an inherited strict tool ref invalid, the create
fails validation; replace `tools` in the same request rather than silently
dropping a strict tool. A top-level create has no parent snapshot: omitted
resources, skills, and MCP servers remain empty, while omitted tools continue to receive
workspace-default capability MCP refs. Vault policy, sandbox environments, model selection,
persona instructions, goals, and sandbox placement retain their own existing
resolution rules and are not part of this context snapshot.

There is deliberately no caller-supplied `parentSessionId`. Parent identity
comes only from the signed grant, is loaded inside the same workspace boundary,
and later receives the normal exact-attempt ownership check. Explicitly attaching
or replacing MCP servers still requires `mcp_servers:attach`; omission can copy
the parent's already-authorized servers without granting the child authority to
invent a new endpoint. Header-based credentials are snapshot values, so later
rotations on parent and child are independent. A `connectionRef` remains the
preferred host integration because normal model MCP and Codemode resolve fresh
transport credentials at request time.

### Credential-bearing outbound transport

Canonical sources: `@opengeni/network`, `@opengeni/runtime/mcp-network`, and
[`credentials.md`](credentials.md).

Standalone and embedded runtimes use the same fail-closed network boundary for
MCP and OAuth: one DNS resolution is policy-checked, the actual request is made
through an Undici Agent pinned to that answer, TLS still verifies the URL
hostname, response bodies are bounded, and redirects are handled manually so
each hop is independently validated. `prepareAgentTools` accepts
`mcpFetchImpl` for tests and embedded transport integration, but the injected
fetch remains behind `guardedMcpFetch` and must honor the supplied Undici
`dispatcher`; it is not a bypass for destination policy.

Private integration targets are denied by default. A self-hosted operator may
set `OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS` to exact trusted
hosts, optionally restricted by port; see [private destinations](workspace-integrations.md#trusted-private-network-destinations).
The older `OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS` opens all
private targets and is not needed for this list. Local/test retains its existing
private-network escape. Keep credential resolution outside the
pinned final transport so headers are attached only to the exact request URL
that the broker audience-checks.

### Persistence

Canonical sources: `packages/db/src/database.ts`, `packages/db/src/migrate.ts`, `packages/db/src/provision-roles.ts`, and `dbSearchPath` in `packages/config/src/index.ts`.

Standalone uses `createDb(settings.databaseUrl)` and no search-path override. Embedded hosts can use:

- `runMigrations(adminConnection, targetSchema)` / `migrate(databaseUrl, schema)` to apply the SQL chain under a caller-selected schema.
- `provisionRoles(adminConnection, { targetSchema, rlsStrategy })` for app/Temporal role setup.
- `createDb(databaseUrl, { searchPath, rlsStrategy, userLookup, max })` for postgres-js handles.
- `registerDbBinding(db, { rlsStrategy, userLookup })` for an externally constructed Drizzle handle.

`createDb` and the exported `Database` port use explicit-table builders, not
Drizzle's relational `db.query.<table>` API. Use, for example,
`db.select().from(schema.sessions).where(eq(schema.sessions.id, id))`, importing
tables from `@opengeni/db/schema`. This avoids constructing unused relational
builders for every transaction. An injected schema-configured Drizzle handle
remains compatible; a host can still use relational queries through its original
handle. Transactions, savepoints, prepared statements, and RLS scopes are unchanged.

For `rlsStrategy: "force"`, role provisioning rejects every privilege-bearing
role relationship. PostgreSQL 16+ managed services may retain the automatic
ADMIN-only reverse grant from `opengeni_app` to the non-superuser `CREATEROLE`
principal that created it; Opengeni accepts only the exact non-inheritable,
non-settable, superuser-granted management edge. PostgreSQL 15 and every
uncertain or privilege-bearing edge remain fail-closed.

Dedicated-schema deployments use a search path shaped like `<schema>,opengeni_private,public`; `public` stays last so pgcrypto/pgvector symbols resolve. `rlsStrategy: "force"` is the standalone posture: Opengeni connects as a non-owner role and FORCE RLS applies. `rlsStrategy: "scoped"` is the embedded owner-role posture: the host owns the isolation boundary, but Opengeni still emits the `opengeni.account_id` / `opengeni.workspace_id` GUCs on scoped queries.

### Worker

Canonical sources: `createOpenGeniWorkerService(options)`, `runOpenGeniWorker(options)`,
and the lower-level `createOpenGeniWorker(options)` in `apps/worker/src/index.ts`.

The worker is always a separate durable process for real agent turns. Run one
`control` role and one or more independently scalable `turn` roles. An embedded
host normally uses the full lifecycle wrapper:

```ts
await runOpenGeniWorker({
  role: "control", // use "turn" for the inference fleet
  settings,
  activityDependencies: {
    db: hostScopedDb,
    bus: sharedBrokerBus,
    connectionCredentials: hostCredentialPort,
  },
});
```

`runOpenGeniWorker` installs `SIGTERM`/`SIGINT` drain handlers, exposes `/healthz`,
`/readyz`, and `/metrics`, runs engine-internal maintenance on the control role,
and closes only the Temporal clients/listener it creates. The workflow-wake
dispatcher, Knowledge indexing, site-auth maintenance, the sandbox lease reaper
and its maintenance pass, and the idle and browser checkpoint sweeps run as
work-checked cadences: each tick is one read-only check, and a workflow starts
only when the job's claim could find work, so an idle deployment writes no
Temporal history for them (`opengeni_maintenance_cadence_ticks_total{job,outcome}`
counts idle and started ticks). An idle reaper tick still refreshes the reaper's
read-only gauges in the control worker, and with Modal configured it lists the
provider app first, so a box running without a lease is still swept. It never
closes the injected database or EventBus; the host closes those after the worker
has drained. Pass `shutdownSignals: false` when a host process manager owns
signals, and use `createOpenGeniWorkerService` for explicit `run`, `drain`,
`state`, and `close` control. Set `internalSchedules: "none"` only when another
control worker in the same deployment owns the Opengeni reaper, expired-upload,
workflow-wake, Knowledge indexing and site-auth maintenance cadences. These are
engine maintenance cadences; the
embedding host may continue to own all product-level scheduled-agent behavior.

The published package contains `dist/workflow-bundle.js`, generated by Temporal
from the exact package source during the same build. Installed control workers
load it through `WorkerOptions.workflowBundle`; a missing artifact fails startup.
Hosts must not copy raw workflow TypeScript out of `node_modules`. Source-tree
development keeps using `src/workflows.ts` so the local edit loop remains direct.
`workflowBundle` is an advanced explicit override for release systems that
provide an equivalently version-bound artifact.

Control and turn roles normally run as separate processes and may therefore use
the same configured HTTP port. A host constructing both roles inside one process
must disable one package listener with `http: false` and expose equivalent
lifecycle endpoints itself, or provide distinct per-process settings/ports.

`ActivityDependencies` can inject `settings`, `db`, `bus`, `runtime`,
`objectStorage`, `documentServices`, `observability`, workflow signalers,
`entitlements`, and `connectionCredentials`. The lifecycle API requires the
host-owned `db` and broker-backed `bus` so readiness and resource ownership are
unambiguous; the lower-level factory retains standalone defaults.

### Temporal transport

Canonical source: `temporalConnectionOptions(settings)` in
`packages/config/src/index.ts`. The API workflow client, worker native
connection, workflow signaler, and engine schedule clients all use this one
policy.

`OPENGENI_TEMPORAL_HOST`, `OPENGENI_TEMPORAL_NAMESPACE`, and
`OPENGENI_TEMPORAL_TASK_QUEUE` select the endpoint and logical queues. Set
`OPENGENI_TEMPORAL_API_KEY` for Temporal Cloud; an API key enables TLS
automatically. Set `OPENGENI_TEMPORAL_TLS_ENABLED=true` for server-auth TLS
without an API key. Custom deployments may additionally provide
`OPENGENI_TEMPORAL_TLS_SERVER_NAME`, a base64 root CA through
`OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64`, or the paired base64 mTLS
certificate/private-key variables. Any custom TLS material also enables TLS,
and an incomplete or malformed pair fails startup before a client connects.

These are deployment credentials, not host-user integration credentials. Keep
the API key and private key in the runtime secret consumed by both API and
worker processes; do not route them through `ConnectionCredentialsPort` or
write them into a sandbox.

### Durable host event and usage export

Canonical sources: the `HostEventSink` / `HostUsageSink` contracts in
`packages/contracts/src/index.ts`, the host-export repository API in
`packages/db/src/host-exports.ts`, migrations `0097_host_export_outbox.sql` and
`0103_host_export_root_session.sql`, the immutable maintenance backfill in
`0104_host_export_root_session_backfill.sql`, the forward-only validation and
registration repair in `0107_host_export_lineage_contract.sql`, and
`createHostExportPump(options)` in `apps/worker/src/host-export-pump.ts`.

Accepted `user.message` events intentionally have no direct turn ID. Migration
`0460_host_export_message_attribution.sql` derives export initiator and origin
from the exact same-account/workspace/session turn whose `trigger_event_id`
references the message, after the accepting transaction commits its turn. It
never derives sender authority from payload fields or the session creator.
An unbound event stays unattributed. The event's own turn ID and the existing
immutable export rows/checkpoints are unchanged; downstream historical
attribution repair is a separate operator action. Analytics consumers must expose
unattributed coverage instead of equating missing identity with zero messages.

Migration `0533_turn_surface_analytics.sql` adds three content-free analytics
fields next to `origin`, each from a fixed list defined in
`packages/contracts/src/product-analytics.ts`: `surface` (the attributed turn's
entry surface, see [`run-lifecycle.md`](run-lifecycle.md)), `modelProvider` (the
provider family from the turn's accepted execution policy; operator-configured
registry providers export as `registry`), and, on `agent.toolCall.created` only,
`toolFamily` (an Opengeni first-party tool name, `integration:<reviewed domain>`,
or `custom`, so a tenant's own MCP host never leaves the database). The worker
stamps `toolFamily` on the event payload and the export trigger checks the wire
format again, exporting NULL for anything malformed. Usage facts carry `surface`
and `modelProvider` from their turn. The published claim function and its
root/codec sidecar keep their signatures: SQL consumers read the new columns
through `opengeni_host_export.host_export_claim_analytics_sidecars(kind,
consumer, lease)` in the same transaction as the claim, and `createHostExportPump`
sinks receive them on each `HostEventExport` / `HostUsageExport`. The fields are
optional on the wire; rows enqueued before the migration export them as null.
Migration `1748_turn_failure_analytics_sidecars.sql` adds
`opengeni_host_export.host_export_claim_failure_sidecars(kind, consumer, lease)`
on the same pattern: one row per leased cursor with `failure_code`,
`failure_origin` and `failure_recovery`, non-null only on `turn.failed` rows and
only when the payload's `code`, `failureOrigin` and `recoveryHint` match their
fixed formats (see [`goals.md`](goals.md)); migration 2055 adds
`customer_tool_server` to the origins it exports. Pump sinks already receive
these fields in the `turn.failed` payload.


An embedded host can project Opengeni's bounded durable session events and exact usage facts into
its own business store without polling tenant routes or treating NATS as a durable log. This surface
is optional. With no registered consumer, both export gates default to false and source transactions
write zero outbox rows, preserving standalone behavior. First-consumer registration and deferred
source capture lock the same configuration row, so their commit order is the enable boundary: a
source transaction ordered after registration cannot observe the old disabled state and skip export.

Provision the projection identity **after the first migration run**. It is deliberately not the
normal `opengeni_app` role: an exporter reads a cross-workspace stream, while the app role is
tenant-scoped. Provisioning grants the current API and registers same-owner default privileges;
shipped migrations also preserve existing exporter ACLs when adding an export function, so the
standard migration-only upgrade job does not strand a live exporter. Re-run provisioning if a
different database principal owns later custom functions. One Opengeni installation per database
is supported: dedicated data schemas do not make the shared private/export function schemas
multi-installation-safe.

```ts
await provisionRoles(adminDatabaseUrl, {
  targetSchema: "opengeni",
  rlsStrategy: "force",
  appPassword,
  hostExportRole: "opengeni_host_exporter",
  hostExportPassword,
});

const exporter = createDb(hostExportDatabaseUrl, { max: 2 });
const pump = createHostExportPump({
  db: exporter.db,
  eventSink: {
    consumerId: "host-business-events",
    deliverEvents: async (batch) => hostStore.applyEvents(batch),
  },
  usageSink: {
    consumerId: "host-business-usage",
    deliverUsage: async (batch) => hostStore.applyUsage(batch),
  },
});
await pump.start();
```

The exporter role receives `USAGE` and function `EXECUTE` on the isolated
`opengeni_host_export` schema and no table privileges. The normal app role cannot register, claim,
rewind, prune, or inspect a host consumer. Each sink has a named checkpoint and one renewable batch
lease. Cursors are decimal strings so they remain exact past JavaScript's safe-integer range.

Delivery is **at least once**. If a process dies after the sink commits but before Opengeni advances
the checkpoint, the identical idempotency keys are delivered again. A sink must transactionally
deduplicate those keys. Session ordering is authoritative by `event.sequence`; cursor order is
stable across sessions but deliberately not claimed to be causal. High-volume raw delta event types
are excluded from the host stream; their completed semantic events remain. Event types are bounded
but forward-tolerant so an older consumer can carry a newer writer's event during a rolling upgrade.
Canonical session events remain lossless. When one payload exceeds the bounded host wire, the
outbox carries a content-free truncation receipt keyed to the canonical event instead of blocking
the source transaction or copying an unbounded payload into the host stream.
Each session-bound event and usage fact also carries the immutable lineage `rootSessionId` captured
with the outbox row in the source transaction. A host can therefore retain the immediate child id
for audit while attributing usage or host-owned business signals to one root binding. Only a
sessionless fact has a `null` root. The rolling schema contract rejects a session-bound null and
fails validation on unexpected drift for explicit operator disposition; neither migrations nor
consumers guess lineage from mutable current data. Published migration `0104` remains an immutable
maintenance-class history entry: its legacy backfill used then-current session ancestry and cannot
universally prove source-transaction provenance. Forward migration `0107` never rewrites that
history or outbox data. It rejects a session-bound row that predates the `0103` ledger boundary (even
when `0104` populated a non-null root) until an operator performs a separate evidence-backed
maintenance disposition, while installations with no suspect population can apply `0107` through
the bounded rolling path. Child lifecycle remains child lifecycle—the root id is attribution
context, not permission to settle a root run.
Execution IDs on usage rows are validated soft references: deletion never rewrites the frozen fact.
A model call can still settle after its chat was deleted (a fenced attempt, or one that outlived its
stopped turn). Deleting a chat records the sessions it removed, with their root and audience (owner
and Site viewer) but no content, in `deleted_sessions`, and their turns, with the funding origin and
initiating person each was admitted with, in `deleted_session_turns`. Such usage still names its
session: the usage trigger accepts a session the workspace deleted and a turn recorded with it, keeps
the attempt id as given, and refuses any other unknown session or turn as before. Its charge is billed
under the recorded turn's origin and initiator, those rows stay visible to the deleted chat's
audience, and host export takes the root recorded at deletion. A deleted session's id is retired:
creating a session with that id is refused like an id in use.
The usage trigger locks the workspace before the session, turn, and attempt, matching lifecycle
writers. Rolling migration 0541 repairs this ordering without changing validation or retained facts.
Usage field limits are enforced only when the optional usage export is enabled; an unrepresentable
new fact fails its source transaction instead of committing a poison export row, while standalone
mode retains its prior input behavior.

Transient sink failures release the lease with exponential backoff and eventually block the named
consumer visibly instead of dropping rows. `resumeHostExportConsumer` is explicit. A genuinely
poisonous head record can be moved with `deadLetterHostExportHead`; only the exact leased head can be
disposed, so a bad record cannot skip an unseen prefix. Schema failures are counted and block like
sink failures; `HostExportPayloadError` reports the bounded head cursor needed for an explicit
operator disposition without copying its payload into logs. `rewindHostExportConsumer` rejects
pruned or future cursors. The pump runs bounded retention housekeeping after successful checkpoints;
`pruneHostExportOutbox` deletes only below every named consumer checkpoint and keeps the configured
grace window available for replay. A disabled consumer deliberately keeps that retention floor;
after quiescing it, `retireHostExportConsumer` (or `pump.retire(kind)` after `pump.stop()`) permanently
removes the checkpoint so the remaining consumers can advance retention. Re-registering a retired
name starts at the then-retained floor, not its former checkpoint; calling `pump.start()` again after
`pump.retire(kind)` performs exactly that explicit re-registration.

`pump.stop()` only drains the current sink call and stops polling; it intentionally keeps capture
enabled across deploy restarts. `pump.disable(kind)` retains that consumer and its checkpoint (so it
continues to hold the pruning floor); when it disables the last consumer of a kind, capture stops and
events in that interval are deliberately not recoverable. Normal deploys must use `stop()`, not
`disable()`.

#### Product lifecycle facts

Canonical sources: `PRODUCT_LIFECYCLE_FACT_ATTRIBUTES` in
`packages/contracts/src/product-lifecycle-facts.ts`, the `HostLifecycleFactExport` contract in
`packages/contracts/src/index.ts`, and migrations `0532_product_lifecycle_fact_export.sql` and
`0565_usage_analytics_presence_and_facts.sql`.

A third export kind, `lifecycle_fact`, carries one content-free fact per person-level product
milestone, so a host can answer who signed up, verified, signed in, set up an organization, and
adopted which features without reading tenant data. Register it like the other kinds, either with
`registerHostExportConsumer(db, { kind: "lifecycle_fact", consumerId })` or with a
`lifecycleSink: { consumerId, deliverLifecycleFacts }` on `createHostExportPump`. Capture is off
until the first lifecycle consumer registers.

| Fact | Attribute (fixed list) | Captured when |
|---|---|---|
| `auth.sign_up` | method: `email`, `google`, `github`, `other` | a managed account gets its first sign-in method |
| `auth.email_verified` | none | the email is verified by link, or a social provider verified it at creation |
| `auth.sign_in` | method of that session | a live sign-in session is created (discarded session-set provider sessions are not) |
| `organization.setup` | `created`, `additional` | self-service setup or an additional organization commits |
| `model.connected` | `codex`, `supergrok`, `vercel_gateway`, `openrouter`, `anthropic`, `claude_subscription` | a subscription account or organization model provider is connected |
| `credits.purchased` | none | a credit top-up payment is granted |
| `credits.granted` | grant class: `signup_trial`, `coupon`, `manual`, `other` | a positive `grant` or `manual_credit_grant` ledger row is written (trial: verified-signup trial; coupon: fully discounted Stripe checkout; manual: operator grant) |
| `connection.created` | provider class, for example `slack`, `github`, `google`, `other` | an integration connection is created |
| `connection.revoked` | provider class, the same list as `connection.created` | a connection becomes `revoked`, or a live connection is deleted |
| `scheduled_task.created` | none | a scheduled task is created |
| `skill.installed` | none | a catalog Skill is installed into a workspace |
| `slack.user_linked` | none | a Slack user is linked to an Opengeni user |
| `machine.enrolled` | none | a new Connected Machine is enrolled |
| `member.joined` | none | a person becomes an active member of an organization that already had one |
| `user.active` | none | a managed person is active in an authenticated browser session on a new UTC day (at most one per person per day; no organization) |

Row triggers on the source tables write each fact in the same transaction as the product change,
so every writer path is covered and a rolled-back change leaves no fact. A capture error rolls back
only the fact and raises a database warning; it never fails the product change. A self-service
setup that fails writes nothing durable, so failed setups stay a count in
`opengeni_organization_setup_total{outcome="failed"}` rather than a per-person fact.

Facts are deliberately minimal. `fact.subjectId` is present only for opaque `user:` and `api_key:`
subjects; every other subject (services, embedded-host identities) is reduced to `subjectKind`. Sign-up,
verification and sign-in facts carry no organization (`accountId: null`), because a person can
belong to several. No name, email, IP address, user agent, provider domain, credential, amount, or
free text is exported: a connection to a domain outside the fixed provider list is exported as
`other`. Fact ids are deterministic, so a re-captured fact has the same `idempotencyKey`. Retention
of delivered facts belongs to the sink; the outbox keeps only undelivered and recently acknowledged
rows, like the other kinds.

`user.active` comes from server-side presence. A person counts as active when an API request from
a canonical managed browser session carries `x-opengeni-user-activity: active`, which the web
console sends only while its tab is visible and the person loaded, focused or interacted with it
within the last 5 minutes (`OPENGENI_USER_ACTIVITY_*` in `packages/contracts/src/product-analytics.ts`).
An idle open tab, background polling, and event streams (including their periodic
reauthorization) never count; each request counts at most once. The API records presence in
`opengeni_private.user_activity_presence`, at most once per person per minute per process and
batched off the request path, and the first activity of each UTC day writes the fact. Count
DAU/WAU/MAU at the sink as distinct `fact.subjectId` per day/week/month. API keys, services,
agents and embedded hosts never produce it.

Grant classes for `credits.granted`: `signup_trial` is the verified-signup trial grant
(`source_type = 'verified_signup_trial'`); `coupon` is a fully discounted Stripe checkout
(`source_type = 'stripe_checkout_coupon'`); `manual` is an operator grant, which the ops
manual-credit-grant workflow writes as `type = 'manual_credit_grant'` with
`source_type = 'operator_adjustment'`; anything else is `other`.

Capture starts when the first lifecycle consumer registers, so earlier product history is missing
until an operator runs the one-time backfill once a consumer is registered:

```bash
OPENGENI_MIGRATIONS_DATABASE_URL=<migration owner URL> bun run db:backfill-lifecycle-facts
# optionally limit sources and batch size:
#   bun run db:backfill-lifecycle-facts auth.sign_up member.joined --batch-size=200
```

It calls `opengeni_private.backfill_product_lifecycle_facts(source, batch)` until every source
reports completion; the function refuses any login other than the migration owner (or a member of
it). Do not run it while a deploy or migration is in progress. The first call for a source reads
its source tables once into a private queue, taking only ACCESS SHARE locks: FORCE RLS stays on,
and the owner reads through SELECT-only `lifecycle_backfill_read` policies (one short migration per
source table, 0568 to 0581, each with a 1 second lock timeout and safe to rerun) that open only
while a capability row bound to that exact backend transaction exists. Restrictive SELECT policies
on those tables admit the same capability. If any of them is missing, for example because a later
migration recreated a restrictive policy without it, the backfill refuses to read that source
instead of completing with zero rows. Every later call is its own short transaction that enqueues
one primary-key page of the queue, so total work is linear and no source table is altered or
locked against writers. The runner sets a statement timeout on every call (default `15min`,
`--statement-timeout=30min` to change it); a timed-out call rolls back and a rerun starts that
source's read again. Backfilled facts keep the original source timestamp as `occurredAt` and reuse
the live trigger's deterministic fact id, so an overlap with live capture or a repeated run never
produces a second fact, and a completed source is a durable no-op
(`opengeni_private.product_lifecycle_backfill_progress`). Limits: sign-ins only exist for sessions
that are still stored; email-password verification time is approximated by the account's last
update; `user.active` history is approximated from the UTC days on which a stored browser session
was created or refreshed; `connection.revoked` covers connections still stored as revoked (deleted
connections are gone). Both new kinds only backfill rows older than the moment their live capture
began: migration 0565, or the first lifecycle consumer registration when that came later.

Facts are written only by the owner's capture trigger function, which ignores any table outside
the deployment's own schemas (so a runtime role cannot attach it to a temporary table), and by the
owner-only backfill; there is no separately callable writer. Runtime roles still hold EXECUTE on
`capture_product_lifecycle_fact()`, `observe_credit_grant()` and
`backfill_product_lifecycle_facts(text, integer)` because the runtime posture of pre-0565 binaries
requires EXECUTE on every private routine. Binaries from this release list them as owner-internal,
so once no older binary can run, a follow-up migration should revoke runtime EXECUTE on those
three routines.

### EventBus

Canonical sources: `EventBus` / `createNatsEventBus` in `packages/events/src/index.ts`, SSE in `apps/api/src/http/sse.ts`.

API and worker must share the same broker-backed EventBus binding. The production implementation is `createNatsEventBus(natsUrl, auth?)`; it handles session fanout, selfhosted request/reply, and agent events over one managed NATS connection. Postgres remains the durable event log, but live SSE depends on worker publishes reaching API subscribers cross-process.

Every supported binding must expose `sessionEventDurableFanout` version 1. Its `subscribeRecovery` callback fires with a monotonically increasing generation only after the local subscriber transport and subscriptions have recovered. Session SSE coalesces that signal into its serialized Postgres reconciliation tail, so messages accepted by the broker while this API instance was disconnected cannot strand an already-open client. The worker refuses to start or become ready without this capability, the API reports failed readiness and refuses a session SSE stream without it, and durable title fanout checks it before claiming an outbox row.

`subscribe` and `subscribeWorkspaceControl` accept an optional `{ onTerminated }`. A binding whose transport subscription can end while the consumer still holds it (for example a broker permissions violation) must call it once so session and workspace-control SSE fail retryably and the client reconnects and replays from Postgres, instead of receiving heartbeats and nothing else. A binding that never ends a held subscription may ignore it. The NATS binding also resubscribes its process-lifetime responders (auth callout, Codemode requests, agent-event ingestion) with bounded backoff and counts every unexpected end in `opengeni_nats_subscription_terminations_total{kind,recovery}`.

`publishConfirmed` remains optional for embedded brokers. When absent, the required `publish()` promise is the durable outbox acknowledgement and must resolve only after broker acceptance; failures must reject. This publish-only compatibility is supported only together with `sessionEventDurableFanout` v1. A formerly conforming custom bus that cannot notify subscriber recovery is intentionally no longer supported: add the capability before rolling this application version, rather than acknowledging publications that an API subscriber may have missed.

Do not replace this with an in-memory bus in an embedded deployment. In-memory fanout only reaches subscribers in the same process and would make worker -> API live SSE silently disappear; clients would only recover on replay/gap backfill.

For embedded UIs that page historical timelines, prefer `GET .../events?compact=1` (or SDK `listEvents(..., { compact: true })`) for windowed replay. It coalesces consecutive delta fragments in the page while preserving first-member `sequence`; use `payload.coalescedUntil` as the resume cursor for the live SSE stream. Streaming/gap backfill should keep using raw sequence replay.

## Host-owned product UI

Embedding does not require the host to copy its product model into Opengeni.
The host may keep its own session header, repository/integration picker,
sharing controls, linked entities, billing presentation, and domain-specific
tabs while composing Opengeni's session hooks and workbench surfaces below
them.

`@opengeni/react/session` is the headless composition boundary. Its baseline
`SessionClientLike` covers session events, composer, queue, control, and
approvals. Hooks outside that baseline export exact structural refinements:
`SessionReadClientLike`, `GoalClientLike`, `SessionLineageClientLike`, and
`FileAttachmentClientLike`. A host proxy therefore implements only the methods
used by the mounted hooks; it does not stub workspace administration, billing,
sandbox environment, connected-machine, or unrelated workbench APIs.

Meeting recording embeds the same way: `@opengeni/sdk/recordings` gives a
headless, local-first recorder and uploader, and `@opengeni/react/recordings`
gives capture, list, transcript and speaker hooks over an explicit
`recordings` client when the host proxies the API. See
[`recordings.md`](recordings.md#embedding).

Generated-image timeline rows carry a compact permanent artifact receipt. A
host using the styled `MessageTimeline` can pass `loadRetainedArtifact`; the
stock web implementation calls the SDK's
`createRetainedArtifactDownloadUrl`, preserving the host's authenticated
workspace boundary while avoiding a full browser byte copy. A custom timeline
may instead call `downloadRetainedArtifact`, which verifies bounded ranges and
SHA-256. See [`image-generation.md`](image-generation.md).

Editable Office artifacts are likewise package-owned rather than web-owned.
The SDK exposes the durable artifact API and live protocol; React composes the
same editor used by the stock console. Agent tools and Codemode mutate that
same authorized head, and a persisted session association drives the Artifacts
dock. Import consumes a trusted ready workspace-file id; export returns a
verified workspace-file id. A host never receives a bucket, object key, signed
snapshot URL, or mutable kernel state. See
[`artifact-collaboration.md`](artifact-collaboration.md) and
[`artifact-engine.md`](artifact-engine.md).

Repository selection is also host-composable. `CreateSessionRequest.resources`
accepts the canonical provider-qualified `ResourceRef[]`, including several
providers, repositories, and credential bindings in one session. The stock web
picker is currently GitHub-oriented, but that is a stock-client limitation—not
an engine, API, or embedding restriction. Embedded hosts can retain their own
provider catalog and picker and submit the canonical resources once at launch.
Opengeni then owns their runtime materialization and credential routing; the host
does not maintain a synchronized repository model.

The styled workbench is independently filterable. Hosts can mount Changes,
Files, and Terminal while omitting Desktop, or render a completely custom
timeline/composer from the session-only hooks and pure projection. Product
metadata should remain in host slots/components rather than being added to
Opengeni contracts solely for one embedding.

`FileBrowser.isNodeVisible`, `SandboxFiles.isNodeVisible`, and
`SandboxWorkspace.isFileNodeVisible` provide a presentation-only file filter.
The default shows every node. A hidden directory hides its complete subtree;
selection and reveal requests for hidden paths are ignored. The predicate does
not grant or revoke filesystem authority. For example, a host can hide only
root dotfiles while preserving nested project dotfiles:

```tsx
<SandboxWorkspace
  {...props}
  isFileNodeVisible={(node, { depth }) => !(depth === 0 && node.name.startsWith("."))}
/>
```

## Trust model

The embed boundary has a deliberate split of authority. Getting this wrong in
either direction creates real vulnerabilities (too little host gating) or
pointless coupling (host ownership of engine internals), so it is a contract:

**The host owns the perimeter and external identity.**

- Every request reaching the mounted api-router has already passed the HOST's
  authentication. Opengeni's own checks (delegated tokens, API keys) are the
  second gate, not the first — an embedded deployment must never be reachable
  except through the host's front door.
- The host decides which of its principals maps to which Opengeni
  account/workspace, and mints `ogd_` delegated tokens (with the deployment's
  delegation secret) to act as them. Admission policy that depends on the
  host's business state (plans, quotas, feature gates) enters through the
  entitlements port on the worker side.

**The engine owns its internal plumbing tokens.**

- First-party MCP delegated tokens, stream tokens, and NATS credentials are
  self-minted by the engine with its own secrets. They never leave the engine's
  trust domain (the host's process and infrastructure), so routing them through
  a host token issuer would add coupling without adding security. Do not expect
  a port for these; there isn't one on purpose.
- Corollary for hosts: protect the engine's secrets (delegation secret,
  encryption keys) exactly like your own signing keys — inside the engine's
  trust domain they are root authority.

**API-side admission is local by design.** The API validates structure,
permissions, and workspace scoping; host-specific admission (may this tenant
run another turn?) is enforced where the work actually starts — the worker's
entitlements port. A request can therefore be _accepted_ by the API and still
be _declined_ at run admission; hosts that want earlier rejection should gate
at their own perimeter, which they control.
