# Agent session authority

A live agent attempt may read, message, and control other sessions in the same
workspace when the caller's outbound `agentAccess` scope allows it. Parent/child
lineage is never an access deny. First-party session tools (`sessions_list`,
`session_get`, `session_events`, `session_wait`, `session_steer`, `session_set_model`,
pause/resume/cancel) are the capability surface; the access scope below is the
lock, and unprompted hijack inside an allowed scope is an instruction problem. `session_wait` authorizes
every watched target exactly as `session_events` does (`session.events.read`)
before it subscribes to live fanout; the caller's own session is always an
allowed self target. Slack-private sessions stay same-root for agents, and
`user_private` still requires the initiating human as owner — this is not a new
impersonation path.

This policy applies only to authenticated `agent_attempt` callers. Human and
service callers continue through their existing workspace, private-session, and
optional embedding-host authorization rules.

A session with full access (see [MCP surfaces](mcp-surfaces.md)) also reaches
chats in the granting person's other workspaces through the same session tools
with `workspaceId`. Those calls are not agent-scope calls: they run in that
workspace as the person, under their live permissions, exactly as
`admin_action_call` does. Only turns that person caused carry it; in a turn
another member caused in the same shared chat, the session tools behave as if
the session had no full access.

A private parent can create a same-owner private child from a live internal-update
attempt as well as a human-message attempt. Internal updates keep their service
audit attribution; they do not become human requests. The private-child database
capability separately verifies the accepted turn's causal human against the
parent's active owner and checks the exact parent, turn, attempt, generation and
interruption state. A service label alone grants no private-child authority.

Browser and desktop inventories apply `session.read` authorization to the chat
that created each resource, for humans, services, API keys and agent attempts.
This matches direct resource reads. A later observing/using association does not
grant visibility through a different chat; missing or ambiguous creation
associations are omitted. Authorization outages fail the list request rather
than returning an apparently complete partial inventory.

`session_get({})` resolves only the session in the authenticated exact agent
attempt claims, then performs the same live-attempt and target authorization as
an explicit ID. A child reads itself, never its parent or root. Sessionless,
human, and operator callers must provide `sessionId`; session-like metadata on
a non-agent grant is not a current-agent context. Explicit IDs retain ordinary
private-session and host restrictions. Both compact and full projections remain
bounded; self reads inspect state, not conversation history. REST/SDK session
reads still require explicit IDs. Attempt catalogs and their generated Codemode
declarations derive the optional field from the first-party MCP schema; an
already-frozen catalog does not change in place.

`session_set_model` requires `sessions:control` and `session.model.write` target
authorization, then rechecks the exact calling attempt under the write lock.
It changes only future model/reasoning defaults, with a durable idempotent receipt.
It never resumes or wakes the target, changes accepted work, or widens the
Codemode SDK proxy. Full `session_get` includes canonical reasoning and latency
alongside the effective model; metadata is not their authority.

## Agent access scope

Every session carries frozen `agentAccess` (`session`, `user`, or
`workspace`; default `workspace`) and a server-derived canonical
`scopeSubjectId`. Native or `asUser` authority establishes that identity;
request bodies cannot supply it or the retired `endUser` label. Children inherit
identity and omitted scope, and may narrow access (`workspace` > `user` >
`session`) but never widen it.

For authenticated `agent_attempt` callers:

- Own-tree access remains subject to ordinary permissions, private-session,
  Slack-private, and optional host checks.
- Outside that tree, a `session` caller cannot reach another task.
- A `user` caller requires the same non-null canonical scope subject.
- A `workspace` caller may reach any otherwise authorized workspace task.
- The target's `agentAccess` never restricts inbound access.

The same predicate filters REST/MCP lists, topology, and Slack discovery through
`SessionAuthorizationListScope.agentAccessViewer`. Human visibility is separate:
private-session ownership and ordinary authorization still apply.

Memory selection is `workspace`, `user`, or `off`. User Memory uses the verified
active-turn user. Children may only narrow the selection. New `session` Memory
requests are rejected; stored historical selectors hydrate as `off`, without
deleting records or making private data workspace-visible. Existing task notes
serve tree-local coordination. The MCP `session_create` tool accepts Memory
selection; access and canonical identity are inherited from trusted authority.

## Relationship policy

The server reconstructs the exact live caller attempt. Caller-supplied lineage
is never accepted. After that, the agent access scope, Slack-private, and
`user_private` owner checks still run. An optional embedding-host `SessionAuthorizationPort` may narrow the
result; it cannot grant a private session Opengeni already denied, and it cannot
widen a cross-session projection from exact-target to whole-root.

