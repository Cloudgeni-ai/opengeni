# Scheduled task access: drift, refresh, and failed-access notices

A scheduled task never saves which connector accounts were connected when it
was saved. Every fresh occurrence resolves its owner's current accounts. For
runs that create a chat, the task stores the chat's initial tool selection:

- its connectors (`agentConfig.tools`);
- accounts a person explicitly pinned (`agentConfig.pinnedAccounts`, with
  `pinnedAccountsRequired` to skip a run instead of going without a pinned
  account that can no longer be used). A pin narrows only its own connector;
  every other connector follows the owner's current accounts;
- for a task an agent created, the creating session's Opengeni tools,
  permissions and access policy (the creator policy, migration 0428). A
  person, key or app that creates the task over the API can set the same
  creator selection with `agentConfig.firstPartyMcpTools` and
  `agentConfig.firstPartyMcpPermissions`, as on session create: tools within
  the deployment's allowed set, permissions the creating credential holds.
  They are set once at creation and never stored in `agentConfig`; to change
  them, or to give a task created without them the app's selection, create the
  task again. Omitted, the runs follow the defaults as before.

Only a person can pin, through the schedule editor or a human API call; agents,
API keys and services receive 403. A schedule that posts into an existing chat
stores only its message and timing and has no pins: that chat, including a
reusable schedule's chat after its first run, supplies its model, tools and
machine, and each run uses the owner's current accounts. A task can still fall
behind: a connector the workspace now gives every new schedule is missing,
newer Opengeni tools are absent, or an account a person pinned was
disconnected. This page describes how Opengeni shows that, how the owner
refreshes it, and how the owner learns that a run could not use a connector.

