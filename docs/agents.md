# Agents

An agent is one channel-independent record that replaces two older concepts:
[Slack agents](slack-bot.md#slack-agents) and [bot templates](bots.md#bot-templates).
It has a name, an icon, a description, Instructions (the one text saying
what it does and how), Memory, a home workspace (where its chats run) and a
visibility, its **Who can use it**: Only me (`private`), people in the home
workspace (`workspace`), or anyone in the organization (`organization`,
[Anyone in the organization](#anyone-in-the-organization)). An agent works
wherever its workspace is connected: a shared agent is available in the app
and in every Slack workspace linked to its home workspace, with no separate
step, and who can use it there is still its own access
([Available everywhere](#available-everywhere)).

The change ships as expand, migrate and contract releases
([migrations-expand-contract.md](migrations-expand-contract.md)). The API now
reads and writes only `agents`; since the contract
([Contract](#contract)) every legacy foreign key points at
`agent_slack_installs`, and the legacy drop ([Legacy drop](#legacy-drop))
removed the `bot_templates` and `slack_agents` tables.

## Data

Every id was kept: `agents.id` is the old `slack_agents.id` or
`bot_templates.id`, so
Slack routes, interactions, proposals, intro posts, suggestions, the
`slack-agent:<id>` service principal and `?botTemplateId=` links all stay valid.

- `agents` (migration 1243): the directory row, owned by the home workspace.
  `visibility`, `owner_subject_id` (required for Only me), `name`, `name_key`
  (`lower(btrim(name))`, a clash hint, deliberately not unique), `description`,
  `avatar` (optional; initials otherwise), `memory_enabled` and
  `memory_collection_id`, `organization_access` (migration 1379; anyone in
  the organization, on a shared agent), `current_revision`, `origin` (`slack_agent`,
  `bot_template`, `app` or `slack`), `source_session_id`, creator, `version`
  for optimistic concurrency. `UNIQUE (id, account_id)` anchors the composite
  foreign keys below.
- `agent_revisions`: immutable content per revision: Instructions (up to
  20,000 characters from a person, up to 40,022 with an older First message
  joined; see [One text](#one-text)), the older `first_message` (empty since
  migration 1452) and the name and description as of that revision. The
  runtime role may only `SELECT` and `INSERT`; deleting the agent cascades.
- `agent_slack_installs`: where an agent is available in Slack, one row per
  agent and Slack connection, owned by the agent's home workspace so a rename
  updates it in the same transaction. `name_key` is the Slack handle key (same
  normalisation as the old `slack_agents.name_key`), unique per connection;
  `open` was the open-use switch (unread since migration 1448, kept equal to
  `agents.organization_access` for the previous release); `install_workspace_id` (migration 1380,
  required since 1439) is the Slack
  installation's own workspace, where its routes and Slack records live.
  Deleting that workspace deletes the row. The announcement channel stays per
  installation in `slack_agent_update_settings`.
- The Slack records keyed by agent (`slack_channel_routes`,
  `slack_interactions`, `slack_agent_user_states`, `slack_agent_proposals`,
  `slack_agent_intro_posts`, `slack_agent_suggestions`) reference
  `agent_slack_installs (agent_id, connection_id)` (migrations 1383 to 1396):
  one agent in one installation, exactly what a `slack_agents` row was.
  Turning Slack off in an installation deletes its routes, user states, intro
  records and suggestions there and unlinks its chats and proposals
  (`ON DELETE SET NULL` of the agent column only), as before.
- `sessions.agent_id` (migration 1244): the agent a chat was started for. No
  foreign key (recheck on use). A trigger allows only one change, from NULL to a
  value. Forks copy it with the row; child workers never set it. It is
  unrelated to `agent_config` and `agent_access`. Index
  `sessions_agent_idx (workspace_id, agent_id, created_at DESC)` (migration
  1245, concurrent).
- `sessions.agent_prompt_revision`: the revision whose Instructions are in the
  chat's system prompt. NULL means a legacy chat whose instructions are already
  in `sessions.instructions`; such a chat never gets the agent layer.

### Row-level security

All three tables are FORCE RLS with the usual home `workspace_isolation`.

- `agents_organization_read`: anyone in the organization reads agents that are
  not Only me.
- `agents_private_isolation` (restrictive, like `channels_visibility_isolation`):
  a context without a person sees every row; otherwise an Only me agent is
  visible only to its owner (or an agent turn acting for them) in its home
  workspace.
- Revisions are never organization readable, and a restrictive policy hides a
  revision whenever its agent is hidden, so the Only me rule carries over.
- `agent_slack_installs_organization_read` lets Slack routing read
  installations from the Slack installation's own workspace; a restrictive
  policy hides an installation whenever its agent is hidden.

## Backfill

1243 copies the legacy rows once, as the table owner with FORCE RLS lifted:

- Each Slack agent becomes an agent in its target workspace, shared with the
  workspace, with Memory on and its collection, Instructions in revision 1 and
  one `agent_slack_installs` row (connection, team, `name_key`, `open`).
- Each bot template becomes an agent in its workspace with the same
  visibility (an Only me template's owner is whoever saved it), Memory off,
  the template text as the First message and empty Instructions. Chats started
  from a template are not linked.
- A template name that is all blanks (bot_templates allows it) becomes
  "Bot template".
- A template that shares a Slack agent's id is skipped (the Slack agent wins).

1244 links existing Slack agent chats to their agent from
`slack_interactions.slack_agent_id`, leaving `agent_prompt_revision` NULL.

## Sync during the rollout

From the expand release until the contract, older binaries wrote
`bot_templates` and `slack_agents`. `AFTER INSERT OR UPDATE OR DELETE`
triggers (1243) mirrored those writes into the agents tables; they did nothing
while `opengeni.agents_dual_write = '1'`, which the API switch set while it
wrote both shapes. The contract (1397) drops the triggers. Their functions stay
until the legacy drop, because the previous release's readiness check expects
them.

The legacy checks were widened so dual writes never fail: Slack agent names up
to 120 characters, descriptions 0 to 280 and Instructions up to 20,000;
template setup text 0 to 20,000.

## API

`/v1/workspaces/:workspaceId/agents` (contracts in
`packages/contracts/src/agents.ts`, SDK `listAgents`, `createAgent` and the other agent methods). The workspace in the
path is the agent's home.

| Route | Permission |
| --- | --- |
| `GET /agents?filter=all\|yours`, `GET /agents/:id` | `sessions:read`; Only me agents only for their owner |
| `POST /agents` | `sessions:create`; Only me needs a person who is a member of the organization; `organization` needs an organization admin |
| `PATCH /agents/:id` (`expectedVersion` required) | `sessions:create`, and whoever made it or a workspace admin (a workspace API key without a person counts as an admin, as for bot templates), or anyone who can start chats there when its **Who can edit** is everyone ([Who can edit](#who-can-edit)); changing who can use or edit it stays with whoever made it and admins; changing it to `organization` also needs an organization admin |
| `DELETE /agents/:id` | `sessions:create`, and whoever made it or a workspace admin |
| `GET /agents/:id/revisions?cursor&limit` | `sessions:read` |
| `GET /agents/:id/chats?filter=yours\|everyone&direct&cursor&limit` | `sessions:read`; Only me chats and Slack DMs only for their owner; `direct=true` leaves out Slack threads that only mentioned the agent |
| `GET /agents/:id/slack` | `sessions:read`; also catches the agent up in the linked Slack workspaces |
| `PUT /agents/:id/slack/:connectionId` | `workspace:admin`; the older `open` field sets **Anyone in the organization** for the agent (turning it on needs an organization admin) |
| `DELETE /agents/:id/slack/:connectionId` | always `409 agent_slack_always_available`: there is nothing to turn off |
| `GET /agents/:id/slack/:connectionId/channels`, `POST .../intro` | `workspace:admin` |

### Who can edit

A shared agent's **Who can edit** (`editAccess`, migration
`1561_agent_edit_access.sql`) is `creator_and_admins` (whoever made it and the
workspace's admins) or `everyone` (also anyone in its workspace who can start
chats there). Agents made in Opengeni's own apps and by agent tools start as
`everyone`; a create request that leaves it out (`POST /agents`, a ready-made
agent's `POST /agent-templates/:key/agents`, `/bot-templates`) gets
`creator_and_admins`, as before the setting, and agents made before it keep
`creator_and_admins`, today's rule. It governs every edit of the agent: its
name, icon, Instructions, Learn from chats, Can use and Skills, through
`/agents`, `/bot-templates`, the SDK and agent tools; with `everyone`, that
includes the Instructions and Can use its automations run with. What it
remembers is Knowledge, governed by Knowledge's own permissions. Who can use it, Who can edit and
deleting it stay with whoever made it and admins (`viewer.canManage`). Each
edit rechecks the setting under the agent's row lock, so a concurrent change
to it can't be raced. An Only me agent stays its owner's whatever the setting
says. The agent page shows it as one row under Who can use it, read-only for
people who can't manage the agent. Triggers aren't agent edits: an automation
runs as its own owner, so anyone who may create automations can point one at
an agent they can use.

- Limits: name 1 to 120 characters, description up to 280, Instructions up
  to 20,000 (an older client's `firstMessage` too, which joins them). Validation is lenient (trimmed, clear
  messages); refusals carry `error.details.code` from `AGENT_ERROR_CODES`.
- Every change to Instructions adds a revision recording
  who made it; name and description changes are stored with the next one.
  Every change bumps `version`, including Slack availability a person
  changes; Opengeni adding the agent to Slack on its own, and recording the
  Memory collection once it exists, do not.
- Slack needs a shared (`workspace`) agent outside a personal workspace. When
  a shared agent is created, renamed or shared, its name is checked against
  every linked Slack workspace: a name Slack can't use is refused
  (`agent_slack_name_invalid`, 422) and so is a name another agent there
  answers to (`agent_slack_name_taken`, 409, with `connectionId` and
  `slackTeamName`); agents are never merged. A kept name is never rechecked, so
  older agents still save.
- An agent is available in every linked Slack installation at once
  (`agent_slack_single_install` is never returned any more).
- Leaving Slack (an agent made Only me) deletes its `agent_slack_installs`
  rows, and with them the agent's channel routes, user states, intro records
  and suggestions there; its older Slack threads lose their link to the agent
  (`slack_interactions.slack_agent_id` is set to null), so they no longer
  resolve to it once it is shared again.
- Making an agent Only me takes it out of every Slack workspace in the same
  transaction, under the agent's row lock (exactly like turning Slack off
  used to), so an agent can never be Only me and in Slack at once. Sharing it
  again makes it available again.
- `PUT /agents/:id/slack/:connectionId` takes the availability's own
  `expectedVersion`; a conflict reports that version as
  `details.currentVersion`. Each row of `GET /agents/:id/slack` has
  `availability`, or `unavailable` with the `AGENT_ERROR_CODES` value saying
  why not (Only me, personal workspace, or the name).

### Available everywhere

A shared agent outside a personal workspace is available in every Slack
workspace linked to its home workspace: each active Opengeni Slack app
installed there or shared with it by the organization
(`availableSlackBotConnectionMetadata`) with an active installation binding.
Availability is still one `agent_slack_installs` row per agent and
installation, because threads, channel settings and intros hang off it;
`apps/api/src/integrations/agent-slack-availability.ts` keeps the rows in
step:

- at once, when an agent is created or changed through `/agents`,
  `bot_template_save` or the older `/bot-templates` API, so the reply and the
  next Slack message already see it. The organization's older agents not in
  Slack yet are placed first, oldest first, so a new name never takes theirs;
- when a Slack installation reads its agents for routing
  (`loadSlackAgentsForConnection`), for every shared agent of the workspaces
  it is linked to that it is missing: agents that existed before, agents a
  compatibility path or an older release made, and Slack workspaces connected
  later. It runs at most once a minute per installation and process. When two
  such agents share a name, the older one gets it;
- when the agent's Slack rows are read (`GET /agents/:id/slack`).

An agent whose name Slack can't use, or that another agent there already
answers to, stays out of that Slack workspace and its page says why. Nobody
turns availability on or off; any member who may make a shared agent
(`sessions:create`) makes one people can ask in every linked Slack workspace,
including Slack apps the organization shares. Before, that took a workspace
admin. The older `/bot-templates` API still accepts names Slack can't use or
that clash; such an agent stays out of Slack and its page says why. Who may use it there is the agent's own
**Who can use it**: members of its workspace, or also linked organization
members when it is set to anyone in the organization. No migration: these are the rows turning Slack on always
wrote, and an older release reads them as turned on. During a rolling deploy,
servers on an older release may still refuse Only me for an agent in Slack,
show the old switch (which can turn Slack off), or show an agent in several
Slack workspaces as in one of them; a server on this release adds the agent
back within a minute.
- Memory (`memoryEnabled`) creates the collection when switched on: workspace
  scope for a shared agent, the owner's personal scope for an Only me one. It
  is best effort and may wait for review under Review-first.

### Anyone in the organization

**Who can use it: Anyone in <organization>** (`visibility: "organization"`)
lets every linked, full member of the organization use a shared agent from
chat integrations, even without access to its workspace. It replaces Slack's
per-installation "Organization members can use this agent in Slack" switch:
one setting on the agent, which Slack follows in every linked Slack workspace
and other integrations (Teams) read the same way.

- Choosing it, through the form, `POST`/`PATCH /agents` or the older `open`
  field of `PUT /agents/:id/slack/:connectionId` and the Slack agents API,
  needs organization administration: the organization's owner or one of its
  admins, signed in as themselves (or a literal `account:admin`). Narrowing it
  back needs only the usual edit rights. Making
  an agent Only me turns it off. Personal workspaces don't offer it, and an
  imported `.agent.json` is never opened on its own.
- Who may use it from an integration is unchanged from Slack's open agents
  ([slack-bot.md](slack-bot.md#open-agents)): on every message the
  integration must positively say the person is a full member of the
  connected team in a conversation only that team can see, their account
  there must be linked to an Opengeni person, and that person must be an
  active, full member of the agent's organization, read live. They are told
  once that the workspace's members can see what they say, and their chat
  runs as the agent's read-only service principal. The integration-neutral
  checks are in `apps/api/src/integrations/organization-agents.ts`
  (`agentOpenToOrganization`, `organizationAgentAskerPerson`); Slack's own
  team and conversation check stays in `slack-open-agents.ts`.
- Storage: `agents.organization_access` (migration 1379, default false) on a
  `workspace` agent, the only source since 1448
  ([Legacy drop](#legacy-drop)); the API says `organization`. Every write
  still keeps `open` on each of its installations equal to the column, for
  the previous release, which decided by `open` while an agent was in Slack
  (open only if every installation's was). Its changes during the rollout
  write the column too, so they hold here.

### Contract

Migrations 1380 to 1399, after the API switch is the previous release. Each
file that adds or drops a foreign key holds one key, so it locks the
referencing table and then the referenced one, the order writers take them in.

1. 1380 adds `agent_slack_installs.install_workspace_id` and copies it from
   `slack_agents.workspace_id`, and raises each
   agent's `version` to its legacy row's where that was higher (the legacy
   Slack agents API showed the greater of the two). A trigger on
   `slack_agents` fills the column for the previous release's writes during
   the rollout. 1381 adds its foreign key to `workspaces` `NOT VALID` and 1382
   indexes it concurrently.
2. 1383 to 1388 add the per-installation foreign keys `NOT VALID`, one table
   each (routes, interactions, user states, proposals, intro records,
   suggestions). 1389 then cleans up rows that would fail them, as each key's
   `ON DELETE` action would have: installation rows whose workspace is gone
   are deleted, chats and proposals naming an agent with no installation row
   for their connection are unlinked (kept), and such routes, user states,
   intro records and suggestions are deleted; a `NOTICE` reports the count
   per table. 1390 validates the keys, including 1381's.
3. 1391 to 1396 drop the foreign keys to `slack_agents`, one table each, and
   1397 drops the sync triggers.
4. 1398 and 1399 add unique indexes per installation (`connection_id`,
   agent, Slack person or channel) concurrently; the API writes against them.

The contract release no longer wrote `bot_templates` or `slack_agents`. It
only deleted an agent's leftover `slack_agents` row when it renamed the agent
or removed the agent or one of its installations: the release before it still
inserted those rows, and a stale one (its id or old name) would have refused
it turning the agent on again in an installation it left, or reusing a freed
name. It skips that once the legacy drop has removed the table. The per-agent
unique keys `slack_agent_user_states_agent_user_uq` and
`slack_agent_intro_posts_agent_channel_uq` stay until the legacy drop because
the previous release names them in `ON CONFLICT`. Until then, the same Slack
person (Enterprise Grid) or shared channel (Slack Connect) in two installations
of one agent hits them, and that installation's hint, open notice or intro
record counts as already made. The legacy drop removes them.

Upgrade requirement (self-hosted and embedded deployments included): apply
the contract only when every running binary already contains the API switch
(#7274, with #6922, #7000, #7156, #7281, #6998 and #7275), so upgrade through
such a release first. Rolling back past the API switch is not safe once the
contract is applied: older binaries rely on the dropped triggers and foreign
keys, and their legacy writes would fail the new keys.

The API switch release itself (the previous release, during the contract's
rollout or after a rollback to it) still finds an installation's workspace
through `slack_agents`, which the contract release no longer writes. An agent
the contract release turned on in Slack therefore falls back to its home
workspace there, and an
agent in several installations is seen only through the installation it
joined first: in the others a pick from a route card answers that the agent
is gone ("That agent no longer exists"), the legacy Slack agents item routes
answer 404 for an agent whose installation lives in another workspace, and
turning it on in another installation is refused. A previous release that
has the agent page's Move here (the one-Slack-workspace limit) offers it for
such an agent; using it deletes the other installation's channel settings,
which this release then adds back empty. These are accepted rollout and
rollback effects: they fail closed (refuse or hide, never widen access) and
end when this release serves again.

### Legacy drop

Migrations 1437 to 1447, after the contract is the previous release:

1. 1437 adds `CHECK (install_workspace_id IS NOT NULL) NOT VALID`; 1438
   validates it; 1439 sets the column `NOT NULL` (no scan, thanks to the
   validated check) and drops the check. There is no second copy: 1380, its
   fill trigger and the contract's own writes leave no row without the
   workspace. Should a row still lack it, 1437 repairs it first, so 1438
   can't fail: it sets the Slack connection's workspace (the installation's
   own workspace, what the API writes) and removes a row whose connection has
   none, as turning Slack off there would (the API places a shared agent again
   in every linked Slack workspace). A `NOTICE` reports both counts. It lifts
   FORCE row-level security on `agent_slack_installs` for this, and on
   `connections` only when a row needs repair.
2. 1440 and 1441 drop the per-agent unique keys, so the same Slack person or
   channel in two installations of one agent gets a record in each.
3. 1442 to 1444 drop `slack_agents`'s own foreign keys, one referenced table
   per file, each locking the referenced table first and then `slack_agents`,
   the order a cascading delete takes them in. 1445 drops `slack_agents`,
   locking only it (and stops if a foreign key is left), and 1446
   `bot_templates`, locking `workspaces` first (no `CASCADE`: nothing
   references them); 1447 drops
   the sync and fill trigger functions. During 1443, a workspace or account
   delete that reaches `slack_agents` through its own cascade can still
   deadlock with it; PostgreSQL aborts one side and the file is safe to
   rerun. The contract release's delete of a leftover `slack_agents` row
   touches none of the referenced tables, and once the table is gone it
   skips the delete. The explicit locks put 1442 onwards in the release's
   maintenance span, and each of 1442 to 1444 and 1446 can hold up readers
   of the referenced table for up to two 5 second lock timeouts, one per
   lock it takes (dropping such a key locks it anyway).

Readiness no longer lists the two tables or the functions. The compatibility
layers below, `?botTemplateId=` links and `slack-agent:<id>` principals keep
working: they never needed the legacy rows.

The same release takes two more contract steps:

- **Anyone in the organization** (1448): `agents.organization_access` becomes
  the only source. 1448 copies onto it the value the previous release read
  while an agent was in Slack (open only if every installation's `open` is),
  as the migration owner with FORCE row-level security lifted on `agents` and
  `agent_slack_installs`; a `NOTICE` reports the count. Nothing reads `open`
  any more. Every write still sets `open` on each of the agent's
  installations to the column, because the previous release reads it: if it
  stopped, closing an agent here would leave it open to that release's
  servers. A later step stops writing and drops it. Every change the
  previous release makes during the rollout writes the column too, so it
  holds; a raw `open` change alone no longer counts.
- **First message** (1449 to 1452; [One text](#one-text)): every revision's
  older First message is joined to its Instructions and emptied. 1449 adds
  the revision bounds again with Instructions up to 40,022 characters (the
  most the join makes) `NOT VALID`, 1450 validates it, 1451 drops the old
  20,000-character check, and 1452 joins, as the migration owner with FORCE
  row-level security lifted on `agent_revisions`; a `NOTICE` reports the
  count. The `first_message` column stays, empty, for the previous release
  until a later step drops it.

Rollback past this release: a binary older than the contract would find
`slack_agents` and `bot_templates` gone and must not run (the contract's
upgrade requirement already rules that out). The contract release (the
previous one) keeps working: it never wrote or needed the legacy tables,
reads `open`, which stays equal to the column, and shows the same
Instructions, since it joined the First message the same way.

### Model

An agent can have its own model and its own reasoning level (`model` and
`reasoningEffort`; migration `1939_agent_model.sql`). They are two settings:
either may be set without the other, so an agent can stay on the workspace
default model and still reason harder. Both are null by default, which
follows the workspace default as every agent did before the settings.
`POST /agents` and `PATCH /agents/:id` accept them; anyone who may edit the
agent may change them. A model must be one the workspace's catalog lists and
its model policy allows, the same check a chat or an automation that names it
passes, and is stored under its canonical id; anything else is a 422. A
reasoning level sent together with, or for, the agent's model must be one
that model offers (422 otherwise); without a model any level is accepted,
because the default model differs by person and over time. Changing the model
keeps the level when the new model offers it and otherwise goes back to that
model's own default. `model: null` leaves the level, and
`reasoningEffort: null` leaves the model.

The agent's model is the first step of the default for new work that names
no model (`resolveDefaultSessionModel` in
`packages/core/src/default-session-model.ts`): a top-level `POST /sessions`
with `agentId` and no `model` (the app, Slack and the API alike), and a run of
an automation whose `agentConfig` has an `agentId` and no `model`, which
covers every trigger added from the agent page. It applies while whoever the
work runs as can select the model (the caller, or the automation's owner);
when the workspace has since dropped it, its provider isn't connected for
them, or their plan can't run it, the ordinary default applies instead, so a
chat or a run is never refused for it. The result is frozen on the chat or
the run like any other default. A new Slack chat normally names the person's
last model; with an agent that has its own model or reasoning level it names
none, so the agent's apply (a model the person chose in their new-chat draft
still wins). The agent's reasoning level goes with
whichever model that work runs on: its own model, or the ordinary default
(`withAgentReasoningEffort`). A level the model doesn't offer comes down to
the highest it offers at or below it, else the level the work would have had
anyway. An explicit model always wins: a request or an automation that names
one reads neither the agent's model nor its level. A child chat bound to an
agent (delegation) still inherits its calling turn's model and level, as
before.

The agent's Settings page has a **Model** section: its title, "For its
chats and automations, unless one chooses another." under it and the
composer's model picker beside it (no "Model" row repeating the title).
The picker lists "Workspace default" first, even when no model can be
chosen, so a pinned model can always go back to the default. Its Thinking
choices start with **Default**, which clears only the agent's own level and
keeps its model; the others pin a level of the agent's model, or of the
workspace default model when it has none. A saved level the model doesn't
offer says which level is used. The new-chat composer shows the
agent's model and level when a chat starts with it, until the person chooses
another, and returns to the workspace default when they go back to Opengeni.
An automation that follows the default shows its agent's model and level in
its form, and its page says "Agent's model".

### Chats bound to an agent

`POST /sessions` takes `agentId` (an agent the caller can see; Only me agents
only for their owner and only in Only me chats, which is the default when
`visibility` is omitted, otherwise `agent_requires_private_chat`). A child
chat can be bound too: that is delegation (below); `agent_child_chat` is no
longer returned. The chat gets
`sessions.agent_id` and `agent_prompt_revision` = the agent's current
revision, so its Instructions reach the model through the worker's agent layer
([run lifecycle](run-lifecycle/agents.md#agent-instructions)). Agents have no First
message; the app selects the agent and leaves the composer as it is. Slack agent chats are bound the same
way and no longer copy the agent's Instructions into `sessions.instructions`;
the Slack-specific text (how the chat was reached, the other agents, handoff)
stays there. Post identity and an agent's chat list use `sessions.agent_id`,
falling back to the chat's Slack interaction (`slack_interactions.slack_agent_id`)
for older chats; caller-set metadata never names the agent. A chat list never
includes Site viewers' chats.

An Only me agent serves only its owner's Only me chats. Such a chat cannot be
made shared (`PUT /sessions/:id/visibility` refuses with
`agent_requires_private_chat`), and the worker reads its Instructions only
while the chat is its owner's Only me chat: shared chats with it (including
chats of an agent later made Only me) continue as plain chats. An Only me
agent needs Only me chats enabled in the organization to be used.

### Repositories

An agent can have GitHub repositories of its own (`agents.repositories`,
migration 1986, a jsonb list defaulting to empty, so the column add is
rolling-safe and old agents have none). They are chosen once on the agent,
and every new chat of the agent opens all of them: chats people start with
it, scheduled and event runs of its triggers, Slack chats and delegated
chats. A run that continues a chat of the agent (one chat for the trigger, or
an existing chat) attaches the ones the chat lacks before its turn. A job
that spans several repositories needs one trigger, not one per repository.

- API: `repositories` on create, template add and `PATCH /agents/:id` (which
  replaces the list) takes `{ githubRepositoryId, githubInstallationId }`
  items, at most 10 (`AGENT_REPOSITORIES_MAX`; each one is cloned when a chat
  starts, so the list stays small enough for a quick start). Agents return
  them as `{ fullName, githubRepositoryId, githubInstallationId,
  defaultBranch }`. A new one must be in the workspace's GitHub connection
  (`listWorkspaceGitHubRepositories`) and is stored with GitHub's own name,
  ids and default branch; a client's name or branch is ignored. One the agent
  already has is kept as stored even when the connection no longer lists it,
  so an unrelated change never fails on it. Otherwise the save is refused
  (422) naming the missing ones (`apps/api/src/agent-repositories.ts`).
  Whenever a save reads the connection (it adds a repository), every
  repository the connection lists is rewritten with GitHub's current name and
  default branch, so a renamed one catches up. Adding a repository needs
  `github:use`, as the repository picker does (403); keeping or removing one
  doesn't. A GitHub outage while reading the connection answers 502, and an
  installation GitHub no longer grants 409, as the repository list does. The
  web app sends `repositories` on create only when some are chosen, so a new
  client still creates agents on an older server.
- Chats: when a chat is created bound to the agent, the agent's repositories
  are added after the chat's own resources in the same transaction
  (`agent-session-repositories.ts`), each as the repository picker binds one
  (default branch, default folder, `optional`, so one that can no longer
  clone leaves the chat going). Only those the workspace's GitHub allowlist
  offers now through the installation saved with them are added, with the
  same installation authority check the attach uses. One the chat already has
  (any ref, or the same GitHub repository id under another name), one a
  parent chat removed (matched by GitHub repository id, so a rename doesn't
  bring it back and another repository that reuses the name isn't blocked;
  by URI when either has no id), and one whose folder another
  resource uses are skipped. Someone can still remove one from a chat.
- Continued chats: a scheduled or event run that continues a chat of the
  agent attaches the agent's repositories the chat lacks, as the scheduler
  (`continuedAgentChatRepositoryResources`, read before the transaction;
  `attachScheduledEventRepositories`), inside the locked transaction that
  admits the run and queues its message (`prepareSource`), in dispatch and in
  queued-run recovery. A busy or paused chat that refuses the run gains
  nothing, and an admitted run never wakes, or is retried, without them. The
  allowlist is checked again, one a person removed from the chat stays
  removed (by GitHub repository id, under any name), and one the chat has
  under another name is not added twice. Messages in an ongoing chat (a Slack
  thread, say) don't add any; a new chat does.
- GitHub triggers: a GitHub trigger of an agent with repositories that names
  no repositories itself (no `equals`, `in` or `contains` condition on
  `data.repository.full_name`) starts only for events about one of them, by
  GitHub repository id (`agent-trigger-repositories.ts`, in
  `queueMatchingEvents`); an event about no repository is never held back. A
  trigger that names its own keeps them, and an agent without repositories
  starts in every repository, as before. A trigger with only a `not_in`
  condition (an older release's exclusions) keeps it and is also held to the
  agent's repositories. The event's own repository is still checked out as
  above, and is skipped when the chat already has it under another name.
- Schedules ask for no repository; the run's chat opens the agent's. The
  worker's recovery check accepts, for an agent's run, any repository
  attached the agent's way (optional, GitHub App bound, default folder), since
  the agent's list may change between creating the chat and recovering it
  (`sessionResourcesMatchEventRun`).
- On or off: each repository has `enabled` (absent means on, so nothing is
  migrated). One that is off stays on the agent, but `agentRepositoriesToAttach`
  skips it, so no new chat, continued run or readiness check counts it, and a
  GitHub trigger held to the agent's repositories doesn't start for events
  about it; with every one off such a trigger starts for none (only events
  about no repository), never again for every repository. A trigger that
  names its own repositories keeps them. Like removing one from the agent,
  turning one off doesn't take it out of a chat that already has it (a
  reusable automation's chat, say): the chat can't tell it from one a person
  attached, and its folder may hold work. The page says so ("Chats that
  already have one keep it."). `PATCH /agents/:id` takes `enabled`
  per item; an item that omits it keeps the agent's stored state (a new one
  is on), so an older client's save doesn't turn one back on. Off is stored
  as `enabled: false`, on without the field. Turning one on or off is not
  adding one and needs no `github:use`. A trigger that names its own
  repositories still doesn't start for an event about one of the agent's
  that is off (`agentTriggerRepositoriesOff`). A schedule of a ready-made
  agent that needs a repository can't be turned on while every one is off
  ("Its repositories are all off. Turn one on under Repositories first."),
  and the Enable page and Add automation dialog say so first. During a
  rolling deploy the previous release ignores the field: it opens a
  repository that is off and drops the field when it saves the list.
- Older data: nothing is migrated. A schedule saved with a repository keeps
  opening it (plus the agent's), and a trigger narrowed with `equals`, `in`,
  `contains` or `not_in` keeps its condition; an agent without repositories
  behaves exactly as before.

In the app, the agent page's **Repositories** section (`agent-repositories.tsx`,
after When it works) lists them, one row each with the same switch the
triggers above have and Remove in the row's ⋯ (`agent-row-controls.tsx`, also
used by every trigger, suggestion and Slack row, so every ⋯ and switch sits
in the same place and removing is one step away), and the same + on its
title as When it works, opening a search over the repositories the
workspace's GitHub shares; each change saves at once. Its description says
when some or all are off. A repository GitHub shares again through a new
installation gets a **Reconnect** link under its row. Someone who can't edit
the agent sees the switches disabled, with the reason, no +, and Remove in ⋯
unavailable with why. It shows when the agent has repositories, or when the viewer may edit
it, GitHub shares some and it is either made from scratch or a ready-made one
whose template sets `setup.repository`. When the template's repository is
`required` and the agent has none (added from its preview page or
Capabilities rather than Enable), the section reads "Choose at least one: it
needs a repository to work on."; Enable itself won't finish without one.
When there is no repository to choose, editors of such an agent still see
the section, saying why: GitHub isn't connected ("Connect GitHub to choose
one.", with **Connect GitHub**, which opens the GitHub connection, for people
with `github:manage`; others read "Ask an admin to connect GitHub."), this
server has no GitHub App ("This server isn't set up for GitHub."), it is
connected but shares none ("GitHub doesn't share any with Opengeni yet."), or
they lack `github:use` here. A person who re-attaches a removed repository
clears every removal record of it, under its GitHub id or its URI. The GitHub
id is read from either connection: the GitHub App's `githubRepositoryId` or
Your GitHub's `repositoryId`, so a repository removed through one is still
known when the agent attaches it through the other. The
agent form has the same picker (before Starts when), and Enable has a
**Repositories** row.

### Memory

One switch, "Learn from chats" (`memoryEnabled`). On: the agent has its
own Knowledge collection and its chats may read its other shared chats
(`slack_agent_chats`). Off: neither. New agents start with it on in the app
form, from a chat (`bot_template_save`) and from Slack; existing agents keep
their setting, and the API's `CreateAgentRequest.memoryEnabled` still
defaults to off when omitted. The rules live in
`packages/core/src/domain/agent-memory.ts` and are enforced by the tools:

- Every chat of the agent with Knowledge tools reads its Memory, including
  entries still waiting for review (`view: needs_review`), which it is told are
  unreviewed.
- Only chats whose audience matches the collection write to it: a shared
  agent's shared chats, or an Only me agent's owner in a private chat. Private
  chats (Slack DMs included) of a shared agent, chats with Memory scope off and
  open-use chats only read. `knowledge_save`, `knowledge_archive` and
  `task_note_promote_knowledge` refuse such a write
  (`agent_memory_read_only`) when it names the collection or a collection
  inside it as a group, is the collection, or changes an entry in either. A
  worker a chat started is checked as its root chat's.
- A Slack DM is private through its Slack interaction while its session row is
  shared, so anything it saved would land in workspace Knowledge. An agent's
  Slack DM therefore saves no Knowledge at all (`agent_memory_read_only`),
  including `knowledge_retain_message` and `knowledge_retain_file`; it may
  still archive outside the agent's Memory. This closes the old leak,
  where Slack agents were told to save with workspace scope from DMs too.
- With Memory off, nothing is saved into the collection, `knowledge_search`
  and `knowledge_browse` on it and `knowledge_get` of it or its direct entries
  are refused (`agent_memory_off`; collections nested inside it stay ordinary
  workspace Knowledge), and `slack_agent_chats` lists nothing.
- `slack_agent_chats` never lists Only me chats or Slack DMs.
- An Only me agent's Memory and other chats are only for its owner's Only me
  chats; a shared chat with it (one shared later, or after the agent became
  Only me) runs as a plain chat: reads of the collection are refused and
  `slack_agent_chats` lists nothing.
- The chat is told its collection and whether it may save when it starts:
  Slack agent chats in their Slack instructions, app chats in their own
  instructions, which also get `slack_agent_chats`. The guidance is fixed when
  the chat starts; the tools apply the agent's current switch. When an app
  chat's own instructions leave no room, the guidance is left out rather than
  cutting them.

### One text

Agents used to have a second text, a First message the app put in the
composer. Now Instructions are the one text saying what an agent does, and
the First message is read as part of them: `agentInstructionsWithFirstMessage`
(`@opengeni/contracts`) joins it after the Instructions as its own paragraph
led by "When a chat starts:" (it was what a new chat opened with, so it stays
something for the start of a chat rather than a standing rule), unless they
already contain it. Since migration 1452 every stored revision is joined
that way ([Legacy drop](#legacy-drop)), so reads take the Instructions as
stored; `first_message` stays, empty, until a later step drops it:

- Every read (the API, the editor, Slack, a chat's agent layer) shows the
  Instructions; `firstMessage` is always empty and `hasFirstMessage` false
  (both kept for older clients).
- A First message sent with a change joins the Instructions in the new
  revision, even when together they pass the 20,000 characters a person can
  write (the database allows up to 40,022). Rollout: the previous release
  still keeps the two apart in that one case, so such a revision written by
  it during the rollout keeps its First message unread until that later
  step joins and drops it.
- A `firstMessage` from an older client, `bot_template_save`'s older
  `firstMessage`/`setupInstructions`, and `/bot-templates`
  `setupInstructions` all become Instructions. The legacy `bot_templates`
  and `slack_agents` rows are no longer written ([Contract](#contract)).
- A chat with an agent whose current revision has a First message gets it as
  part of its Instructions from then on.
- Rollback: the previous release reads agents stored this way as
  Instructions with no First message, and keeps working.

### Compatibility

`/bot-templates`, `/integrations/slack/agents`, the MCP tools
`bot_template_save` and `slack_agent_*`, `?botTemplateId=` links and
`slack-agent:<id>` principals keep working on top of `agents`:

- Bot templates list the agents the reader can see that were made as
  templates, with their Instructions as `setupInstructions` (the old gallery
  opens a template in a chat not bound to the agent, as composer text). Get,
  change and delete by id work for every agent. A new or changed template's
  `setupInstructions` are its Instructions.
- `bot_template_save` ("Make this an agent") creates an agent from the chat
  with standing `instructions` (the older `firstMessage` and
  `setupInstructions` arguments join them), shared like the chat it was made
  from, with Memory on and its collection saved by the chat's live turn (under
  that chat's Agent learning). Its result's `memory` says whether that
  collection is `ready`, `pending_review`, `learning_off` or `not_saved`.
- `bot_template_save` checks a shared agent's name against the linked Slack
  workspaces like `POST /agents`, makes it available there, and returns
  `slack: [{ slackWorkspace, ask, where }]` (`ask` is, for example, `@Opengeni
  Staging Growth analyst`), so the chat can tell the person how to ask it.
- Slack agents are the agents available in that installation, one record
  per installation (an agent in two installations shows in both lists, with
  the agent's own `version`). Item routes take `?connectionId=` for the
  installation; channels and intros of an agent in several installations
  need it (`slack_agent_installation_required`), unless exactly one of them
  belongs to the path workspace, which is then used. Open use is the agent's own
  and changes it in every installation. Deleting one through the old
  endpoint deletes the agent: a shared agent can't leave only one linked
  Slack workspace.

### Starts when, Can use, Memory and Skills

An agent is set up from its page; these fields are on the agent (migration
1517: `tool_permissions`, `skills`, `template_key`) and in `Agent` /
`AgentSummary` (`toolPermissions`, `skills`, `templateKey`, defaulting to
empty for older servers). `PATCH` replaces `toolPermissions` or `skills` as a
whole.

- **Starts when**: the agent's triggers are ordinary automations with
  `agentConfig.agentId` (an agent's `scheduled_tasks_create` call may give
  `agentConfig.agentName`, a name or id, which the tool resolves like
  `session_create`'s `agentName`), in any chat mode. A chat the scheduler starts
  (`new_session_per_run`, or the first run of `reusable_session`) is bound to
  the agent (its Instructions, Memory and Can use), created as the task with
  the task owner's access to the agent (`agent.subjectId` on session create),
  so Only me agents work in their owner's Only me automations. A chat's agent
  never changes, so changing a `reusable_session` automation's agent clears
  its chat (`reusableSessionId: null`); the next run starts a new chat with
  the new agent. The task records the chat it left in
  `metadata._opengeniAgentChatChange` (`{ sessionId, agentId, changedAt }`,
  `SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY`), the edit writes the audit
  event `scheduled_task.agent_chat_changed`, and the automation form says so
  with a link to the previous chat. `existing_session` keeps the agent and
  needs a chat bound to that agent (`sessions.agent_id`) that the owner can
  control; any other chat is refused with 422 "That chat isn't with this
  agent", and the form marks such chats "Not a chat with this agent". Saving
  checks the agent is one the owner can use, against the automation's agent,
  run mode, chat and visibility after the edit. Any trigger type in the catalog works,
  including types added later, because the trigger is the automation's own.
  Event runs keep the automation limits: the chain limit, the storm guard
  (`maxRunsPerHour`) and usage limits. Each event starts at most one run per
  agent and owner: when several of a person's (or the workspace's)
  automations of one agent match it, one takes it (not one held back by the
  storm guard or a known blocker, then the oldest), and one left with none of
  the delivery's events records a skipped run with reason
  `duplicate_agent_run`, once per streak. The page lists the automations with
  an on/off switch (pause/resume) and remove, then the ready-made ones not
  added yet, in one flat list on the page (no box, no "Suggested" label), the
  ones that are on first. The agent pages, form and Enable flow call them
  automations, the Automations page's word; "trigger" stays in code names and
  for a GitHub event inside an automation. **Add automation** opens a small
  dialog on the page (`agent-trigger-dialog.tsx`, the picker in
  `agent-trigger-picker.tsx`, pure parts in `agent-trigger-model.ts`). Its
  picker is built from the source catalog the Add a source page uses
  (`eventSourceChoices`), so it names no kind itself: **Schedule**, each of
  the person's event sources (and ready ones they can use without adding,
  such as This workspace; one that is off or needs attention shows greyed
  with why and keeps its kind from being offered again), then every kind they can still add, including
  **Create a webhook**; each shows its app's logo, or its glyph or initial.
  A kind added to the catalog, or a source of a kind the client doesn't
  know, shows up with no change here. Picking a source shows its events and
  optional conditions; picking a kind not added yet shows its setup step in
  place: Opengeni adds GitHub, Slack or This workspace right there, a
  webhook is created right there and shows its URL and signing secret, a
  webhook from an app (Linear, Sentry, Tailscale, Azure Monitor or another app)
  is created right there and then shows its URL with one field for the secret
  that app shows (for an app that can't sign, such as Azure Monitor, the secret
  the person added to the URL) and **Save <secret>** (sent once with `updateEventSource`, stored
  encrypted on the source like the Add a source page does, never returned or
  shown again; afterwards the dialog says only "<secret> set." with
  **Replace**, which only the source's owner or an admin sees; a webhook
  still blocked waiting for its secret can be picked by them to paste it),
  GitHub not yet connected to the
  workspace makes **Connect GitHub** the one action (Connected tools), and
  any other kind (Gmail's mailbox to connect or pick, an MCP server to pick)
  makes **Add <source>** the one action (the Add a source page). A GitHub
  trigger's **Repositories** (`agent-trigger-repositories.tsx`) are the
  agent's own [repositories](#repositories) (the default; for an agent without
  any, all the GitHub connection reaches) or some of them, chosen to narrow it,
  saved as a `data.repository.full_name` condition (`equals` or `in`, at most
  50) on each GitHub trigger; an automation with a new chat per run keeps no
  repository, and one that continues a chat keeps the chosen ones. A trigger
  on a schedule asks for no repository: its runs open the agent's. The condition
  names the repository, so it stops matching once the repository is renamed
  or transferred (choose it again then). Each new-chat run of an agent's trigger
  also checks out the repositories its GitHub events are about (at most 5): the
  worker attaches each, after the chat is admitted and before its first turn,
  only when one of the workspace's own GitHub App installations offers it in
  the allowlist, through the ordinary attach (`attachSessionRepositoryResource`),
  which checks the allowlist again. Other automations keep only the
  repositories they were saved with, and so does an agent's trigger that has
  a repository of its own (a schedule saved with one before agents had
  repositories keeps opening it). The worker asks GitHub, through the allowlisted
  installation, to resolve the event's `owner/name` and attaches it only when
  GitHub's id is the allowlisted one, with GitHub's name and default branch
  (event data can come from a test event), as the scheduler, so a repository
  someone removed from the chat stays removed. Migration 1556 gave agents' GitHub
  triggers saved with one repository (before they named it in a condition, so
  they fired for every repository) an `equals` condition for it; other
  automations were left as they are. The **Note** is
  optional: each run gets the event and the agent's Instructions do the
  rest (an empty note sends "Handle this event." or "Do your scheduled
  work."). **Chat** (`agent-trigger-chat-field.tsx`) says where runs go:
  **New chat each run** (the default, `new_session_per_run`), **One chat
  for this trigger** (`reusable_session`) or **An existing chat**
  (`existing_session` with `targetSessionId`, offering only chats started
  with this agent, read through the server's agent filter
  `GET /v1/workspaces/:id/agents/:agentId/chats?filter=everyone&direct=true`, the
  same list the automation form offers); the dialog's description says which. It saves
  through `createScheduledTask` with `agentConfig.agentId`, named
  `<agent>: <when>`, and with an explicit `visibility`: `private` for an
  Only me agent, otherwise `workspace` (never the organization's default
  for new schedules). The server's rules for who may create a shared
  automation still apply; a refused one says so in the dialog. **Open full
  form** opens the automation form with `?agent=<id>&returnTo=agent`, plus
  `?source=<id>` for the source picked, for every other setting, with the
  note and chat choice (in history state, `agentTriggerStart`, so the note
  never enters the address); its back link, Cancel and Save
  return to the agent's page. The automation form's **Chat** row starts
  with the chat composer's agent picker, so an automation's agent can be
  changed (or removed) there; the change is saved like any other edit
  (`agentConfigPatch.agentId` for an existing chat).
  The list comes from the server
  (`GET /v1/workspaces/:id/scheduled-tasks?agentId=<id>`, SDK
  `listScheduledTasks({ agentId })`), which filters on
  `agentConfig.agentId`; a server without the filter ignores it and the page
  then filters what it got.
- **Can use**: rules `{connector, tool, permission}`. `connector` is a
  connection's server id, a provider domain such as `github.com` (any
  connection to that provider; what ready-made agents use), or `*`; `tool` is
  a tool name or `*`. The most specific rule wins (server id, then domain,
  then `*`; an exact tool over `*`; ties take the strictest), see
  `agentToolPermissionFor` in `@opengeni/contracts`. Rules only make chats
  stricter: **Ask first** and **Block** raise the decision the connection's
  own tool permissions give (`minimumDecision` on the connector action
  ledger), and **Allow** follows the connection. They apply to every call
  that goes through the connector action policy: native connectors,
  Opengeni's own GitHub tools (`github_app`, `github_personal`, which a
  `github.com` rule names), MCP servers, gateway (Codemode) calls and Codex
  Apps, which now goes through the same approvals with a default of Allow. A
  blocked tool is refused with a reason, not hidden. A chat follows its own
  agent and every agent above it, taking the strictest choice: an agent's
  workers follow its Can use, and a delegated chat follows both its own
  agent's and the caller's, so handing work over never drops a restriction.
  In an unattended run Ask first refuses the call, as approvals do there.
  When a rule is what made a call ask or blocked it, the refusal names the
  agent and its rule (`blocked by the agent "Triage" (its Can use rule
  blocks pull_request_merge of github.com)`), and the call's record keeps it: `agentRule`
  (`{agentId, agentName, connector, tool, permission}`) on `ToolActionReview`
  and `connector_action_requests.agent_rule` (migration `1531`). The other
  fields are unchanged (`reasonCode` stays `blocked_by_default` or
  `asks_by_default`), so older clients show the same refusal as before.
  Codex Apps calls carry no provider domain: rules name them by the
  `codex_apps` server id or `*`. A rule a release can't fully read (such as
  a permission added later) asks first rather than being ignored. The
  page lists only the connections that have a rule, each with the logo the
  chat composer's Connectors picker shows (`connectionLogoResolver`: the
  catalog entry's logo, else one filed under its provider's domain, else the
  name's initial), with its all-tools choice and any tool set on its own;
  **Choose per tool** lists the rest of its tools, and choosing the reset
  option ("Connection's approvals") removes a rule. **Add connection** picks a connection from a searchable
  list with logos (the workspace's enabled connections, one per rule key,
  plus **GitHub** for Opengeni's own GitHub tools, rules on `github.com`,
  unless a connection already covers it), then all its tools or one tool,
  then Allow, Ask first or Block. Rules for connections not listed (another
  person's, or not set up yet) still show, named by their key, and can be
  changed or removed.
- **Cloud identities** (`cloudIdentities`, migration `1999`:
  `agents.cloud_identities`): for each cloud whose workspace has more than one
  [cloud identity](credentials.md#more-than-one-identity-per-cloud), Can use
  shows a row to pick **Workspace default** or one of them by name
  (`{ aws?, azure?, gcp? }`, identity ids; `{}` by default, and older servers
  return none). A chat uses exactly one identity per cloud: its nearest
  agent's choice (its own agent, else the nearest chat above it with one, so
  workers use their agent's choice), else the workspace default; an agent set
  to Workspace default gets the default even when the chat that called it
  chose another. When the choice can't be read, the turn runs without cloud
  identities rather than with the default. A choice must name an identity
  of that cloud in the agent's workspace (otherwise 400); a choice whose
  identity was later removed is kept, so other edits still save, and its chats
  use the default meanwhile. `GET /agents/cloud-identities` (`sessions:read`;
  SDK `listAgentCloudIdentities`) lists the workspace's identities by name,
  each cloud's default first, with no cloud settings. This is a convenience,
  not a security boundary: anyone who can edit an agent can pick any of the
  workspace's identities, and a separate workspace is the boundary.
- **Memory**: **Learn from chats** plus the entries of the agent's
  Memory collection, each editable and removable (Knowledge entry save and
  archive).
- **Skills**: a short list of the Skills it relies on, each shown by its
  name and short description and linked to the Skill's page. One searchable
  list adds another (name and short description; ones already chosen are not
  offered). A chosen Skill is saved by its key and shown from the workspace's
  Skill catalog (matched by key, then by title), so a Skill written in
  Opengeni shows its name, never its generated `authored-<id>` key; a
  reference no Skill here matches says so. It is a note for the people
  setting the agent up: every Skill stays available to every chat, so there
  are no per-Skill switches.

Not in self-hosted deployments without these pieces: Codex Apps rules need
the Codex Apps deployment flag, Slack lines need the Opengeni Slack app, and
the GitHub row only has an effect with the GitHub App or Your GitHub set up.
Writes through `git` and `gh` with Your GitHub follow Can use too: a
`github.com` or `github_personal` rule applies to the GitHub action each
write maps to (for example `pull_request_merge` for `gh pr merge`). `gh`
and GitHub API reads are refused when the agent chain blocks every built-in
GitHub read tool (for example a `github.com` `*` Block rule). A read can't
be mapped to one tool reliably, so a Block on a single read tool applies only
to Opengeni's GitHub tools, and Ask first isn't applied to reads (the gateway
has no read approvals; `gh` would fail rather than wait). `git clone` and
`git fetch` aren't checked: the chat's own checkout needs them.

### Ready-made agents

`GET /v1/workspaces/:id/agent-templates` lists ready-made agents and
`POST /v1/workspaces/:id/agent-templates/:key/agents` (`{name?, visibility?}`)
adds one as an ordinary agent with `templateKey` set (SDK
`listAgentTemplates`, `createAgentFromTemplate`). They are content files in
`packages/core/src/agent-templates/*.agent.json` (schema `AgentTemplate`),
listed in gallery order in its `index.ts`: Triage, Bug fixer, PR reviewer,
CVE scanner, Incident responder, Dependency updater, Product analyst, Optimizer
and Knowledge curator. Each has
instructions written for autonomy with judgment (pick up work with what they
can reach instead of asking for setup first, hand off to another ready-made agent by name only when it exists here,
and involve a person only when blocked or a decision needs one), suggested Can use rules
(each blocks merging a pull request, through a GitHub connection or
Opengeni's own GitHub tools) and suggested triggers:

| Agent | Does | Works well with | Suggested triggers |
| --- | --- | --- | --- |
| Triage | Sorts new issues and reports | Bug fixer | A GitHub issue opens; a new message in a Slack channel; a Linear issue is created |
| Bug fixer | Reproduces and fixes a bug in a pull request | PR reviewer | An issue is labelled `bug` |
| PR reviewer | Reviews pull requests with the bundled `code-review` Skill, and again after new commits. Posts a "Reviewing" comment when it starts and edits it into a one-line result | None | A pull request opens, is ready for review, is reopened or gets new commits, one run per pull request after 30 quiet seconds; someone on the team mentions it on a pull request (one click) |
| CVE scanner | Checks lockfiles and container images against known advisories (GitHub advisories, or osv-scanner or trivy in its sandbox), ranks by reachability and severity, fixes safe upgrades in one pull request, reports the rest | PR reviewer | Every Monday at 08:00; a pull request opens or is ready for review |
| Incident responder | Gathers logs, metrics and recent deploys from connected tools, posts the cause and a mitigation, and opens a pull request with the fix when the cause is in code it can reach, on its own branch (never the default branch; it never merges or deploys). Its Can use blocks merging only; the repository's branch protection limits other writes | | Any event on a webhook (`*`, for alerts from monitoring); a new message in a Slack channel |
| Dependency updater | Batches patch and minor upgrades into one pull request a week | PR reviewer | Every Monday at 09:00 |
| Product analyst | Reads product analytics in PostHog and writes a short weekly report of what changed and why | None | Every Monday at 09:00 |
| Optimizer | Finds the cost, performance and CI improvements worth making, opens pull requests for safe ones and proposes the rest | None | Every Monday at 09:00 |
| Knowledge curator | Drafts entries from selected sources and proposes fixes for duplicate or stale entries | None | Optional weekly Library review on Monday at 09:00 |

GitHub events carry no changed file paths, so CVE scanner's pull request
trigger fires for every pull request and its run stops at once when no
lockfile, dependency manifest or Dockerfile changed. The Agents page features
three of them, PR reviewer, Optimizer and Incident responder
(`FEATURED_READY_MADE_AGENTS`), each only while none here was added from it,
under the workspace's agents as **Ready-made** cards (each opening its
[guided setup](#guided-setup-from-the-agents-page)), for someone who can add
agents; **New agent** and New session feature the same. The others aren't
featured but stay available: agents added from them stay, and their setup
links (`/agents/setup?template=<key>`) and Enable links still open.
For a featured one, its Capabilities preview's **Add agent** opens the same
guided setup instead of adding it there, and an agent already added from one
finishes its setup in place: **Finish setup** connects the first missing
required connection and returns to the agent's page (or opens its Settings
when nothing is missing); it never starts a new setup or adds a trigger.
In a Personal workspace the guided setup doesn't offer events from Slack
channels, which never start work there; Slack updates through the person's
own Slack connection stay.
A new ready-made agent
is one more content file; the only product code that names any of them is the
featured list, onboarding's first-agent step ([Guided setups](#guided-setups)),
the engineering sidebar preset and the Knowledge menu’s curator shortcut. Suggested triggers are
never created on add: the agent page lists each, off, with a switch;
switching one on opens the same dialog filled in from the suggestion (its events,
conditions, note and name) so the person only picks the source and, for
GitHub, the repositories, then saves; a GitHub, Slack or This workspace source
it lacks is added on save. Its **Open full form** opens the automation form
at the suggestion (`?agent=<id>&agentTrigger=<n>&returnTo=agent`). A
suggestion marked `oneClick` needs no choices: switching it on
saves at once on the person's GitHub source (added first when GitHub is
connected), or opens the same dialog when anything else is missing. PR
reviewer's **Review when mentioned on a PR** is one: it listens for
`issue_comment.created` on pull requests and
`pull_request_review_comment.created` whose `data.comment.mentions_app` is
true (the comment @mentions Opengeni's GitHub App, as `@slug` or
`@slug[bot]`) and whose `data.comment.author_association` is `OWNER`,
`MEMBER` or `COLLABORATOR`; the App's own comments never start it. GitHub
neither suggests nor links an App's handle after `@`, so the agent's pages say
it: `GET /github/app` returns it as `mentionHandle` (`@<slug>`, also in
platform deployments, where `appSlug` stays null), and a mention trigger reads
"When someone mentions @opengeni-ai on a pull request", with "and says
“<agent name>”" when the trigger also needs the name. Without it (an older
server) the wording names the agent or the product, as before. A ready-made
agent whose template sets `setup.repository` works on code: it is set up with
its [repositories](#repositories) (`required` means at least one), and its
page shows the **Repositories** section. An older release's page had a
per-repository matrix that left a repository out of each shared GitHub
trigger with a `data.repository.full_name` `not_in` condition; it is gone,
because a job now names the agent's repositories once instead of excluding
them trigger by trigger. A trigger saved that way keeps its condition, the
server still honours it, its sentence still says "except in acme/infra", and
the full automation form edits it. Ready-made agents
name no internal Skills. Each names the `team` it is for ("Engineering"); Capabilities
**Ready-made** groups by it.

### Guided setup from the Agents page

Ready-made agents and **Create with chat** open one guided setup
(`/workspaces/<id>/agents/setup?template=<key>` or `?describe=<words>`;
without either it is **New agent**: a composer-like "Describe what the agent
should do" box, then the Ready-made cards). Code:
`packages/react/src/app/components/agents/agent-setup-*.ts(x)`.

- The card asks only what it has access to and when it runs (and, for PR
  reviewer, what it posts), each a one-line summary with a pencil that opens
  its editor and **Done** that closes it again, keeping what changed. It
  always reports in Opengeni; the one reporting choice is an inline **Also
  post to Slack** switch, whose channel (and Connect) shows only while it's
  on. It asks nothing about scope or
  priorities: a ready-made agent is a job, and its template decides what it
  does and looks at. **When should it
  run?** is one sentence for its first suggested trigger ("When a pull
  request opens", "Every Monday at 09:00, Oslo time" in the viewer's time
  zone), with a pencil (**Change when it runs**)
  that opens the editor: Event / Schedule / When asked. Event lists the
  template's own event suggestions (PR reviewer: a pull request opening, or
  being mentioned on one), or the common triggers when it has none (and for
  a described agent), then **Another event**, as one radio list. Starting on
  an event turns on the app it listens to (GitHub for a pull request). Where the
  server doesn't run event triggers (`OPENGENI_EVENT_TRIGGERS_ENABLED` off),
  Event can't be picked and says why, and a job whose first suggestion is an
  event says it can't start on it there; it never quietly becomes When
  asked. Incident responder, which starts on an alert and can check its logs
  daily instead, keeps **Alerts / Schedule / When asked** in view: Alerts
  shows its event ("When an alert arrives") with a pencil for its other
  events, Schedule its daily 08:00 log check with a pencil for the time, and
  each keeps its own details when another is picked. Its webhook comes in
  the trigger step, before anything is added; the review says so once ("You
  get its webhook URL in the next step."). The card shows
  no model line. A described agent starts on the schedule its words name ("every
  Friday" is every Friday at 09:00), else When asked.
- **What should it have access to?** lists only what matters for the job:
  its template's own connections (off unless already connected), with
  GitHub's repositories right under GitHub's row; the tools already
  connected here that fit its sources: a source's catalog `providers` on,
  and other connections whose name or domain only has one of its `matches`
  words (such as Grafana or Datadog for logs and traces, but also an
  "Elastic Email" or a "Postgres prod") suggested and off until chosen; and the clouds its sources
  read, as quiet lines rather than choices: each cloud whose workspace
  default identity is on, inherited by an agent with no identity of its own.
  A cloud with none says so, with a link to Settings > Cloud identities for
  people who can add one. A Personal workspace has no cloud identities and
  shows none. Everything else is one **+** away (**Add a tool**): each
  source's other providers under its name (Cloud costs, Logs and traces,
  Query analytics, Alerts), then **Other tools**; a search is one list,
  names that start with it first. Each row has the same switch; a chosen
  tool that isn't connected shows **Connect** (its usual sign-in, back to
  this page, also for the GitHub App's install) where the app can connect it, else **Not connected** for the
  chat's Connect card. The card's choices are kept in the tab
  (`sessionStorage`, for an hour) through that sign-in, and cleared when the
  chat starts. A description too long for the return link (512 characters)
  waits in the tab too, and the sign-in comes back to `?resume=<key>`
  (`apps/web/src/lib/agent-setup-resume.ts`). Connecting turns nothing on.
  At most 20 tools: past that, the switches that are off can't be turned
  on and the card says so. Tools are optional: with none, the chat is an
  ordinary chat that works from what the person shares.
- **What should it post?** (PR reviewer only, from its template's
  `setup.posts`): **Critical issues only**, **Critical issues and bugs** (the
  default) or **Everything, including nits**. It reviews everything either
  way; the choice is kept as `posts` and written into its Instructions at
  Turn on. Its verdict, findings table and counts, on a first review and a
  re-review, cover only what it posts; with a limit and nothing open at that
  level the verdict is "No findings at this level". At every level it doesn't
  approve while any Critical or Bug finding is open, posted or not; nits never
  hold an approval back.
- **Continue** starts an ordinary chat (`context.startSession`, on the model a
  new chat would use, shown with its payment source: the credits model an
  onboarding checkout returned with (`?model=&effort=`), else the person's own
  choice in their new-chat draft, else the server's default for new chats there
  (an inherited organization default, say), else the app's; each only while the
  workspace can run it, and Connect's return to the setup keeps the checkout's
  model) whose first message is the
  choices in words, with session `instructions` that say what to do with them
  and `metadata.agentSetup` (`{v: 1, templateKey | describe, choice}`). The
  server keeps that choice with the chat: `GET`/`PUT
  /v1/workspaces/<id>/sessions/<id>/agent-setup` (`getAgentSetup`,
  `updateAgentSetup`; each save names the revision it read and a stale one
  gets 409 `agent_setup_revision_conflict`, after which the app shows the
  latest), so every tab and device shows the same choice. A choice is when it
  runs, its tools, Slack updates (`{channel}`), its GitHub repositories, what
  it posts and its approvals (`scope` stays readable but the app no longer
  asks for it). A choice to start on "Another event" asks the chat to help
  choose that event.
- Under the chat, the person who started it sees a **Connect** card for each
  chosen tool that isn't connected (Slack once, whether chosen as a tool or
  for updates), the same card a chat shows when it asks to connect one;
  Linear and other connections connect from there, GitHub through Opengeni's
  GitHub app. When the last one connects, the view where Connect was used
  tells the chat "Connected …" once (other open views stay quiet; while the
  chat waits on a question it waits too); **Continue without …** saves the
  choice without them and tells the chat. The chat itself never asks to connect anything. Until it is
  turned on, the server keeps the setup chat to a read-only first look
  (connections not chosen are blocked, GitHub reads only, other chosen tools
  ask first), whatever its instructions say. That floor covers connections,
  not cloud access: the chat can use the workspace's default cloud identity,
  and only its instructions ask it to change nothing there. The chat doesn't ask
  about scope or priorities: the review is where repositories are chosen.
  After its first look (or, without tools, saying there was nothing to look
  at) it saves its plan, the concrete things it will do on its runs, with
  `agent_setup_plan_save` (one line each, not repeated in its message), and
  saves it again after each change the person agrees to in the chat; it never
  says a change is saved unless it was. A
  described agent follows the bundled `agents` Skill with exactly the chosen
  trigger; it is saved when the person confirms there, as before. Its tools
  reach that Skill as words: only the setup chat itself runs under the
  enforced limits, and the saved agent's Can use is whatever the person
  confirms there.
- A ready-made agent's chat never creates anything. When its turn ends, its
  creator sees the saved plan once as **Its plan**, directly above a review
  under the chat: **How <agent> runs**, when it runs,
  what it uses (Connected or Not connected, Slack updates as their own row),
  **Repositories it looks at** when it uses GitHub, **What it posts** for PR
  reviewer, its
  template's **Approvals** for the tools it uses
  (Allow / Ask first / Block, from `setup.wontDoWithoutAsking`, kept per
  guardrail), and **Turn on**. Each change there is saved on the server.
  A view's saves run one after another, each on the revision its last save
  returned; **Turn on** waits for a change still saving and turns nothing on
  if it couldn't be saved. **Turn on** sends the plan it shows (`plan`), so a
  plan the chat saved since gets a 409: the review then shows the new plan and
  turns nothing on until the next press. A review save refused only because
  the chat saved a plan meanwhile (same choice, newer revision) is retried once
  at that revision; any other conflict is shown. A change that removes access
  from the choice the server last saved (a tool, a repository, Slack updates,
  an approval set to Block, or **Continue without …**) also clears the saved
  plan, even one the chat saved a moment before or a change queued behind one
  that failed. Once the view's saves settle (even if the last one failed), the
  chat is asked once for a plan that fits the newest choice the server took,
  with each approval, so Turn on never applies a plan written for access the
  agent no longer has. There is no Focus: a `scope` saved by an older
  setup is kept, shown with the plan as "It looks at: …" with **Remove**,
  told to the chat (its plan keeps to it) and still written as "What to look
  at" at Turn on unless removed first.
  For a schedule, **Also run it now** (off by default) turns the button into
  **Turn on and run now**: once the agent and its schedule are on, it calls
  `triggerScheduledTask` on that schedule with the fixed `triggerId`
  `agent-setup-first-run:<chat id>`, so a retry starts no second run, and
  says whether the first run started. Nothing else runs at Turn on.
  **Change** reopens the card with the choices kept, saves them, then sends
  "Changed: …" to the chat. **Turn on** calls `activateAgentSetup`: the server
  adds the agent once for the chat (`editAccess: everyone`,
  `sourceSessionId` the chat) with exactly the stored choice (its
  repositories, what it posts and approvals; every connection it doesn't use
  blocked) and, for a schedule, its one trigger with a fixed id. The server
  adds the Slack update line to the trigger's prompt. Activating again, from
  any view, returns the same agent and adds nothing. For an event the review's
  button is **Set up its trigger**: it opens the trigger dialog first (every
  source, event type, filter and webhook, starting from the chosen suggestion;
  **Another event** starts empty; no "full form" link, so it can't go around
  the setup; no Chat choice, since each run starts a new chat with the
  agent), and nothing is added until that dialog's last button, **Turn
  on**, sends the trigger with activate at the revision and plan the review
  showed when the step opened (a change from another view meanwhile is
  refused, never paired with its picks), so the agent and its trigger are added together and a setup adds at
  most one trigger. Closing the dialog adds nothing and keeps the review. A
  webhook the suggestion still needs (Incident's alerts) is created in the
  dialog, only when **Create webhook** is pressed, which then shows its URL and
  signing secret; it stays in the workspace's sources even if the setup is
  never turned on, and the step says so, and opening the step again uses it
  rather than creating another; **Create webhook** first checks for one made
  since the step opened (another tab) and uses it if it is active and fits,
  and it sends the setup's key (`idempotencyKey`), so two tabs pressing it
  together get one webhook, the second without its secret (an older server
  that refuses the key gets the create again without it). A chosen webhook (made before, or already in
  the workspace) shows its URL above its source; its signing secret shows
  only once, when it is created, and isn't kept while the step is closed;
  without it, the URL's hint links to the source's page (in a new tab) to
  rotate it, for someone who may change it (someone who may only use it reads
  that its owner or a workspace admin has it). A turned-off webhook counts as
  none: the step offers **Create webhook** and doesn't list it. A refusal before anything
  is added (a plan saved since, a stale revision) returns to the review, which
  says why; when only the plan changed and the choice is the same, the next
  **Set up its trigger** reopens the step with its picks kept, approving the
  plan now shown, and a changed choice starts the step again. Once a trigger was added (even if removed since), the dialog
  doesn't open again. If the agent is added but its trigger fails, the agent
  stays added and the card under the chat says its trigger isn't on yet, from
  the server's record, so also after a reload; it offers **Add its trigger**,
  which opens the dialog again, as for an older setup whose agent was added
  before its trigger. For a schedule, **Add its trigger** adds it through
  the setup, which adds one trigger whichever window asks, and starts no run.
  When its trigger is saved but its schedule isn't set up yet (`triggerPending`
  on the setup), the card shows it on with a note, offers no retry, and reads
  the setup again, backing off, until it is set up (the scheduler retries); a
  first run asked for at Turn on still starts at once. A schedule the
  scheduler can never accept as written (`triggerFailed`) shows as added, not
  on, with "Its schedule couldn't be set up. Change it on its page.", and no
  first run starts. With GitHub chosen and no repository picked,
  the review says "None picked yet". After Turn on the choice is fixed: a later
  save gets 409 `agent_setup_already_on` and changes happen on the agent's
  page. If the agent can't be added (a repository the GitHub connection
  doesn't cover, say), the choice stays open to change; if its name is taken
  in a linked Slack workspace, the review asks for another and Turn on sends
  it as `name`. Every save and Turn on appends `session.agent_setup.changed`, so other
  open views read the setup again (they also do when their window comes back
  into view). If the agent is deleted later, the chat says it was removed.
- New session shows **Suggestions**: PR reviewer, Optimizer and Incident responder, each
  only while no agent here was added from it, in the same card, for people
  who can add agents, in Opengeni's own app only (not when embedded, and not
  when the host passes starters, even an empty list) with the simplified
  interface off. Nothing paints until the templates and agents are read and
  the cards are loaded, and the heading holds its place meanwhile, so three
  become two, one, then none, without a flash or a jump. The cards sit
  side by side once each has room for its name, else one under another.

### Guided setups

Onboarding's **For engineering** answer first asks one optional question,
before the model step: **What should your first agent do?** It leads with
three jobs, each a whole-card choice naming the ready-made agent that does it
and an example of what it produces (labelled **Example**): **Investigate
alerts** (Incident responder), **Find wasted spend and slow builds**
(Optimizer) and **Review pull requests** (PR reviewer), the jobs sign-up names.
The model step follows either way, and Back there asks the job again. With a
job picked, the model step's Continue (or Skip for now) finishes onboarding in
that agent's [guided setup](#guided-setup-from-the-agents-page) in the new
Personal workspace, where its chat takes the read-only first look and
proposes a plan; a credit or plan checkout started on the model step returns
there too (the app confirms the purchase from the same return keys on any
page, and the setup chat starts on the credits model New session would; a
cancelled checkout returns to the same setup as Skip for now, with no return
keys or model, since onboarding doesn't show again once the organization
exists). A model
connected on the model step is saved as the person's new-chat choice, which
the setup chat uses.
**Skip** goes on to the model step and finishes on New session. Nothing is
added until the person turns it on there. Code:
`apps/web/src/components/onboarding/first-agent-step.tsx` and
`apps/web/src/components/organization-onboarding-panel.tsx`.

The workspace **Get started** page this replaced is retired, and no rail
lists it. Its links still work
(`getStartedRedirectHref` in `apps/web/src/components/enable/enable-setup.ts`):
`get-started?setup=pr-reviews|issue-triage|product-analytics` opens PR
reviewer's, Triage's or Product analyst's guided setup; with `&step=` (a
Connect step returning after a sign-in) it continues on that agent's Enable
step; anything else opens Agents. A saved `get_started` in a sidebar's
`hiddenNavEntries` stays valid and hides nothing.

### Agent setup kept on its chat

A guided agent setup's chat carries its record in `metadata.agentSetup`
(`{v: 1, templateKey | describe, choice, revision}`), written by its creator
when the chat starts. Code: `packages/core/src/domain/agent-setups.ts`,
routes in `apps/api/src/routes/agents.ts`.

- `GET /v1/workspaces/:id/sessions/:sessionId/agent-setup` (SDK
  `getAgentSetup`) returns the `choice` (`when`, `tools`, `updates`,
  `repositories`, `scope`, `approvals`, `posts`), the `plan` the chat saved
  (or null), its `revision`, `active` (turned
  on), the `agentId` the chat fixes (null for a described setup),
  `agentAdded`, `triggerAdded` and `triggerTaskId` (while the trigger
  exists); 404 `agent_setup_not_found` for any other chat. A stored choice
  is read leniently: what can't be read is left out.
- `PUT` (SDK `updateAgentSetup`) with `{expectedRevision, choice?, plan?}`
  saves a change for every view; what it leaves out stays (a choice without
  `posts` keeps the stored one, so older clients don't clear it; null resets
  it). `plan` is the plan the setup chat saved, which the person approves with Turn on
  (plain text: line breaks and tabs, no hidden or control characters, at
  most 1,000 characters); null or empty clears it. Only a
  ready-made agent's setup keeps one (422 `agent_setup_not_ready_made`
  otherwise), and a save with neither `choice` nor `plan` is 400. A stale revision is 409
  `agent_setup_revision_conflict`, a setup already on 409
  `agent_setup_already_on`, and choices making more Can use rules than an
  agent keeps 422 `agent_setup_too_many_rules`. Only the person who started
  the chat may change it or turn it on; an agent's own credentials never
  may. Every saved change appends `session.agent_setup.changed` to the chat,
  so open views read the setup again.
- The setup chat saves its plan itself with the first-party tool
  `agent_setup_plan_save({plan})` (`apps/api/src/mcp/agent-setup-tools.ts`):
  only a ready-made agent's setup chat that a person started lists it. It
  is never part of any chat's tool selection, so every other chat's tools
  are unchanged, and it is never passed to a child; a deployment whose
  `allowedFirstPartyMcpTools` leaves it out doesn't list it. It saves the
  plan alone at the next revision, as a person's `PUT` with only `plan`
  would; it refuses once the agent is on, or when the person changed the
  plan meanwhile. A `PUT` that takes away a tool, the updates channel, a
  repository or a tool's use (set to Block, or an approval that loosened it
  removed; `agentSetupRemovesAccess` in contracts, the rule the review
  clears a plan by) stamps the record's
  `accessRemovedAt` with the database's time; the tool refuses a plan when
  that is at or after the start of the turn calling it (what the plan was
  written from; a call it can't place in a turn counts as before) or
  changes while it saves, since the plan may count on what went. The
  refusal names the choices and revision now; a call naming that
  `revision` saves a plan written for it, and the turn the review's
  "Changed: …" message starts saves as usual. A turn that starts after the
  change without hearing of it (that message failed to send, or another
  turn came first) can still save a plan for what went; the person sees
  the plan above Turn on. It never turns the agent on: the person does,
  with the plan shown (see `activate`).
  A ready-made setup chat's Can use floor doesn't apply to it, since it
  is Opengeni's own tool and changes nothing outside the chat's setup.
- `POST .../agent-setup/activate` (SDK `activateAgentSetup`) with
  `{expectedRevision, name?, plan?, trigger?}` turns a ready-made agent's setup on (422
  `agent_setup_not_ready_made` for one described in words). `plan` is the
  plan the view showed (left out: none); unless it is the setup's, the call
  is 409 `agent_setup_revision_conflict`, so a view that doesn't show the
  plan can't turn it on. The first call
  fixes the choice at that revision; the agent and its trigger are made
  from it, and later changes happen on the agent's page. It adds the agent
  once, under the id the chat fixes and the ready-made name unless `name`
  gives another: `editAccess: everyone`, the chosen
  repositories, the scope as "What to look at: …" in its Instructions, what
  it posts as "What to post: …" when the template's `setup.posts` offers a
  choice (`critical`, `bugs` or `all`) and the person chose other than that
  default (the template's Instructions already describe the default), and
  the plan last, as "Plan agreed at setup (the rules above come first):"
  followed by its text, from the revision being turned on only, and
  Can use made of the template's rules with the person's approvals, every
  unchosen connection blocked and the chosen ones allowed (Slack too when
  updates post through the person's Slack); a rule for any connection
  applies to each chosen one. `trigger` is an ordinary automation request
  built from the choice; the server adds it once, under the id the chat
  fixes, as a new chat with the agent each run, its prompt ending with the
  Slack update line and its Opengeni bot destination set from `updates`.
  Calling again, from any view, returns the same agent and adds nothing; an
  agent or trigger removed later isn't added back (409
  `agent_setup_agent_removed` for the agent); without `trigger` it adds the
  agent only. If only the trigger fails, the agent stays, `triggerError`
  says why, and calling again retries it. The trigger has one fixed id per
  setup, and once saved it is never undone: a schedule that can't be
  registered now is registered by the scheduler later. So concurrent, late
  or repeated calls all return the same trigger, and `triggerAdded` and
  `triggerTaskId` are read from that task itself. While its schedule is
  still being registered, the setup's `triggerPending` is true: the trigger
  is saved, the scheduler registers it automatically, and calling again
  changes nothing. When the scheduler rejects the schedule as written
  (Temporal answers it's invalid, or it can't be built), the setup's
  `triggerFailed` is true instead: the trigger is saved but won't run.
  It's retried after a day, then less often (up to a week apart), and at
  once when its schedule or status changes on its page. A scheduler that's
  only unreachable, however long, leaves it pending. A calendar time zone the
  scheduler doesn't know, or a fixed offset such as `+01:00`, is refused
  before anything is saved, with the scheduler's own check: a choice whose
  schedule names one gets 422
  `validation_failed`, and creating or editing any scheduled task with one
  gets 422. A known name in other letter case (`europe/oslo`) is accepted
  and saved as the scheduler reads it (`Europe/Oslo`).
  A monthly schedule can't be set up yet (a calendar schedule has no day of
  month): a monthly choice gets 422 `validation_failed`, and a trigger whose
  calendar schedule has `daysOfMonth` returns `triggerError` with nothing saved.
  The first Turn on checks the saved choice the same way before adding
  anything (a choice saved with the chat skips the PUT): it gets 422
  `validation_failed`, nothing is added, and the choice can still be changed.
  `triggerError` means nothing was saved (permission, consent, a limit, an
  invalid trigger), and calling again retries it. If
  the agent can't be added (for example a repository the person can't
  use, or a shared agent with the
  same name in Slack), the error says why and the choice stays open to
  change and turn on again.
- Every setup chat, and every chat it starts, works under a Can use floor
  derived from the stored choice, in the worker and the `gh`/Git gateway:
  connections it didn't choose are blocked, GitHub's built-in reads run and
  its writes (and ordinary Git pushes) are blocked, reads that Opengeni's own
  connections classify as only reading (for example Gmail, Calendar, Slack
  and Nango integrations) run, and every other chosen tool asks first.
  Read-only hints from other MCP servers don't count, including Google
  Drive's own tools when Drive isn't connected through Nango. An agent's own
  Ask first still applies to reads. A record the release can't read blocks every
  connection. A Block or Ask first it decides names "<agent> setup" ("New
  agent setup" for a described one).

### Enable

One guided page turns on a ready-made agent (`/workspaces/<id>/enable?agent=<key>`),
or a ready-made app (`?app=<key>`);
`&step=connect|check|turn-on` opens it on that step. Capabilities
**Ready-made** opens it for an agent. Three steps:

1. **Connect**: every connection from the template's `setup.connections`, up
   front, with "N of M required connected" and a Required or Optional chip.
   Connections the person can already use show **Connected**. **Connect**
   returns to the same step: GitHub through its app flow (its return path
   may be this page), anything else through the connector's Capabilities
   page, whose back link and finished sign-in return here (`from`). Someone
   who may not connect it (the same rule as Connect pages) sees **Ask an
   admin** (not in a Personal workspace, which has no admin to ask). It
   sends a request (`POST /v1/workspaces/:id/setup-connection-requests`,
   SDK `requestSetupConnection`): each organization owner and admin and each
   workspace administrator, never the requester, gets one "Connect X" inbox
   notice that opens this step, and the row shows **Requested**. Only a
   connection some ready-made agent needs, named as its template names it;
   someone who may connect it themselves is refused (409), and a burst is
   cut off (429). Asking again while it is open shows **Already asked**; a
   settled notice reopens only a day later, and a dismissed one stays
   dismissed. The routine (`request_setup_connection_v1`, migration 1599)
   trusts only the transaction's own account, workspace and subject. 1599
   created it with runtime EXECUTE withheld for one release and 1679 grants
   it. The route answers `unavailable`, and the page copies the link
   instead, only when there is nobody it may ask (no admin, or another
   scope). A **Repositories** row shows when the template sets
   `setup.repository`, marked Required or Optional: a multi-select of the
   repositories the workspace's GitHub shares, saved on the agent when it is
   added (or changed on it later). Turn on is blocked with "Choose at least
   one repository." while a required one has none (after the permission
   reasons); resuming a paused trigger an older setup added is never blocked
   by it.
   A subject can require a connection its agent template doesn't
   (`requireProviders`); that is client-side only
   (`withRequiredProviders` in `apps/web/src/components/enable/enable-subject.ts`),
   and the server's check reads the template alone.
2. **Check**: what gets set up (the agent, the trigger, a first message), at
   most one "Works well with" line (display only) and what it won't do
   without asking (`setup.wontDoWithoutAsking`). Each line names a
   connector, its tools and a permission, and the template has a Can use
   rule with that permission for every tool named, and at least one named
   tool is one of Opengeni's built-in GitHub tools (`GITHUB_REST_TOOL_NAMES`),
   so a line never promises a rule on a tool the agent doesn't get (core's
   template tests check both): `block` reads **Never**, `ask` reads **Asks first**, with
   "When it runs on its own, it stops instead of asking", since an
   unattended run refuses what would ask.
3. **Turn on**: the one primary, off with the reason in words beside it
   until the required connections are on, and off when its triggers can't be
   read (so it never adds a second one). It adds the agent if needed, turns
   on the trigger (a one-click suggestion at once, a paused one resumed,
   anything else through the agent page's Add automation dialog), then starts an
   ordinary chat with the agent's `setup.firstMessage` so it introduces
   itself (only for a new trigger, not a resumed one). The page ends with
   **Open chat** and one suggested first job
   (`setup.firstJob`) that starts a chat with it. **Finish later** adds the
   agent and leaves it off; for an agent added earlier it saves the
   repositories chosen here and opens it, still off. For an app, Turn on adds it and opens it.

The server agrees: `GET /v1/workspaces/:id/agent-templates/:key/readiness`
and `GET /v1/workspaces/:id/agents/:agentId/readiness` (SDK
`getAgentTemplateReadiness`, `getAgentReadiness`) return `{ readiness }`,
and `GET /v1/workspaces/:id/agents/readiness` (SDK `listAgentReadiness`)
returns every visible agent's in one read (`{ agents: [{ agentId, readiness }] }`,
the Agents list):
`ready`, `reason`, each connection with `connected`, `canConnect` and its
catalog item, `missing` (each with its reason in words) and the required
counts. Who may connect a catalog item is the Connect pages' own rule
(`catalogItemConnectable` in `@opengeni/contracts/personal-integration-setup`,
which `catalogConnectAccess` matches; a web test checks the two agree).
GitHub isn't a capability catalog item. A trigger on GitHub events (a pull
request opened, an issue labelled, a mention) needs the workspace's GitHub
App, which only `github:manage` connects (when the App is configured). A
trigger on a schedule or run by hand also accepts the viewer's own GitHub
(or a GitHub connector), which they may connect when the deployment allows
it. Each GitHub connection says how this viewer connects it (`connectVia`:
`github_app`, `github_personal` or null), and Enable's Connect follows it.
The App counts as connected only when it is fully configured and its
binding is active, as the GitHub integration page reads it: the API
registers that live reader with core once (`setGitHubAppBindingReader`), so
Enable and every trigger path agree; without one, core reads the stored
binding. Re-arming a trigger that finished its one run is checked too. The
readiness reads say which trigger with `?trigger=<name>` (SDK
`getAgentTemplateReadiness(..., { trigger })`); without it, an agent's
reads follow its own triggers (GitHub events only when one runs on them,
`agentsReadinessPurposes`), and a template's, or an agent with no trigger
yet, the one Enable turns on by default (the first one-click suggestion,
else the first). The
check lives in core (`packages/core/src/domain/ready-made-setup-readiness.ts`):
`createValidatedScheduledTask`, `validatedScheduledTaskUpdate` and
`resumeScheduledTaskAsAdmin` run it, so every path (the API, Opengeni's own
tools, app sync, an admin's resume, checked against the owner's
connections since runs use the owner's access) is covered, and a trigger's own event
sources decide whether it runs on GitHub events. Creating an active trigger,
turning one on, or pointing an active one at another agent, when that
ready-made agent's required connections aren't on, is a 409 with
`details.code` `agent_setup_incomplete` and `details.missing`. An agent
without a template is never blocked. A template whose `setup.repository` is
`required` also needs a repository: one of the agent's own that the
workspace's GitHub App still shares (and, when its runs reuse a chat, that
the chat gets: nobody removed it there and no other resource uses its
folder), or the trigger's. Runs that continue a chat
(an existing chat, or its own reusable chat once made) have only what that
chat holds. Runs that make a chat have the automation's own saved repository
(from before agents had repositories) or, when it starts only on GitHub
events with a new chat per run, the repository each event is about (unless a
resource of its own takes that repository's folder: a
`repos/github.com/<owner>/<repo>` folder of a repository the trigger's
repository conditions let through). Without one it is the same 409, with an empty
`details.missing` and "It needs a repository to work on." (or, when the
agent has repositories GitHub no longer shares, a message pointing to
Reconnect on the agent; when only that chat can't open them, one pointing to
that chat). Editing an active
automation in a way that changes where its repository comes from (its run
mode, schedule, event sources, own repositories or chat) is refused the same
way when the edit takes away the repository its runs had, counting the
agent's; its connections aren't
asked again. On the agent page
the switch of such a paused automation stays off and its row says "needs a
repository". A check that can't run doesn't block
either; it is logged and counted (`opengeni_agent_setup_readiness_unchecked_total`).

### Keep setup simple

An item's required steps are only its own connections, and a repository
where it truly needs one (at least one of the agent's repositories). Another
agent or setup is never a required step;
`setup.worksWellWith` names at most one, for display. A hand-off in an
agent's Instructions works without the other agent ("If there is a PR
reviewer agent here, it may review; if there isn't, just open the pull
request"). `ReadyMadeSetup` is strict, and core's template tests fail when
a template requires another agent or setup.

`setup.sources` (at most 4) are display only: the kinds of data a job reads
(`label`, a one-line `why`, `providers` as catalog domains, `matches` as
words for other connections that fit when they are connected here, and
`clouds` among `aws`, `azure` and `gcp`), offered in guided setup. They are
never required, and choosing a provider only adds it to the agent's tools.
Core's template tests fail when a source names a domain the shared catalog
doesn't list as a connection people sign in to.

### First run

Onboarding's answer fills the person's **own** sidebar once with one group
of suggestions (never the workspace default), from one preset file per
answer (`apps/web/src/components/onboarding/presets/`): **For
engineering** gets Engineering (PR reviewer, Optimizer, Incident responder,
Work summary, Connect GitHub, Slack and Linear), **For everything else** gets Your work
(Work summary, Connect Slack, Google Drive and more, which opens
Connections for Slack, Google Drive, Gmail and Google Calendar).
Presets list only ready-mades that exist. The links open an agent's guided
setup (`agents/setup?template=<key>`), an app's Enable or
Connections, so nothing is added until the person turns it on. A saved link
to a retired ready-made app (an older For everything else sidebar linked Feedback
board) opens the copy added here, or says it is no longer offered
(`apps/web/src/components/enable/retired-ready-made-apps.ts`). It
is written only while their sidebar is unchanged, at the revision just read;
they edit or reset it as usual
(`apps/web/src/components/onboarding/persona-sidebar.ts`).

### Delegation by name

An agent hands work to another agent of the same workspace by name or id:
`session_create`'s `agentName` (the shared `agentRefToolInput` and
`resolveDelegationAgent` in `apps/api/src/agent-delegation.ts`, which an
outside agent's `delegate` tool reuses). The child is bound to that agent
(Instructions, Memory guidance, Can use) and its final answer returns to the
caller like any worker's. The child keeps the calling chat's privacy, and
its Memory guidance matches it. Who can use the agent is checked for the
person the calling chat acts for: an Only me agent only for its owner in Only
me chats (a shared chat considers shared agents only), and from an open Slack
chat only agents anyone in the organization can use. An Only me calling chat
uses its owner's agents whoever runs the turn, so an Only me automation's run
can hand work to its owner's other Only me agents (the child is bound with
`agent.subjectId` set to the owner). The caller's Can use still applies in
the child (see Can use above).
A name two agents share is refused with `agent_name_ambiguous` and their ids;
an unknown one with `agent_not_found`. Delegated chats keep the nested agent
depth limit. Triage hands bugs to "Bug fixer", which asks "PR reviewer"; Incident responder fixes
code causes itself, and CVE scanner and Dependency updater ask "PR reviewer".

### Follow-ups

Once the legacy drop is the previous release: stop writing
`agent_slack_installs.open` and drop it, and join any First message the
previous release kept apart during the rollout, then drop
`agent_revisions.first_message`.

## App

The sidebar's **Agents** page (`/workspaces/:id/agents`) replaces **Bot
templates** and the Slack agents list; `/bot-templates` redirects there.

- Agents page: All / Yours above a grid of cards, one per agent (icon, name,
  status, what it helps with, what starts it, when it last ran, and an Only me
  badge on an agent that stays in the app; every shared agent is in Slack, so
  there is no Slack badge), **New agent** and a ⋯ with **Create manually**
  and **Import** (`.agent.json`, or an older `.bot.json` whose setup
  instructions become the Instructions). With no agents yet it asks "What
  should your first agent do?" with the Create with chat box, then "Or start
  from a ready-made agent". Banners
  say that templates and Slack agents became agents (shown when such agents
  exist, dismissible per browser), and a notice suggests renaming when names
  repeat.
- Agents page: **Ready-made** lists ready-made agents not yet added here as
  cards, each opening its guided setup.
- Agents page: the header has one **New agent** button (for people who can
  start sessions), which opens New agent: Create with chat and the Ready-made
  cards. Create with chat opens the guided setup for the described agent,
  then a new chat with that request (`agentChatOpeningMessage`). The chat follows the bundled `agents`
  Skill (`builtin:agents`, offered when the chat has `bot_template_save`): it
  drafts the name, Instructions, Can use, Skills and triggers, asks once with
  `request_human_input` (one optional multi-select of common triggers;
  submitting creates the agent), saves with `bot_template_save` (which also
  takes `toolPermissions` and `skills`; left out, `toolPermissions` is the
  form's ask-before-merging default) and adds each picked trigger with
  `scheduled_tasks_create`, named "<agent>: <trigger>", with
  `agentConfig: { agentId, prompt }`. The Skill spells out each trigger's
  JSON; `agents-skill.test.ts` keeps it equal to `commonAgentTriggers()`. No
  new storage or endpoint: the agent and its triggers are the ordinary ones.
- Common triggers (`commonAgentTriggers()` in contracts): **When a pull
  request opens**, **When mentioned on a PR** (the same events and team-only
  conditions as the PR reviewer's one-click trigger, plus
  `data.comment.body contains <agent name>`, so one mention of the GitHub App
  starts only the agents it names; the row says so) and **Every weekday
  morning** (09:00 Monday to Friday, in the browser's time zone). GitHub ones
  are offered only when the workspace's GitHub isn't disconnected and the
  agent's Can use doesn't block GitHub. They cover every repository the GitHub
  connection reaches; the full automation form narrows them. On the agent page
  **Starts when** lists a ready-made agent's own suggestions only (each fits
  its job, so Bug fixer isn't offered PR triggers); an agent made from scratch
  gets the common triggers (so does a ready-made one whose template can't be
  read). Each is offered until an automation of the agent listens to it (by
  name or by event types), at most three, as off switches
  (`agentTriggerOffers`); turning one on adds the automation at once, or opens
  the trigger dialog when its source needs setup. That dialog's Open full form
  passes `?agentCommonTrigger=<key>`, so the automation form starts from the
  trigger's events. A shared agent in Slack shows
  a read-only "When mentioned in Slack" row: Slack mentions reach it natively,
  so there is no Slack trigger to add.
- Agent page: **Chat** (`/sessions?agent=<id>`), **Export** (an `.agent.json`
  file with its name, icon, description, Instructions and Memory switch; no
  ids, chats, Memory contents or Slack; an older file's First message joins
  the Instructions on import), then **Instructions**, **Starts when**, **Repositories**, **Can
  use**, **Memory**, **Who can use it** and **Skills** (see above), and its
  chats (Yours / Everyone's). Who can use it ends with one row per linked
  Slack workspace with no switch: "Ask in Slack: `@Opengeni <Name>`" and
  **Introduce in channels** at `/agents/:agentId/introduce/:connectionId`, or
  why it isn't there (Only me or its name). An agent is in several Slack
  workspaces at once. Controls follow the agent's `viewer` access. Choosing
  Only me in the form says it stops answering in Slack; a Slack name refusal
  shows at the name.
- The agent page is one column: its header (name, what it helps with, an Only
  me chip when private, a Settings icon button and Chat), what it still needs (only while a
  required item is missing), When it works, Repositories and Recent work. It
  has no side card and no status badge: who can use and edit it and its model
  are on Settings, and what it cost is in Insights > Usage, which groups and
  filters by **Agent** (see insights-raw-usage-api.md). The `readiness` and
  `worksWellWith` props of `AgentPage` are accepted and unused.
- Agent pages use one look per action: a small, quiet ghost icon (no box)
  with a tooltip and an accessible label, no words beside the icon
  (`IconButton`, `ui/icon-button.tsx`). Add automation and Add rule are a
  plus, Export a download, editing its name and description, Instructions or
  a Memory entry a pencil, and removing a trigger, Memory entry or repository
  a trash can. Inline actions sit right of the title they act on, on the same
  line at every width (`DetailPageHeader` `inlineActions`, `DetailSection`
  `actionWidth="icon"`), never wrapped under a description.
- Settings is edited where it is shown, with no separate edit form: its icon
  (click it; it saves when the picker closes), its name and what it helps
  with (a pencil turns them into fields with Cancel and Save), Instructions
  (the same pencil, Cancel and Save) and who can use it (chosen in place;
  Only me asks first when the agent is in Slack). Cancel drops what was
  typed; a save that fails keeps it. The form below is for new agents;
  `/agents/:agentId/edit` still opens it for an existing one.
- Form: icon, name, what it helps with, Instructions, **Learn from
  chats** (a switch, on for a new agent), **Repositories** (shown when the
  workspace's GitHub shares any; see [Repositories](#repositories)), **Starts
  when** (new agents only:
  the common triggers as switches, all off; those switched on are added after
  the agent is created, and any that need setup are named in the success
  message) and who can use it: Only me, people
  in the workspace, or anyone in the organization (offered for an
  organization's workspaces, chosen only by an organization admin, with a hint
  saying what it opens). Only the name is required. Lengths are checked on save with a count
  near each limit, never cut while typing. **Only me** is off with a reason
  where Only me chats aren't available.
  A new agent starts with three short working rules as its Instructions
  (`NEW_AGENT_DEFAULT_INSTRUCTIONS`) and Can use that asks before merging a
  GitHub pull request (`NEW_AGENT_DEFAULT_TOOL_PERMISSIONS`); Skills start
  empty. API creates keep their own defaults (empty).
- Composer: an agent chip ("Opengeni ▾" with a **Chat with** list and
  **Browse agents**) sets `?agent=<id>`; `?botTemplateId=` still works. The
  agent is selected and the composer is left as it is (empty for a new chat);
  the chat starts with `agentId` (`app/lib/composer-agent.tsx`). Send waits
  while the agent loads; an agent that failed to load, or an Only me agent
  where Only me chats aren't available, shows why on the chip and blocks Send.
  An Only me agent makes the chat Only me (Workspace is
  off with a reason) and going back restores the earlier choice.
- Agent chats show the agent's icon and name beside the title and a source
  line such as "Started in Slack by Kari". **Make this an agent** in the chat
  header's ⋯ menu opens a new agent prefilled from the chat's name, icon,
  description, instructions and its GitHub repositories: those the
  workspace's GitHub still shares, up to 10, with a note under Repositories
  saying how many were left out.

## Release plan

1. Expand: tables, session columns, backfill, sync triggers,
   wider legacy checks.
2. Worker: the agent Instructions prompt layer and a claim gate so older
   workers never run a chat that needs it (migration 1276; see
   [run lifecycle, "Agent instructions"](run-lifecycle/agents.md#agent-instructions)).
3. API switch: read `agents`, write both shapes (with
   `opengeni.agents_dual_write`), bind `sessions.agent_id` and the revision when
   a chat starts. Old endpoints and frozen MCP tool names stay as
   compatibility layers.
4. App: the Agents page replaces bot templates and the Slack agents list.
5. Contract, once step 3 is the previous release: point the
   legacy foreign keys at `agent_slack_installs`, stop writing the legacy
   tables, drop the sync triggers and allow several Slack installations per
   agent.
6. Legacy drop (this step), once the contract is the previous release: drop
   the legacy tables and functions and the per-agent keys, require the
   installation workspace, read Anyone in the organization only from the
   agent, and join every First message into the Instructions.

## Console agents

A Console agent (an organization agent) belongs to an organization, not to a
workspace. A product that embeds Opengeni sets it up once and every chat that
names it runs it, in any workspace the product manages, and in team workspaces
added to its Available in (see Where it runs). Its settings
live in numbered, immutable versions: Instructions plus the model, built-ins,
tool servers (organization MCP servers referenced by key), which of their
tools are on, which ask first, and whether workers get the Instructions. One
version is published; new chats run it, and each chat stays on the version
it started on until a publish moves it.

Contracts: `packages/contracts/src/organization-agents.ts`. Tables and the
visibility rule: migrations `1505`–`1509`. Agents in this section are separate
from the workspace agents above: `agentId` on session create keeps naming a
workspace agent and never an organization agent, and `listAgents` /
`GET /v1/workspaces/:workspaceId/agents` list only workspace agents. Console
agents are listed with `organizationAgents(client, organizationId).list()`
(`GET /v1/organizations/:organizationId/agents`), and the ones a workspace can
run with `GET /v1/workspaces/:workspaceId/organization-agents`.

### Where it runs

An agent runs in every workspace the product manages
(`organization_managed_workspaces`: made with an organization key, or marked
managed in Console) and in the team workspaces listed in its Available in
(`agent_workspace_access`, `workspaceIds` on `PATCH .../agents/:agentId`).
Team workspaces, the ones people make in the app, don't have it until they
are added. Deploys never change Available in on their own; owners and admins
change it in Console for code agents too, and organization keys with
`agents:read` and `agents:manage` with `opengeni agents enable <key>
--workspace <id>` (or `agents deploy --workspace <id>`, or the GitHub
Action's `workspaces` input). The CLI reads the agent, adds only the named
workspaces and writes the list back with `expectedVersion`; on
`agent_version_conflict` it reads again and retries (at most 5 tries), so
workspaces added in Console stay. Nothing is written when the workspaces are
already there. `opengeni agents disable <key> --workspace <id>` removes only
the named workspaces. Workspace ids stay out of agent files: they differ per
environment and would fight Console edits.

A create that names an agent that exists but can't run here answers 404
with `details.code`:

- `agent_not_available_in_workspace`: the workspace isn't managed and isn't
  in the agent's Available in;
- `agent_version_not_published`: `version`, or an inline `config` without
  `agents:manage`, names a version that isn't the published one, outside the
  Console test workspace.

Only callers who may read the organization's agents get these: an
organization key holding `agents:read` or `agents:manage` whose scope
includes the workspace, or the organization's owner or an admin. Everyone
else, and every create naming an unknown or archived agent, another
organization's agent, or with Console agents off, gets the generic
`agent_not_found`, so a workspace-only caller learns nothing it couldn't list.

### Three setups

- **Console agent** (`managedBy: "console"`): created, edited, saved as a
  draft, tested, published and rolled back in Console.
- **Code agent** (`managedBy: "code"`): one YAML file per agent,
  `agents/<key>.yaml`, deployed with `npx opengeni agents deploy <dir>`, the
  [GitHub Action](../actions/agents-deploy/README.md) or
  `PUT /v1/organizations/:organizationId/agents/by-key/:key/apply`. Console
  shows it read-only as "Managed by code". A deploy is idempotent: the config
  hash (`sha256:` of `canonicalOrgAgentDefinitionJson`) of a definition that
  matches an existing version reuses that version. An organization owner can
  move a code agent to Console management (audit-logged); after that, code
  deploys get 409 `agent_managed_in_console`. Console's **Export as YAML**
  writes a Console agent's file and its Markdown instructions.
- **No agent**: a chat that names no organization agent takes exactly
  today's code path, with the same session row and prompt.

### The agent file

```yaml
# yaml-language-server: $schema=https://cdn.jsdelivr.net/npm/opengeni/schemas/agent.schema.json
key: support
name: Customer support
description: Answers customer questions.
instructions: ./support.md
model: gpt-5.5
toolServers:
  - server: helpdesk
    tools: { mode: selected, enabled: [search_articles, create_ticket] }
    approval: { ask: [create_ticket] }
    newTools: off
workers:
  shareInstructions: false
runsOn: { kind: sandbox }
```

`key` must match the file name. `instructions` that name an existing `.md`
file next to the YAML file are read from it; any other value is the
Instructions text. The JSON Schema ships in the `opengeni` npm package
(`schemas/agent.schema.json`) and is generated from `OrgAgentFile`
(`bun scripts/generate-agent-file-schema.ts`); the header line above gives
editors completion and checks. The full reference is
[Agents as code](../docs-site/integrate/agents-as-code.mdx).

`opengeni agents deploy <dir>` checks every file first and deploys nothing
while any has a problem, then prints one line per agent: key, outcome
(`created`, `updated`, `unchanged`), version, whether it is published, and
the config hash. A missing instructions `.md` file is an error. `--dry-run`
writes nothing, says `would create vN` or `unchanged` for each agent and
prints its diff against its published version,
`--publish` publishes the
deployed version, `--move-running-chats` (with `--publish`) also moves
running chats. It reads `OPENGENI_API_KEY`, `OPENGENI_ORGANIZATION_ID` (or
`--organization`) and `OPENGENI_BASE_URL` (default `https://app.opengeni.ai`).
The organization key needs `agents:manage` to deploy or publish, and also
`agents:read` for `--dry-run`, which reads the published version for its
diff. Without `agents:read` the dry run still runs but shows no diff.
`opengeni agents export <key> [--out <dir>]` writes an agent's YAML file
(`agents:read`). A refusal for a missing permission names it.
`opengeni agents enable|disable <key>... --workspace <id>` changes where
agents are available (see Where it runs); `agents deploy --workspace <id>`
(repeatable) adds every deployed agent to those workspaces after its deploy.

### Naming an agent in a chat

Session create takes `agent: "<key or id>"`, or `agent: { ref, ... }` where
the other fields change settings for this chat only:

- `model` and `reasoningEffort` (top level), `capabilities`, `identity`,
  `renderer`, `titleInstructions`;
- `instructions`: added after the agent's Instructions, never replacing them;
- `toolServers`: per server, `enabled: false` drops it, `tools` replaces the
  selection, `disableTools` turns tools off, `approval` replaces "Ask first",
  `eager`, and `headers`, the chat's own login (see Logins);
- `mcpServers` and `tools` add servers as today;
- `version`: pin the version to run. In the organization's Console test
  workspace any version can run, drafts included; everywhere else only the
  published version is accepted, and another number answers 404
  `agent_version_not_published` (`agent_not_found` without organization-level
  `agents:read` or `agents:manage`);
- `config`: an inline code-agent definition; each distinct config becomes a
  version of a code-managed agent.

Changes to the agent's own tool servers may only narrow what the agent gives:
turn servers or tools off, choose fewer of its tools, or ask first for more of
them. Turning on tools the agent left off, taking "Ask first" away, replacing
one of its servers through `mcpServers`, and saving a `config` need
`agents:manage` for the organization: an organization key holding it (whose
workspace scope includes the chat's workspace), or the organization's owner or
an admin. A workspace role never counts. Otherwise the create fails with 403
`agents_manage_required`. Servers a chat adds under a new id need
`mcp_servers:attach`, as for any chat. Inline saves are recorded in Console's
audit log (`agent.created`, `agent.version_saved`). Without `agents:manage`, a
`config` that matches a saved version runs only when that is the published
version (any version in the Console test workspace); otherwise 404
`agent_version_not_published` (`agent_not_found` without organization-level
`agents:read` or `agents:manage`).
After create, changing "Ask first" for one of the agent's
servers (`PATCH .../mcp-servers/:serverId/approval-policy`) follows the same
rule: asking first for more is allowed, asking for less than the agent needs
`agents:manage` (403, `details.code` `agents_manage_required`). On that route
an end user acting through the organization key (the external actor header,
as the session proxy forwards the browser) never holds the key's
`agents:manage`; the product's server, sending the same key without an actor,
does. At create the key's `agents:manage` still counts for its end users,
since the session proxy takes the agent and its overrides only from the
host's `createSession` hook.

What a chat changed is stored per session (`sessions.agent_overrides`,
`{setting: {agent, chat}}`), returned as `Session.orgAgent.overrides`, and
shown in Console as "Changed by this chat" with a diff. `agentOverrides:
"reject"` makes a create that would change anything fail with 422
`agent_override_rejected`.

Refusals use the session create envelope: `code` is
`SESSION_CREATE_FORBIDDEN` (403) or `SESSION_CREATE_REJECTED` (404, 409,
422), and `details.code` names the reason, for example `agent_not_found`,
`agent_not_available_in_workspace`, `agent_not_published`,
`agents_manage_required` or `agent_override_rejected`.

The session proxy (`@opengeni/sdk/session-proxy`) drops an organization agent
(`agent` as a string or with `ref`) and `agentOverrides` sent by the browser;
the host names the agent from its `createSession` hook.

### Tool servers and logins

New tools a server starts offering after a version was saved are off unless
the version's `newTools` is `on` or `on_with_approval`. A `per_user` tool
server's login comes from, in order:

1. the organization's credential provider (`credentials.request` with the
   server in `mcpServers`, as today);
2. the end user's stored login,
   `PUT /v1/workspaces/:workspaceId/end-users/:externalUserId/tool-credentials/:toolServerKey`
   (headers or OAuth, encrypted, refreshed before expiry, never readable back);
3. the chat's own `headers` for the server, only for a turn its creator or
   its end user started, or no person started (an API key, a schedule, a
   worker); another person's turn needs their own login.

A `per_user` server never falls back to a shared key. Without a login the
chat runs without that server and records `session.tool_server.unavailable`.

Each turn checks that the agent is not archived and still reaches the chat's
workspace (a managed workspace, or one the agent was added to). If not,
existing chats lose the organization's secrets from the next turn: shared-key
servers and stored end-user logins are unavailable (`missing_credentials`),
while the credential provider and the chat's own headers still apply.

Stored secrets stay with the origin they were given for. Changing a tool
server's URL to another origin drops its shared key (unless the same request
sets a new one) and deletes every end user's stored login for it; changing the
OAuth token URL to another origin (or adding one) drops the client secret
(unless re-supplied) and deletes the stored OAuth logins. The audit row says
what was dropped. Removing an end user from a workspace deletes their stored
logins there; offboarding them from the organization deletes their logins in
every workspace and the display name and email the product sent.

Tool server writes and publishing with `moveRunningChats` reach every
workspace of the organization, so an organization key limited to selected
workspaces gets 403 `organization_key_workspace_limited` for them.
Such a key sees only its own workspaces in an agent's `workspaceIds`, and a
`PATCH` with `workspaceIds` changes only those: the agent's access in other
workspaces stays as it is. Other callers replace the whole list.

### Runs on

`runsOn` says where an agent's chats run:

- `{ kind: none }`, **No computer**: tools and API only; the chat is created
  with `sandboxBackend: "none"`.
- `{ kind: sandbox, environment? }`, **Cloud sandbox**: each chat gets its own
  isolated sandbox from the deployment's cloud backend, optionally built from
  an organization Sandbox Environment (name or id). Refused with 422
  `runs_on_unavailable` on a deployment without a cloud backend.
- `{ kind: machine, machine }`, **Organization machine**: every chat runs on
  one organization Connected Machine (name, machine id or sandbox id), shared
  by all chats of all end customers.

Omitted `runsOn` keeps today's placement for the workspace (its default
machine, else a cloud sandbox). Console suggests Cloud sandbox when the
built-ins that use a computer (Browser or Workspace files) can be on, else No
computer (`suggestedOrgAgentRunsOnKind`); the suggestion is never applied on
its own.

The machine or environment must be an organization one whose reach includes
the workspaces the chats run in: **All product-managed workspaces**
(`allowManagedWorkspaces`, migration 1512), which also covers managed
workspaces created later and the Console test workspace. Every shared
workspace alone doesn't count. Saving or deploying a version
refuses a name that matches no organization machine or environment (422
`machine_not_found` / `environment_not_found`); Personal (Only me) and
workspace machines are never listed, so naming one is refused too. Reach is
checked when a chat is created (422 `runs_on_unavailable`), because it can
change after a version is saved. `GET /v1/organizations/:organizationId/agents/compute`
lists the organization machines and environments with
`worksInManagedWorkspaces`.

A saved version keeps the machine or environment it named by id
(`agent_revisions.runs_on_target`, migration 1512), and its chats use that id.
Renaming the machine, or adding another with the same name, neither moves nor
breaks the agent. If it is removed, chats look the written name up again
(for example the same machine connected again), and refuse with
`machine_not_found` / `environment_not_found` when nothing matches. `runsOn` keeps what
was written, so the config hash and an exported YAML file stay as they were.

A create may still pass `sandboxBackend`, `targetSandboxId` or `rigId` for one
chat; the request has the final say, recorded as the `runsOn` override, and
the usual machine-access and reach checks apply. Workers a chat starts share
its computer unless they ask for their own (`sandbox: "new"`).

A Personal (Only me) machine never runs an organization agent chat. This is
checked where the chat finally lands, whatever placed it there: the request's
`targetSandboxId`, a default, or the parent's machine a worker joins (422
`personal_machine_not_allowed`). A person's own default machine ("Your default
machine") is not used for these chats; they follow the agent's Runs on, else
the workspace default. A machine the caller can't read is refused as well (422
`runs_on_unavailable`).

### Workers, publish and moves

Workers a chat starts inherit its tools, approvals and logins; they get the
agent's Instructions only when `workers.shareInstructions` is on. Publishing a
version (or an older one, a rollback) changes what new chats run.
`moveRunningChats` also moves chats on other versions; a moved chat gets the
new Instructions as a history item at its next turn
(`sessions.agent_prompt_version` trails `agent_version` until then).
The publish operation is `pending` until the move runs. When the move cannot
start, the version stays published and the operation is `failed` with
`failureReason`: `move_unavailable` (the deployment has no move workflow),
`move_start_failed` (publish again to retry) or `superseded` (a later publish
came before it started).
If the API stops between saving a publish and starting its move, the
operation stays `pending` until someone who may publish (Editor or Full, or a
key with `agents:manage`) lists the agent's publish operations more than two
minutes later: the listing starts the move again (starting is idempotent).
When the start fails it stays `pending` for the next listing; only a
deployment without a move workflow marks it `failed` (`move_unavailable`).
Viewers' and read-only keys' listings only read. A later publish also ends
it as `superseded`. A move that was already running when a
later publish took over ends `succeeded` with `failureReason: superseded`;
its counts show what it moved before it stopped.

### Access and rollout

Permissions `agents:read`, `agents:manage` and `tool_credentials:write` (in
full organization keys). Organization agents have no home workspace; a
database rule hides them from Slack, Teams and app agent lists, and from the
previous release. The feature is per organization and off by default:
`OPENGENI_ORG_AGENTS_ACCOUNT_IDS` lists the accounts that have it, or `*`
turns it on for every organization. The
Console test chat runs in a per-organization test workspace
(`organization_managed_workspaces.source = 'console_test'`) as the tester's
own test chat principal; nobody is a member of that workspace, and only the
tester reads and continues their test chats, through the `test-chats` routes
([Console roles](opengeni-console.md#roles)). Test chats reach only their own
chat tree (`agentAccess: "session"`), keep no Memory, and their pasted logins
run only for turns the tester's own principal started.

### How Console agents are stored

Console agents (organization agents) are agents an organization defines once
and uses across its workspaces, edited in Console or deployed from code. They
are on per organization (`OPENGENI_ORG_AGENTS_ACCOUNT_IDS`, see
[deployment](deployment.md)); routes are listed in [`http-api.md`](http-api.md).

- Data (migration 1505): an `agents` row with `scope = 'organization'`, no
  home workspace, an `agent_key` unique in the organization,
  `published_revision` and `managed_by` (`console` or `code`). Each version is
  one immutable `agent_revisions` row with `config`, `tool_catalog`, `source`
  and `config_hash` (`sha256:` of `canonicalOrgAgentDefinitionJson`); saving or
  deploying a definition whose hash matches any version reuses that version.
  Publishes and rollbacks are rows in `agent_publish_operations` (a version's
  "published at" comes from them). `agent_workspace_access` lists workspaces
  besides the organization's managed ones where the agent is available.
- Visibility: a restrictive policy hides organization rows unless the
  transaction sets `opengeni.org_agents_v1`. Only
  `packages/db/src/organization-agents.ts` (and the turn worker's reads) set it,
  so Slack placement, Teams routing and the app's agent lists never see them.
  This is not authorization: every route checks permissions first.
- Who: organization keys with `agents:read`, `agents:manage` and
  `tool_credentials:write` (full organization keys hold them through
  `workspace:admin`; explicit keys get `agents:read` from a `:read` preset), and
  the organization's people by Console role: owners and admins everything,
  Editors read and edit Console-managed agents (test chats, publish) except
  ones available in team workspaces (403 `agent_in_team_workspaces`), Viewers
  read, other members nothing (see
  [Console roles](opengeni-console.md#roles)). Only an owner (never a key) switches an agent between Console and
  code management; afterwards Console edits of a code agent answer 409
  `agent_managed_by_code` and deploys to a Console agent 409
  `agent_managed_in_console`.
- Tool servers (`organization_tool_servers`) are referenced by key in versions.
  A shared key and an OAuth client secret are stored encrypted and never
  returned. End users' logins (`end_user_tool_credentials`) are stored per
  managed workspace and end user (`external_user:<id>`), encrypted, write-only;
  a workspace context sees its own, the account context all of the
  organization's (to delete them across workspaces when a server moves to
  another origin or an end user is offboarded, see
  `packages/db/src/end-user-tool-data.ts`).
- Every write records a Console audit row (`agent.*`, `tool_server.*`,
  `tool_credential.*`).
- Drafts run only in the organization's Console test workspace
  (`organization_managed_workspaces.source = 'console_test'`), created by
  `POST .../agents/test-workspace`.