| Target relative to caller | Read | Message (`session.append`) | Mutate/control |
| --- | --- | --- | --- |
| Self | Yes | Yes | Session-local operations; an agent cannot Steer itself; tool approvals are never agent-decidable |
| Immediate child, parent, sibling, or skipped generation in the caller's own root tree | Yes, subject to private/host checks | Yes, subject to private/host checks | Yes, subject to ordinary permissions and private/host checks |
| Unrelated root, caller `agentAccess: "workspace"` | Yes, subject to private/host checks | Yes, subject to private/host checks | Yes, subject to ordinary permissions and private/host checks |
| Unrelated root, caller `agentAccess: "user"` with the same canonical scope subject | Yes | Yes | Yes, subject to ordinary permissions |
| Unrelated root where caller is `agentAccess: "session"`, or `"user"` with a different or missing scope subject | No | No | No |
| Slack-private session outside the caller's root | No | No | No |
| `user_private` session whose owner is not the initiating human | No | No | No |

Goal tools remain self-only. Compact `sessions_list` discovery still requires a
live attempt.

Related-work matching does not widen this table. Opengeni resolves the exact
caller and optional host list scope before applying lifecycle/root/parent/
recency filters, matching titles, active goals, or typed work claims, counting
results, or expanding authorized ancestors. A claim is non-exclusive advisory
evidence and grants no read, message, or control authority. The projection's
literal `advisoryOnly` and `noAdditionalAccess` fields are part of the wire
contract; no match automatically Steers, pauses, cancels, reassigns, or messages
a session. See [`work-discovery.md`](work-discovery.md).