Saved permissions are only a ceiling. Each run works for the schedule's owner,
and every call it makes is checked against what that person may do in the
workspace at that moment, so a right they lost is gone from the next run
([details](organization-tenancy.md#what-a-turn-may-do-for-its-person)).

App data syncs (action `app_sync`, [app-sync.md](app-sync.md)) create no chat,
so none of this applies to them: each run resolves the sync owner's (or, for a
personal sync, each opted-in person's) current account of the connector and
fails with a readable error in the run history when it can't use it.

## Scheduling a message in a chat

Conversational scheduling defaults to the calling chat. The first-party
`scheduled_tasks_create` tool accepts `name`, `schedule` and `prompt`; its
destination comes from the signed session claim. An explicit `targetSessionId`
chooses another authorized chat. Sessionless callers must choose a destination
or explicitly choose a separate-agent run mode.

HTTP and SDK callers can create an existing-chat schedule with
`{ name, schedule, prompt, targetSessionId }`. No model, tools, machine, Variable
Set or Sandbox Environment is required. The target supplies those execution
settings when an occurrence is admitted. Its accepted snapshot remains fixed
through dispatch recovery. The schedule stores the message and its captured
account choices, rather than a second copy of the chat's execution settings.

A scheduled message enters the ordinary session-turn runtime with scheduled
provenance and the schedule's initiating authority. It does not impersonate a
fresh human interaction or borrow the destination chat creator's credentials.
Account selection, current owner authority, target access and resource
generations are still revalidated before execution.

Separate-agent work is explicit: `reusable_session` creates a chat for the
schedule; `new_session_per_run` creates a fresh chat per occurrence. Those modes
take `agentConfig` creation settings. After a reusable chat exists, change its
execution settings in that chat. The schedule editor and MCP summary identify
those settings as inherited rather than displaying stale creation defaults.

Those creation settings also take the chat settings a session create takes:
`mcpServers` (session MCP servers by id and URL, without headers),
`skills`, `memoryScope` and `agentAccess`. A generated chat gets them, and
the run's dispatch fence checks that its skills and servers match the
accepted snapshot. `memoryScope` and `agentAccess` only narrow: the chat gets
the narrower of the setting and the creator's own policy. An existing-chat
schedule rejects them. The agent schedule tools do not offer these fields.

With `steersAnyTurn: true` and `overlapPolicy: "steer"`, a run into an existing
or reusable chat interrupts it whoever started the running turn (see
[architecture](architecture.md)). Saving it needs `sessions:control` and access
to the chat, both for the person saving and for the identity the runs act as
(422 where runs don't steer a chat, 403 without the permission, 404 for a chat
they can't see). Each run checks its identity again when it is dispatched; if it
no longer may, the run waits for the turn and its `steerOutcome` says
`waits_no_access`. The option ends by itself when the automation stops steering
a chat, for example when it moves to a new chat per run. In the agent schedule
tools the choice is `overlapPolicy: "interrupt"`, which stands for both fields.

Such a run also interrupts a turn a person started. That turn ends at its next
model step, what it did stays in the chat, and the run is told to finish the
work and answer the person once its own instructions are done. A message that is
still queued is never read by a run's turn: it waits for one run at most, then
has a turn of its own before the next run.

Only workspace events name the chat they happened in. A chat that writes to
GitHub or Slack as a person can therefore wake and interrupt itself through the
event its own message causes there, until loop protection or the hourly limit
stops it. Filter such an automation on who wrote the message.

With `overlapPolicy: "skip"`, a `new_session_per_run` occurrence is skipped
(`scheduled_session_not_idle`) while the chat of the task's previous run is
still working, so a slow run is never doubled up. When that chat is paused
(directly, through an ancestor or by the workspace) with its run unfinished,
for example parked recovering for Resume, the skip is recorded as
`scheduled_previous_run_paused` instead: it does not clear by itself, so the
schedule's owner is told on the first such skip, once (the blocker notice is
deduplicated across fires and withdrawn when a later run succeeds). The
schedule keeps its place and runs again once that chat is resumed and its run
finishes, or the run is stopped.

A schedule keeps at most one run waiting for model or sandbox capacity. When
an occurrence fires while an older run of the same schedule is parked on
capacity and has not started (no model output yet), the newer one takes its
place: the older run is recorded as `skipped` with
`scheduled_replaced_by_newer_run`, and its parked turn is stopped in the same
transaction, under the locks a claim takes. This holds for every
`overlapPolicy`. A run that started is never replaced. Event and manual runs
are never replaced and replace nothing, and a chat that is paused or holds
anyone else's input is left alone; there, only the schedule's own undelivered
occurrences give way to the newest. Replacing is best effort: if it fails, or
the newer occurrence is refused, the older run keeps waiting and the next
occurrence tries again. A schedule with `overlapPolicy: skip`, a new chat per
run and a chosen Connected Machine keeps the older run instead, and skips the
newer one: dispatching asks the machine whether it is online, which must not
happen under a replacement's locks. In a chat shared by runs, the replaced run's
prompt leaves the model's history. Its "waiting for capacity" notice stays open until
the newer run waits (its own notice takes over without a second phone alert),
gets its capacity or ends.

## Editing messages and destinations

`scheduled_tasks_update`, HTTP PATCH and the SDK accept `prompt` for a lossless
message edit. All omitted fields remain unchanged. Use `targetSessionId` to move
a schedule to an existing chat; the server preserves message data and account
choices and removes obsolete creation settings atomically. This also works
after a reusable schedule has created its first chat. Existing runs keep their
accepted snapshots.

Supply `expectedExecutionDigest` from the read result to reject an edit based
on an outdated execution configuration. Merged patches also compare their
server-read digest under the database write lock, so a concurrent edit returns
409 instead of being overwritten.

`pinnedAccounts` on an update replaces the complete set of pins; an empty array
unpins every connector, so all of them follow the owner's current accounts.
Omitting the field keeps the pins. Removing a connector also removes its pins.
Pins supplied by the request must be usable now; retained pins are kept even
when their account is gone, so an unrelated edit never fails on a stale pin.
The old `connectionAccounts` field is rejected on schedule requests.

Saving a schedule also commits its pending Temporal write. If the API stops
before the immediate sync, the lifecycle pump finishes it. Only the receipt
read with the installed task can be cleared, even across a rename or two
edits back to the original time. A restore queues its own write.
Scheduler synchronization reads the latest saved task while holding a per-task
lock shared with deletion cleanup. A failed synchronization restores the previous
definition only if the task still matches that exact write; it cannot undo a
newer edit or pause. Compensation commits before releasing the synchronization
lock, so queued writers observe the restored state. Remote timeouts remain errors with potentially unknown
outcomes, not confirmation that Temporal accepted the change.

A scheduler that is unreachable or does not answer in time (gRPC
`DEADLINE_EXCEEDED`, `UNAVAILABLE`, `ABORTED`) keeps the saved write and queues
its reconciliation. A scheduler that answers with a limit refusal
(`RESOURCE_EXHAUSTED`: a rate, capacity or schedule-count limit) applied nothing,
so the write is undone and the request fails with a retryable `503
upstream_unavailable` (`details.code` `scheduled_task_scheduler_refused`);
a limit could refuse every later retry, so it is never kept as a silent
pending schedule. A pause is the exception: undoing it would set the task
active again while its schedule keeps firing, so a refused pause is kept and
reconciled like an unreachable scheduler (fires check the saved status, so the
saved pause already stops runs); it succeeds even when its reconciliation
cannot be queued, and the next sync of the task brings the scheduler in line. A schedule that can't be
built as written (on Temporal, a one-time run outside the years 2000 to 2100) is
undone too and fails with a `422 validation_failed`. Other scheduler errors keep
their `500`. Both have `details.code` `scheduled_task_scheduler_error` and are not
retryable; every one of these errors says whether
the change was saved, with `outcomeUnknown` when it could not be undone. A new task's schedule
registration commits with its row (`scheduled_task_schedule_outbox`, due after
a short grace), and the create settles it once the schedule is registered. A
create that stops before that (a lost answer, a stopped process) is registered
by the lifecycle pump from the saved row, on either orchestrator.

Every write that changes what the scheduler holds (create, edit, its undo,
pause, retirement, delete) gives the task's entry a new id, so the id names
the newest such write. A sync's result (registered, retried, or rejected and
parked) only ever changes the entry of the write it registered, matched by id
in the same statement. A slow sync of an older write therefore can't settle,
delay or mark as failed a newer write's entry; that write is tried on its own.

If a move changes the environment, it returns a
409 with `details.code = scheduled_target_access_change` and the affected
identifiers. Review the destination's attachments, then retry with
`adoptSessionSettings: true` and the reviewed `expectedExecutionDigest` to accept
the change. Nothing changes on the rejected attempt.

`scheduled_tasks_get` is a bounded projection, not a replacement document.
For exact complete message text, request `promptOffset: 0`, then follow
`prompt.nextOffset` with the returned `executionDigest` as
`expectedExecutionDigest`. Offsets are UTF-16 units and must be used unchanged;
pages preserve whitespace, Unicode and legacy text exactly. Restart the read if
the task changes. Ordinary edits do not require recovering creation history.

## Changing model defaults or the agent without replacing configuration

`scheduled_tasks_update`, the scheduled-task HTTP PATCH route and the SDK's
`updateScheduledTask` accept `agentConfigPatch: { prompt?, model?, reasoningEffort?, agentId? }`.
Supply at least one field. Omitted fields stay unchanged; null, unrelated fields,
and combining the patch with a full `agentConfig` replacement are rejected.
The exception is `agentId: null`, which runs the automation without an agent.
A new `agentId` is checked like any change of agent: the owner must be able to
use it, an Only me agent keeps the automation Only me, an existing-chat
automation must post into one of that agent's chats (send `targetSessionId`
with it to move), and an automation's own chat is replaced at its next run.
The tool also takes `agentConfigPatch.agentName`, resolved like
`scheduled_tasks_create`'s `agentConfig.agentName`. The automation form's
agent picker sends the same change.
The server merges against the complete stored configuration. Never reconstruct
`agentConfig` from `scheduled_tasks_get`: that tool returns bounded text and
previews, not a lossless replacement document.

The ordinary owner, model-policy and connection-authority checks
still apply. A model-only patch does not refresh tool/account selections, rewrite
prompts or metadata, unpause the task, or change its schedule. A concurrent
execution-config edit returns 409 instead of overwriting it; read the task again
before deciding whether to submit a new update.

These are defaults for newly created sessions. An `existing_session` target or
an already-created `reusable_session` retains its own model and reasoning;
the MCP receipt warns about that. Change that session separately when intended.
Already-admitted occurrences of a schedule that starts its own chats retain their
frozen execution settings. Text in a launcher prompt naming a child model is
also unchanged; editing that instruction is a separate content change, not an
effect of changing these defaults.

Both scheduled and event-driven occurrences targeting a chat use that chat's
effective model settings at admission. A saved settings change takes effect
without waiting for another turn; an older queued turn starting later does not
undo it. If the effective settings change while a fresh occurrence is being
admitted, the database rejects the stale snapshot so the worker can read again.
The occurrence's turn then runs on the chat's effective model settings (model,
reasoning effort, latency mode) as they are when that turn is created, like
any other turn in the chat. An occurrence held behind a busy chat therefore
follows a model switch made while it waited, for example away from a route
that ran out of credit. Its accepted snapshot is not rewritten: the turn keeps
the accepted tools, sandbox and authority, and when the settings changed it
drops the execution policy accepted for the old model, so the worker resolves
one for the new model (keeping a caller's `developer_setup` credential ceiling).

## Who owns a schedule

A schedule's owner is the person who saved it: a managed human (or a verified
external owning user) whose own accounts its runs resolve. A machine principal
is never an owner. Schedules created by an organization or workspace API key,
the deployment's configured key, a delegated service, or a delegated bearer
are ownerless: the key stays the audited creator (`createdBy` with
`kind: "service"`), runs use service authority with workspace accounts only,
and anyone holding `scheduled_tasks:manage` (including the key) may change or
run them. Nobody can be notified or called from an ownerless task's run, so
the chats it starts are not offered `notify_user`, `notification_withdraw`,
`inbox_tidy` or `call_user`, and keep that exact tool list rather than
following the defaults at each turn. An app that wants its users notified
creates their schedules as them (`asUser`), which makes them the owner.

### Runs as: The workspace

A signed-in person can make an ownerless schedule too, so it keeps running
after they leave the workspace. On create, `runAs: "workspace"` (default
`"creator"`) is accepted from the same signed-in people who may refresh
access (`isSignedInSchedulePerson`: the canonical managed cookie session, a
verified external owning user, or the built-in local human) when they hold
`scheduled_tasks:manage`. Agents and other callers acting for a person get
403; the field is not in the agents' `scheduled_tasks_create` tool. For a key,
service or delegated bearer, whose schedules are ownerless already, it changes
nothing. It is refused (422) in a Personal workspace, whose connections are
the person's own, and for someone whose member usage allowance has a ceiling
(runs nobody owns count only against the workspace allowance), unless they
are a workspace admin, who can change their own allowance. Clients
offer the choice only when the server's client config has
`scheduledTaskRunAsWorkspace: true`, and the web app checks that the created
schedule really has no owner (an older server ignores the field), removing it
again if not (or pausing it and saying so when it can't be removed). The
choice is made once, at creation. `scheduled-task:` is a reserved
service-initiator prefix.

Such a schedule is ownerless like a key's (`ownerSubjectId` null, service
authority, workspace connections and secrets only, nobody notified, editable
by anyone with `scheduled_tasks:manage`). Its creator is a service subject of
its own, `scheduled-task:<taskId>`, labelled with the person's name, so no
lookup that falls back to the creator (machines, Sandbox Environments,
personal resource authority, subscription pools, connector accounts, personal
knowledge, Your GitHub) can resolve that person's own resources. An
`audit_events` row (`scheduled_task.created_as_workspace`) records who set it
up. Its runs never get more Opengeni permissions than that person held: when
they lack some of the defaults, the held ones are frozen as the task's creator
policy (`firstPartyMcpPermissions`), also when only tools were chosen. A run
in an existing chat uses that chat's permissions, so such a schedule may post
only into a chat whose permissions stay within its own (422 otherwise, at
creation and when an edit moves it). The chat's permissions can be widened
later, so each run checks them again and is refused
(`scheduled_authority_unavailable`) while they go beyond. The web app creates
it paused and turns it on only after the response shows nobody owns it, so an
older server that ignored the choice never starts a run as the person. If
the server refuses to turn it on (for example an agent's setup isn't
finished), the paused schedule is removed and that reason shown, as at
creation; if the answer is lost, the saved schedule is read back and shown
rather than offering Save again. During a rolling deploy, turning it on
through an API replica from before this change records the person as the
revision's authority; its runs are then refused (they never run as that
person) until it is turned off and on again on an updated replica.

An edit by anyone who manages it, a person or their agent, keeps it under
that service subject: the editor is never recorded as the revision's
authority (runs of an ownerless schedule are refused when that authority names
someone), and no editor's linked-account snapshot is attached to it. Someone
whose member usage allowance has a ceiling, and who isn't a workspace admin,
can't change, turn back on or run (Run now) any schedule nobody owns, its runs
being counted only against the workspace allowance; renaming and pausing stay
open to them; this applies to ownerless schedules keys made as well. A person
or their agent changing what a schedule made as the workspace does (anything
beyond renaming, pausing or resuming it) also needs every Opengeni permission
its runs get (its frozen `firstPartyMcpPermissions`, or the defaults), or 403,
so a manager holding fewer can't steer runs that hold more. Keys and services,
and schedules keys made, keep the existing rule.