Structured human input versus tool approvals: a live attempt holding
`sessions:control` may answer (or skip, when allowed) another session's
pending structured human-input request through `session_human_input_respond`
(`session.human_input.write`); the answer is recorded as
`respondedBy: agent_attempt:<attemptId>` and resumes that session's blocked
turn exactly like a human answer. The first accepted answer wins; an agent
whose answer arrives after another one gets `outcome: "unchanged"` with
`facts.alreadyAnswered: true` and `facts.answeredBy`, and its answer is not
used. A pending tool approval
(`session.approval.write`) is denied to every agent attempt on every surface,
including a child the caller spawned, and an embedding-host port cannot widen
that. A person may approve only calls that run on a workspace login or on
their own login: approving a call on someone else's personal (Only me) login
is refused for everyone but its owner (see
[`remote-mcp-credentials.md`](remote-mcp-credentials.md#where-your-own-logins-work)).
The parent learns that a child is blocked through the
`child_requires_action` notice (see
[`durable-agent-inputs.md`](durable-agent-inputs.md)). Production sessions stay `workspace_shared` until visibility
lifecycle is wired; that separate tenancy activation must keep intersecting
these private/host checks rather than replacing them.

Cross-session projections use exact-target mode so a peer read does not receive
parent- or descendant-derived metadata for other sessions.

## Enforcement and composition

`requireSessionAuthorization` in `@opengeni/core` owns the mandatory preflight
check for HTTP, streams, first-party MCP, Codemode, and shared core session
commands. The transactional Agent Message, Steer, Pause, Resume, and Cancel
seam repeats live-attempt, interruption, self-steer, and goal-self fences under
the canonical session and attempt locks. Both validate the exact current attempt
before addressing the target. An optional embedding-host `SessionAuthorizationPort`
runs only after the preflight check and may narrow the result; it cannot widen
private-session access.

Agent-facing Pause guidance names its recursive workstream scope: pausing an
ancestor interrupts the caller too, so it must not be used merely to coordinate
concurrent edits. This is guidance for the existing control semantics, not a new
exception for agent descendants. Message acceptance and queued/updated session
projections do not prove execution. Agents supervising authorized work must
retain the accepted update/turn identity and consumed event cursors. For an
agent message, `session_events` with `view=debug`,
`includeTypes=["system.update.delivered"]`, and `payloadMode=full` exposes the
receipt: match `resource.id` in `payload.updateIds`, then follow its `turnId`
to the relevant result. An unrelated in-flight turn completing is not proof
that the new input was consumed. Inspect blockers instead of duplicating
unconsumed messages. Explicit human pauses and approvals remain authoritative.

Authority never widens down a tree or through a side door:

- `resolveFirstPartyMcpToolsForCreate` rejects a child `firstPartyMcpTools`
  request outside the parent's effective selection, exactly as
  `firstPartyMcpPermissions` were already fenced.
- `PUT /sessions/:id/tool-policy` from an agent attempt may only narrow a
  parentless session's current tools and selection; humans and API keys keep
  the ability to widen a top-level session.
- A scheduled task created by an agent freezes the creating session's effective
  tools, permissions, and `{ agentAccess, endUser, memoryScope }` as its creator
  policy (`packages/core/src/domain/scheduled-tasks/`, migration 0428), and
  every session it generates uses that policy instead of deployment defaults.
  Only the task owner's signed-in access refresh re-freezes its tools and
  permissions, within that person's own grants; no agent can call it
  ([`scheduled-task-access.md`](scheduled-task-access.md)).
- The Codemode SDK proxy (`/v1/workspaces/:workspaceId/codemode/sdk/*`) mints
  its agent token from the session's permissions intersected with the
  permissions the session's selected first-party tools require. The agent's
  own SDK requests keep a workspace prefix boundary (`siteHostWorkspacePath`)
  under that ceiling, and the configured tool families narrow it further.
- Site code is held to the `SITE_OPERATIONS` allowlist
  (`packages/contracts/src/site-operations.ts`, method plus exact path shape):
  `siteSessionPath` enforces it in the console bridge, the in-Site SDK and a
  Codemode preview, and `apps/api/src/site-frame-guard.ts` enforces it again
  for every request a host marks as a Site frame. A frame lists only its own
  Site's sessions and may read, send, steer or control only sessions its own
  Site (or, without a published Site, its own mounted frame) started; anything
  else is a 404. Sessions, turns and schedules started from a Site record
  which Site (`_opengeniSiteOrigin`). This provenance does not narrow agent
  permissions: Site and console turns use the same native authority, approval
  and tool checks. Private console Sites can also reach exact existing chats
  through owner grants; the page never grants itself access.
- A session-scoped grant without a signed `firstPartyMcpTools` claim registers
  no first-party tools.

`test/session-agent-access-contract-surface.test.ts` pins every
`/sessions/:sessionId` route and every target-session MCP tool to the seam;
adding a session-read entry point requires updating that allowlist deliberately.

The non-bypassable operational prompt tells the agent to use session tools for
user-requested session management, and to spawn a child worker for a subtask
rather than hijacking an unrelated existing session. The prompt does not widen
authority; the relationship policy above remains the enforcement boundary. A
leaf turn without those tools continues the work itself.

Canonical implementation: `packages/runtime/src/operational-instructions.ts`
(legacy sessions), `packages/runtime/src/agent-instructions/modules/subagents.ts`
(sessions with an agent configuration and the subagents capability),
`packages/core/src/session-authorization.ts`,
`packages/db/src/session-control.ts`, `packages/db/src/sessions/list-filters.ts`,
`apps/api/src/routes/sessions/`, and `apps/api/src/mcp/`.

## When the person a turn works for has left

A chat can go on after the person it works for was removed from the workspace,
suspended, or revoked from the organization: a goal continues, or a child
reports. The turn keeps naming that person for history, billing and
subscriptions, but they
[hold nothing here any more](organization-tenancy.md#what-a-turn-may-do-for-its-person),
so the API and its tools (files, Knowledge, schedules, starting or using other
chats) refuse every call, shared things included, and say that somebody with
access must send a message in the chat to continue; `goal_complete`, `goal_pause` and `wait_for_input`
still work. The rest of the turn goes on, and nothing in it holds the person's
private things. The readers of private things keep this rule by themselves, also
below the permission check:

- Their personal Skills are not in the Skill index, and `skill_read`,
  `skill_search` and `skill_checkout` don't find them.
- Their [personal instructions](workspace-instruction-policies.md) are left out.
- In a chat that learns for them, no Knowledge is read or written. A chat that
  learns for the workspace holds only its shared Knowledge.
- Their Only me schedules, with the prompt, Sites, agents and event sources, and
  their own sidebar, read as if they didn't exist: in lists, details, a chat's
  facts and by name. Only me documents, spreadsheets and presentations don't open
  either. What the turn still makes belongs to the person, and is Only me where
  it would have been.
- A repository can't be watched through their own GitHub connection, and their
  own event sources can't be added.
- Their Only me files are neither listed nor opened by id. Files already in the
  chat stay readable there, and files the chat still makes stay private to them.
- A host or [credential provider](workspace-integrations.md) that gives the turn
  credentials isn't told who they were, so it can't give their own. Workspace
  credentials still work.
- None of their personal documents are admitted to the turn.
- MCP servers aren't told who they were either (`_meta.opengeni`), from the next
  turn on.

Nothing already sent to the model changes, nothing is deleted, and everything
applies again once the person is back.

Only work that is left goes on this way: a goal, a child's result or a
compaction. New direction in their name does not. After a removal from only the
workspace, a message of theirs that still waits is refused at the claim
(`initiator_membership_required`) and runs once they are added again. An
agent's message for them and their scheduled runs are refused for good. A chat
that uses that person's own rig is still refused after such a removal, also for
work that is left (`admit_session_attempt_personal_resources`).

One rule decides this: the database function `opengeni_private.private_subject`
(migration 2126), which `packages/db/src/private-subject.ts` puts in statements
and the check on Only me documents calls. It answers with
the person whose private things may be read, or null, inside the statement that
already proves the live attempt, so it costs no extra round trip and access lost
during a turn counts from the next tool call or API request. Readers of private
things take that answer as a `PrivateSubjectId`; the raw person id of a turn
does not type-check there. A new reader of private things should do the same.
A request about something with an audience carries both (`AudienceSubjects`):
`subjectId`, the person, for what they own, may change and are limited to, and
`privateSubject` for what may be read.