Options that need a person's own authority are refused with 422, at creation
and when a later edit would add them: Only me, a post into an Only me or
personal-memory chat, `creatorLocked`, Your GitHub repositories, personal
memory or Agent learning, a personal Connected Machine or Sandbox Environment,
personal connector pins (no person's accounts are resolved for it) and private
event sources. Anything personal a run still meets (a chat on someone's own
machine, say) is refused at run admission, which needs a person for it.
Converting an existing schedule between You and The workspace is not
supported.

A creator may lock a schedule with `creatorLocked: true` when creating it.
Only the same creator subject can then change, run or delete it;
`scheduled_tasks:manage` alone is not enough, and agents always get 403. A
workspace admin can still pause it. An agent cannot create a locked schedule
(422). Products use it for schedules
they manage on a workspace's behalf, so the workspace's own agents cannot edit
them.

Canonical code: `packages/core/src/domain/scheduled-task-access.ts`,
`packages/db/src/scheduled-task-access.ts`, the routes in
`apps/api/src/routes/scheduled-tasks.ts`, and the Automations pages
(`apps/web/src/components/schedules/`, with the notices in
`schedule-access-notices.tsx`).

## Who can see a schedule

A schedule has an audience, like a chat: **Workspace** (everyone in the
workspace, the default) or **Only me**. The form asks "Who can see it" when the
organization allows Only me chats, or when the automation listens to a source
only its owner sees.

- A Workspace schedule is visible to every member. Only its owner changes or
  runs it (unchanged).
- An Only me schedule is visible only to its owner, through every surface: the
  HTTP API, the agent's schedule tools and Slack all use the one core gate in
  `packages/core/src/domain/scheduled-task-audience.ts`. To anyone else it is
  indistinguishable from a schedule that does not exist.
- Each run of an Only me schedule creates an Only me chat owned by the schedule's
  owner. The run rechecks that the owner is still an active member who may
  create Only me chats; if not, the run fails closed instead of creating a
  shared chat.
- A schedule that posts into an Only me chat or saves to the owner's personal
  knowledge is always Only me. Widening it is refused while that holds.
- A new automation that listens to an event source only its owner sees (the
  source's own `visibility` is `private`: a mailbox, "This workspace", a
  personal GitHub or MCP connection, a private webhook) is Only me unless the
  request says `visibility: "workspace"`. This holds for the HTTP API, the SDK
  and the agent's tools; the create and update receipts say
  `facts.visibility: "private"`.
  - An edit that adds such a source to a Workspace schedule makes it Only me
    too, unless the edit names who can see it. If its runs shared one reusable
    chat with the workspace, the next run starts a new, Only me chat. An edit
    that keeps the sources it had changes nothing, so a schedule someone chose
    to share stays shared.
  - Where the owner can't have Only me schedules, the request is refused (422,
    `details.code` `private_event_source_needs_audience`) instead of shared.
    The web app then asks the person whether to share it.
  - Schedules made before this rule keep the audience they had.
  - The audience covers the schedule and the chats it starts. One that continues
    a chat shared with the workspace still posts there, where everyone in the
    workspace reads it.
- A schedule runs as its owner, so one on the owner's own (personal) Connected
  Machine may be Only me or Workspace. See
  [Connected Machines](connected-machines.md) for how each run re-proves the
  owner's access to the machine.
- A schedule an agent saves with the owner's Your GitHub repositories runs as
  them only while those repositories stay in the owner's chosen list (or All my
  repositories) and the account stays connected; it never falls back to the
  workspace's GitHub app. See [Personal GitHub](personal-github.md).
- Unless the organization turns it off under Security, workspace admins see
  other people's Only me schedules only as a summary:
  the owner, how often it runs, its status, when it last ran and what its runs
  cost over the last 30 days. Never its name, message, settings or runs. An
  admin can pause one (`POST
  /v1/workspaces/:workspaceId/scheduled-tasks/private-summaries/:taskId/pause`);
  only the owner can resume it. The list is
  `GET /v1/workspaces/:workspaceId/scheduled-tasks/private-summaries`.
  With admin visibility off the list is empty and admins cannot pause them,
  exactly like private chats. A deployment can require it to stay on with
  `OPENGENI_PRIVACY_ADMIN_SCHEDULE_SUMMARIES_REQUIRED=true`.
- When somebody else makes the chat that a person's own schedule continues Only
  me, the schedule leaves that person's ordinary list. They still see its name,
  how often it runs, its status, when it was created and when it last ran, and
  can pause or delete it, nothing else. Nothing about the chat or the runs is
  shown. The list is
  `GET /v1/workspaces/:workspaceId/scheduled-tasks/hidden-chat`, with
  `POST …/hidden-chat/:taskId/pause` and `DELETE …/hidden-chat/:taskId`. It
  answers only the owner, signed in or verified by an embedding product: other
  members, admins, API keys, connected agents and chats get an empty
  list and a 404. A schedule locked to the app or key that created it is not
  listed. The list is empty until the database grants it, unless the runtime
  role owns the database functions; see
  [Deployment](deployment.md#automations-in-a-chat-hidden-from-their-owner-2322).
- A workspace admin can pause and resume someone else's Workspace schedule, or
  one locked to the app or key that created it
  (`POST …/scheduled-tasks/:taskId/pause` and `…/resume`, and the
  `scheduled_tasks_pause` and `scheduled_tasks_resume` tools), so turning it
  off and on needs the same permission. Resuming changes nothing else: the
  schedule runs as its owner again, exactly as before the pause, and its event
  triggers are re-armed. This also turns on one its owner paused. Each admin
  pause and resume is audited (`scheduled_task.admin_paused` and
  `scheduled_task.admin_resumed`, with the owner). Changing or running it stays
  with its owner.

The audience is not execution configuration: like the name and status it is
left out of the execution digest, so changing it never invalidates accepted
runs. Migration 0720 adds it; schedules that already posted into an Only me
chat or wrote to personal knowledge become Only me, which only narrows who can
see them. Migration 0721 adds the admin summary read and pause.

## One plan, two uses

`computeScheduledTaskAccessPlan` answers one question: what would this task's
owner get by saving it again now? The drift projection is that plan's
difference from the stored task, and the refresh writes exactly that plan. They
cannot disagree.

The plan, for an agent-turn task (connector-source tasks are excluded):

- **Connectors** (only when runs create sessions from the task's own tools:
  `new_session_per_run`, or `reusable_session` before its session exists).
  A task that follows the workspace defaults (`agentConfig.toolPolicy` with
  mode `workspace_default`) never lacks one: each run gets them as they are
  then, so it reports no `missingConnectors` and a refresh adds none. For a
  task with a fixed list, connectors the task already has are kept,
  connectors the workspace no longer sets up are dropped
  (`unavailableConnectors`), and the workspace defaults a new schedule gets
  (`sessionToolDefaults`, or the enabled capability default) are added
  (`missingConnectors`). A refresh never removes a connector the owner
  deliberately kept.
- **Pinned accounts** are reported, never changed. A pin whose account can no
  longer be used is listed in `unavailableAccounts`; runs go ahead without that
  connector (or are skipped when the task sets `pinnedAccountsRequired`) until
  a person pins another account or unpins it. A refresh never adds, replaces or
  removes pins, because a pin is a person's explicit choice. Unpinned connectors
  need nothing: each run already uses the owner's current accounts.
- **Opengeni tools** (explicit selections only). Default-following creators
  store no resolved list: each fresh run resolves current workspace/deployment
  defaults, as an ordinary chat does. Explicit creator selections remain fixed.
  For an explicit creator policy, the default tools it lacks are reported
  (`missingOpenGeniTools`) and added. Permissions stay least-privilege: a
  frozen permission is kept only while the refreshing person holds it, and the
  only permissions added are the ones the newly added tools need
  (`FIRST_PARTY_TOOL_AUTHORIZATION` in `packages/contracts/src/first-party-tool-authorization.ts`),
  within the default worker set and that person's grant. A refresh therefore
  never lifts a deliberately narrowed permission boundary (for example a
  read-only operator session that created the task) for tools the task already
  had, and every added permission follows a tool the drift report names. The
  creator session policy (agent access, scope, memory) is never rewritten.

Existing-session tasks, and reusable tasks whose session already exists, follow
that session's tools, so only a reusable task's pins are part of the plan.

## Who sees drift

`GET /v1/workspaces/:workspaceId/scheduled-tasks` and `.../:taskId` add a
read-only `policyDrift` object for a viewer who can act on the task: its owner
(an entitled authenticated subject, never a delegated bearer or agent attempt),
or anyone with `scheduled_tasks:manage` for a task without an owner. Other
viewers receive the task unchanged. `policyDrift` is `null` when nothing would
change. It is advisory: a failure to compute it omits the field and never fails
the read. `canRefresh` is true only for a signed-in person holding
`scheduled_tasks:manage`.

## Which accounts a run would use

The same reads add a read-only `accountPlan` for the same viewers, so nobody
else sees the owner's account labels. For each connector that takes a
connected account (host-supplied connectors and the special first-party
surfaces are not listed), it says:

- `mode`: `default` (each run uses the owner's current accounts) or `pinned`
  (a person chose the accounts; runs use only those).
- `accounts`: the accounts a run would use if it started now, with their label
  and whether each is the owner's own (`personal`) or a workspace account
  (`shared`). Empty when none can be used; the run then goes without that
  connector.
- `unavailablePins`: pinned accounts that can no longer be used.
- `address`: the domain the connector reaches (its connection's provider
  domain, such as `contoso.crm4.dynamics.com`), so two connectors of one
  service can be told apart. Only a plain domain is ever sent, never a URL,
  since some URLs carry keys.
- `state`: the one thing that explains the connector. `ready`; `signed_out`
  (an account a run would use stopped working: its sign-in expired, was
  revoked at the provider or could not be refreshed, status `needs_reauth`);
  `pin_unavailable` (a pinned account is gone for another reason);
  `not_connected`. A signed-out pin wins over a pin that is simply gone. In
  `default` mode the connector is `ready` whenever any account works, even
  beside a signed-out one (still named in `signedOutAccounts`). Readers
  tolerate new values.
- `signedOutAccounts`: those signed-out accounts, labelled like `accounts`:
  in `default` mode every one of the owner's (and shared ones) for the
  connector, in `pinned` mode only pinned ones. They are found with the same
  server, ownership and exact-reference rules as binding, but they are never
  bound and never select credentials.

`address`, `state` and `signedOutAccounts` are absent from older servers;
clients fall back to reading `accounts` and `unavailablePins`.

It is computed at read time from the owner's live connections with the same
resolution a run uses, so what it shows is what the next run gets. For a
schedule that posts into an existing chat it follows that chat's connectors
and is always `default`. Nothing in it is stored. Like `policyDrift` it is
advisory: a failure omits the field and never fails the read.

The schedule page shows it as an Accounts section. A pin that can no longer
be used offers "Use current accounts", which sends the remaining pins with the
page's `expectedExecutionDigest`; a working pin changes only in the editor.
A row names its connector, with its address when another connector in the
plan has the same name ("Microsoft Dynamics · contoso.crm4.dynamics.com"). A
signed-out one names the account and says "Signed out" once. It offers
Reconnect, which opens Connections, when the viewer can sign that account in
again (their own always, a shared one with `connections:write`); a signed-out
pin also keeps "Use current accounts" for the owner who can edit.

## Run history on each automation

A single automation's get, update, pause and resume responses add a read-only
`runSummary`; the list adds it only when asked with `include=runSummary`
(`listScheduledTasks(workspaceId, { include: ["runSummary"] })`), so readers
that don't show run history don't pay for it. It is read for the whole page in
one statement from the run records: `recent` counts the newest 20 finished
runs (`succeeded`, `failed`, `skipped`; the success rate is
`succeeded / (succeeded + failed)`), `lastRun` is the newest run of any status,
and `lastFailure` the newest failed run among those counted runs. Each run
names its `status`, `triggerType`, `firedAt`, `completedAt` and stable `error`
reason code, as the runs list does; never its session. Like blockers it is
advisory: a failed read sends `runSummary: null` and never fails the read.

The Automations list asks for it and takes Last run from it instead of reading
each automation's runs; a failed newest run explains itself on hover. Only
when the field is absent (an older server) does the list read each
automation's newest run; a `null` summary leaves Last run unknown until the
next poll, so a struggling database gets no extra load.

## Counts of what needs the person

`GET /v1/workspaces/:workspaceId/attention-counts` returns
`{ connections, automations }`, each counting only what the reader may fix:
`connections` whose sign-in stopped working (`needs_reauth`), the person's own
wherever in the organization they were added (with `connections:personal`)
plus the workspace's shared ones (with `connections:write`): the same list as
the in-app "needs reconnecting" notice. `automations` counts the ones they own
(or, for a service with `scheduled_tasks:manage`, ownerless ones) that paused
themselves or were flagged as blocked (the same condition `blocker` uses), or
that are active and whose newest finished run failed; a run still in progress
doesn't clear it. Automations only waiting on a person or with an unusable
pinned account are not counted; the access attention list names those. A
permission the reader lacks counts as zero. Readers tolerate new keys. Where
the counts are shown is still a design decision, so no page places them yet.

## The refresh is a new explicit human action

`POST /v1/workspaces/:workspaceId/scheduled-tasks/:taskId/refresh-access` with
`{ "executionDigest": "<the task head the person reviewed>" }`:

- Only a signed-in person may call it: the canonical managed cookie session (or
  a verified external owning user) or the exact built-in local human. The check
  is on the request's provenance stamp, not the grant's shape. API keys,
  services, delegated bearers and agent attempts receive 403. There is no MCP
  tool for it; an agent cannot refresh a schedule.
- Only the task owner may refresh an owned task, exactly as for any edit (403).
- A task whose execution digest no longer matches returns 409, checked again
  under the row lock, so a person never re-freezes something they did not
  review.
- The refresh goes through the ordinary owner update path: model policy, target validation, the owner's current accounts,
  personal-resource re-authorization under that person, and a new authority
  revision and execution digest. It therefore never grants more than the same
  person could by editing the task.
- It changes neither the schedule nor its status, so the Temporal schedule is
  untouched. An up-to-date task returns unchanged without a new revision.
- Runs already admitted keep their accepted execution. Recovery re-reads only
  the creator session policy, which the refresh never changes.

This is the human writer of explicit creator selections and permissions after
create. Default-following schedules need no tool-list refresh; their permission
ceiling is still retained. Generated reusable chats keep normal session default
intent, and a later explicit edit to the chat remains authoritative. The legacy
repair only restores default intent established by the server-recorded creator;
unknown intent stays pinned. Accepted occurrences keep their original catalog.

The optional `leaveOut` (`{ connectors?, openGeniTools? }`) names workspace
default connectors and Opengeni tools the person wants kept off this schedule.
The plan then neither adds them nor, for an Opengeni tool, the permissions it
would need. It only narrows what the refresh adds; it never removes anything
the task already has, and an unknown tool name is refused (400).

## Which connectors a run gets

A schedule that posts into an existing chat has no connectors of its own: each
run uses the chat's connectors and the owner's current accounts. A reusable
schedule whose session exists likewise follows that session.

A schedule that starts its own session follows the workspace's default
connectors at each run, the way a new chat does, when it is created without
choosing tools. It stores `agentConfig.toolPolicy`:

```json
{ "mode": "workspace_default", "excludedMcpServerIds": ["notion"] }
```

Each run gets the defaults as they are when it starts, minus
`excludedMcpServerIds`, plus the connectors listed in `agentConfig.tools`.
Nothing about the defaults is copied into the schedule, so a connector the
workspace makes a default later reaches the next run, and one it removes stops
being used. The schedule editor saves a person's choices this way: defaults
they turn off become exclusions, and connectors outside the defaults become
`tools`.

Creating a schedule with a list of `tools` and no `toolPolicy` gives it exactly
that list. An edit that does not name a `toolPolicy` keeps the one the
schedule has, so replacing `agentConfig` (for example with the tools a read
returned) never turns the defaults into a fixed list. Agents cannot set
`toolPolicy`; they omit `tools` to follow the defaults or list them to fix
them.

Migration 0754 moved schedules whose list nobody chose to follow the defaults:
those an agent or a service created, which start their own session. Their
saved tools stayed as additions, so no run lost a connector. A list a person
created directly was kept exactly.

## Auditing account and connector choices

Every create, edit or access refresh that changes a schedule's pinned
accounts, `pinnedAccountsRequired` or connector choices (whether it follows
the workspace defaults, which defaults it excludes, and its listed connectors)
writes one `audit_events` row in the same transaction: action
`scheduled_task.account_choices_changed`, target `scheduled_task`, the acting
subject, and metadata with the `operation` (`create` or `update`), the
caller's `principalKind` (a person, an agent, an API key or a service) and,
for each changed choice, its value before and after. Only server and
connection ids are recorded, never credentials or account labels. Edits that
change no choice record nothing.

## Keeping defaults off in the drift view

A person may deliberately leave a default connector or Opengeni tool off a
schedule, and drift would otherwise name it forever. The schedule's page offers
"Keep without these" next to missing defaults. It records, in that browser, the
missing connectors and Opengeni tools for the task head the person looked at
(its `executionDigest`); the page then hides them, and "Refresh access" sends
them as `leaveOut`, carrying the choice to the refreshed head. A new default
that appears later is shown again, and editing the task any other way (a new
head) is a fresh look. A pinned account that can no longer be used, a connector
the workspace removed, and a connector without an account are never hidden.

The choice is a display preference: the server keeps reporting the drift and
nothing about what a run may use changes. It is per browser because Opengeni has
no per-person preference store for it; a durable per-person choice would need
its own column and is left for later.

## Failed-access notice

Opengeni has no general notification channel for this. Product email is
reserved for sign-in, recovery and invitation lifecycles, and the Slack bot can
only message people who linked their Slack identity. So the owner's signal is
in-app:

- **Durable fact.** When a run's own scheduled turn
  (`session_turns.scheduled_task_run_id`) records `tool.auth_needed` (for
  example `personal_authority_unavailable` or `missing_connection`), that is
  the failure. A person's later follow-up in the same session, goal
  continuations and other runs of a reusable session are not attributed to the
  run. An agent's suggestion to set up a new capability or custom connector is
  not a failure and is left out.
- **Per run.** `GET .../scheduled-tasks/:taskId/runs` adds `accessFailures`
  (connector, reason and count) for a viewer who can act on the task.
- **A pinned account is gone.** When an account a person pinned can no longer
  be used (for example the owner revoked that connection, or the workspace no
  longer sets up its connector), the run goes ahead without that connector and
  never substitutes another account. The run records the dropped pins in
  `degradedAccounts`. A personal GitHub repository pin cannot be dropped
  without changing the task's repositories, so that occurrence is refused, as
  is every occurrence of a task with `pinnedAccountsRequired`; a refused
  occurrence creates no run. The attention list checks each active task with
  pins using the same account plan the drift uses and lists it with
  `unavailableAccounts` (the connectors) and a null `runId`/`firedAt`. It
  clears once the account is usable again or a person pins another account or
  unpins it. This is read-time only: no stored notice.
- **Attention list.** `GET .../scheduled-tasks/attention` lists the active
  schedules that need attention, one item per schedule: the latest run with a
  turn failed closed on access (`runId`, `failures`), a pinned account can no
  longer be used (`unavailableAccounts`), or both. Schedules that cannot start
  are listed first. For a person, it lists the schedules they own; for an
  organization key, configured key or service that manages schedules, the
  schedules without an owner (nobody else is told about those, so members are
  not notified for every service task). A later run that could use every
  connector clears a run failure; pausing the schedule removes it. Each item
  carries the task's `executionDigest`, so the web can tell a new blocked
  notice (after a refresh or edit) from one the owner has already seen.
- **Where the owner sees it.** A dot in the navigation rail, on Capabilities
  in the full console (where Automations is its tab) and on Automations under
  Advanced in the simplified interface, shown until the owner opens
  Automations (the "seen" marker is per
  browser; the durable truth stays on the server). A new failed run is a new
  notice; so is a blocked account on a new task head. The schedule's row in
  the list shows a "Needs attention" badge (or, for its owner, "Access out of
  date" when only drift remains). The schedule's own page shows the notice
  ("New runs of this schedule cannot start" or "The last run could not use a
  connector"), and each run row shows its failure text. The page offers
  "Refresh access" when the plan would change something.

A proactive channel (email or a Slack message from the bot) would need its own
durable delivery outbox and is not part of this change.

## Start pacing

Schedules of one organization that are due at the same instant start one
after another, 2 seconds apart, instead of all at once: each start of a
clock schedule reserves the organization's next free slot in
`scheduled_task_start_pacing` (one row per organization, FORCE RLS, holding
only the next slot time) and waits for it. The first start after a quiet spell
goes at once, so a single schedule is never delayed. No start waits more than
60 seconds: once the queue reaches that bound (the 31st start at the defaults),
further starts share the last slot and start together. An interval schedule
never waits half its own period or more, so a paced start cannot run into the
schedule's next occurrence and be skipped or buffered by the overlap policy.
Later occurrences of each schedule keep their own times. Event triggers,
manual runs and retries are not paced. Reserving is best effort: if it fails, the run
starts at once. A paced start is logged as `scheduled task start paced`.

Pacing is per organization. Schedules of different organizations that are due
at the same instant are not paced against each other and still start together.

The maximum delay can be lowered but never raised above 120 seconds
(`SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS`): the configuration rejects larger
values and the workflow clamps any wait to the same limit.

Rolling back to a release without pacing is not replay-safe for starts that are
still waiting for their slot (at most the maximum delay, 60 seconds by
default): those workflow runs fail replay on the older worker. Roll back
outside a busy minute, or set `OPENGENI_SCHEDULED_TASK_START_SPACING_MS=0` and
wait out the delay first.

Why: 30 or more runs starting in the same second each open fresh database
connections and plan their first statements against cold caches, which made
one minute a day use most of the production database's CPU. Spreading them
keeps that minute's concurrency, and with it the connection and planning
cost, to a fraction. Operators tune or disable it with
`OPENGENI_SCHEDULED_TASK_START_SPACING_MS` and
`OPENGENI_SCHEDULED_TASK_START_MAX_DELAY_MS` ([`deployment.md`](deployment.md)).

## Missed and repeated fires

Temporal starts every fire a schedule missed within its 24-hour catch-up
window as soon as it can again, and it matches a calendar schedule's local
time literally: twice on the night the clocks go back, never on the night they
go forward. Clock schedules (interval and calendar) handle both:

- **One catch-up run after downtime.** Before a fire runs it claims its task's
  row in `scheduled_task_fire_state` (one row per task, FORCE RLS, holding only
  times). A fire processed once the schedule's next fire was already due (an
  interval schedule's `everySeconds` later; a calendar schedule's local time
  on its next day, in its own time zone, where a day can be 22 to 26 hours
  long) runs as the catch-up run and records when it ran. A fire whose
  time is not after the last fire that ran, or not after a catch-up run
  started, is merged into it and completes without a run. Six hours down on an
  hourly schedule therefore gives one run, under every overlap policy and in
  whatever order Temporal starts the missed fires; the next fire on time runs
  as usual. A retry of the fire that ran runs again.
- **Once when the clocks go back.** A calendar fire records the local time,
  to the minute, of the occurrence it belongs to: its own local minute, or
  for one of the extra fires Temporal makes at a clock change, the
  occurrence's. Those are exact instants: the night the clocks go back by an
  hour, an occurrence an hour later (01:30 in Europe/Oslo again at 02:30
  summer time, or 02:30 at 03:30 when Temporal's search starts inside the
  repeated hour), and the night they go forward, a skipped time read at the
  offset before the skip (02:15 on Lord Howe Island at 02:45). A second fire
  of the same occurrence is merged into the first, both when 02:30 occurs
  twice and for those extra fires. Every other fire keeps its own minute,
  also on a clock-change day: a fire of a schedule's earlier time processed
  after an edit moved it (09:01 to 09:02) does not take the edited time's
  run.
- **At the next valid minute when the clocks go forward.** The API writes each
  calendar schedule's Temporal spec with an extra fire for each coming day its
  local time is skipped, at the first minute after the skip (02:30 in
  Europe/Oslo runs at 03:00 on the last Sunday of March), three years ahead,
  only on days the schedule runs. It records when it wrote the spec; a
  calendar fire whose spec is a year old, or was written by a release without
  these fires, queues a schedule reconciliation so the API writes it again.

The nominal time is the one Temporal appends to the fire's workflow id. Fires
of other producers (event, manual and retry runs) do not claim. A merged fire
is logged as `scheduled task fire merged`.

Schedules the Postgres orchestrator owns behave the same way: its fires use
the same workflow ids and claim, its calculator fires a skipped local time at
the first minute after the skip itself, and it has no Temporal spec to write
again ([postgres-orchestrator.md](postgres-orchestrator.md) §2.4).

Each clock action carries `clockRevision`, independent of the execution
digest. Changing the timing rule, pausing or resuming advances it and clears
the old clock's catch-up state. Changing instructions alone does not. The
worker checks the revision before advancing that cursor and again under the
task lock at fresh admission, including App sync and refusal receipts. An
obsolete fire creates no run. A producer already admitted still replays.
Existing timers without a revision mean zero until the first clock change.
During a rolling upgrade a timing edit also queues a write in the database.
If a previous API reports an unversioned write to a revised timer, its spec
timestamp no longer matches the versioned one. The database rotates the
pending receipt so the older pump cannot clear it. A current API reinstalls
the stamped action. Earlier workers cannot enforce the check, and a fire
already missed during a mixed rollout is not replayed by this repair. Use
matching API and control workers before relying on the new guarantee.

Rolling: migration `1894_scheduled_task_fire_state` adds the table, which the
previous release never reads; it runs every fire as before. Existing schedules
get their spring-forward fires on their next fire after the upgrade.

## Runs waiting on a person

A chat that a scheduled task or event trigger starts is unattended by default
(see [`http-api.md`](http-api.md)): the agent is told nobody answers during the
run, it gets no tool that waits for a person, and a call that needs approval
is refused at once instead of waiting, so such a run does not wait on a person
at all. The rest of this section applies to runs that are attended: tasks that
set `agentConfig.unattended: false`, tasks that set
`agentConfig.approvalTimeoutSeconds` without `unattended`, runs posted into an
existing chat, chats whose **Work without me** switch is off, and turns after a
person wrote into a chat that was unattended only by default (those turns keep
the instructions and tools the chat started with; only their approvals and
questions now wait for a person).

A dispatched run whose own turn stops for a tool approval or a structured
question stays `dispatched` (its lifecycle settles only when the turn
finishes), but it is no longer indistinguishable from a running one:

- `listScheduledTaskRuns` (`GET .../scheduled-tasks/:taskId/runs`, the SDK and
  the `scheduled_task_runs_list` tool) adds `awaitingHuman: { since, expiresAt }`
  to such a run. It is a read-time projection of the run's turn; nothing is
  stored.
- The attention list includes an active schedule whose latest run waits on a
  person, with the same `awaitingHuman`, for the same viewers as the other
  notices (the owner, or schedule managers for an ownerless schedule). The web
  shows it on the Automations item and on the schedule's page. The session itself
  carries the usual `session.requiresAction` event.
- `since` is when the current unanswered wait began. A person's decision
  restarts it; the scheduler's own timeout decisions do not.

A chat a run worked in can be deleted once every run in it has finished; its
updates and turns go with it. The runs stay in the automation's history with
their status, error and times. They come back with `sessionId: null` and
`sessionDeleted: true`, which the run lists show as "Its chat was deleted".
Whoever couldn't open the chat still doesn't see its runs: a run keeps the
audience its chat had when it was deleted. An automation that continued a
deleted Only me chat becomes Only me for its own owner, also when it said
Workspace; one without an owner is then hidden from every person.
While a run is still queued or dispatched, deleting its chat answers 409
(`session_delete_unfinished_automation_run`). An update or a turn of a run is
never deleted on its own.

`agentConfig.approvalTimeoutSeconds` (60 s to 30 days; default none: wait
indefinitely) bounds that wait. It is frozen in each run's accepted execution.
The session workflow sleeps on a durable Temporal timer until `expiresAt`
(behind the `session-scheduled-human-wait-timeout-v1` patch; no polling), then
the scheduler answers through the same acceptance boundary a person uses: the
first pending tool approval is rejected (never approved) with the message
"Rejected automatically by the scheduler: ...", or the first pending structured
question is skipped, as a `system` decision with a deterministic
`system:scheduled-approval-timeout:` client event id. It re-derives the deadline
from durable facts and never acts early; a person answering first wins.
Further pending approvals of the same wait are rejected one by one as they
surface, since their deadline has already passed. Skill-review questions need a
person and are never timed out. An agent still can never decide an approval.
