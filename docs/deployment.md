# Deployment

To install Opengeni for your team on one VM or your own Kubernetes cluster,
start with the short [self-hosting guide](self-hosting.md). This document is
the full reference.

Planning a self-hosted install? [Self-host requirements](../docs-site/guides/self-host-requirements.mdx)
(published at <https://docs.opengeni.ai/guides/self-host-requirements>) lists what
an operator provides, resource requests, every outbound connection with the
setting that avoids it, inbound endpoints, and features that are off by
default. A change to a default-on
network call, an outbound host, or one of those defaults updates that page in
the same change.

Running on AKS? [Running on AKS](aks.md) says where agent sandboxes run (not
inside the cluster), what each autoscaler covers, and how to size a pilot.

## Database backup and recovery

The optional standalone [database backup runner](backups.md) provides verified
deduplicated, encrypted restic dumps, daily/weekly retention, freshness checks and
isolated restoration. Use `bun run deployment:backup --help` or the independent operator
image. Helm's `backup` settings schedule it without giving backup credentials to
the application. This is database-only protection, not a snapshot of object files
or host state; retain provider-native recovery where appropriate.

Workspace/member allowances are on by default. `OPENGENI_USAGE_ALLOWANCES_ENABLED=false`
refuses new budgets and limits but does not disable enforcement of persisted
policies. See [usage allowance rollout](usage-allowances.md#rollout-and-activation).

Per-task usage limits follow the same pattern: apply migrations 0773–0775, upgrade
every API, worker, web, SDK/React and embedded consumer, then enable
`OPENGENI_SESSION_USAGE_LIMITS_ENABLED`. Disabling it refuses new limits but
keeps enforcing persisted ones. See [task usage limit rollout](session-usage-limits.md#rollout-and-activation).

Event triggers for automations (migration 0929) are off by default. Apply the
migration, upgrade every API and worker, then set
`OPENGENI_EVENT_TRIGGERS_ENABLED=true` on the API to turn on event sources, the
public webhook intake at `/v1/webhooks/events/:routeId` and event runs. While it
is off, the intake answers 404, automations cannot be given event triggers, and
no event runs start; stored deliveries and events still expire on schedule
(delivery bodies after 7 days, events after 30). Automations that wake each
other through Opengeni's own events (migration 1105) stop after
`OPENGENI_AUTOMATION_MAX_CHAIN_DEPTH` levels, default 3. See
[automations and events](design/automations-and-events.md).

Webhook senders and the GitHub App are given addresses under
`OPENGENI_PUBLIC_BASE_URL`. If the console is reachable only on a private
network, publish just `POST /v1/webhooks/events/*` and `POST /v1/webhooks/github`
at a public address and set `OPENGENI_WEBHOOK_BASE_URL` to it (for example
`https://hooks.example.com`); webhook URLs, the GitHub App's webhook and MCP
Events callbacks then use that address. Without a public https address, MCP
event sources poll instead of receiving webhooks.

GitHub event sources also need the platform GitHub App's webhook secret,
`OPENGENI_GITHUB_WEBHOOK_SECRET`, and a public webhook address. The
App sends its webhooks to `/v1/webhooks/github`; adding a workspace's GitHub
source points an App without a webhook URL there automatically. An App whose
webhook already points elsewhere is left alone, and the person adding the
source is told what to change. The events a trigger can use are the ones the
App subscribes to under its Permissions & events settings: issues, issue
comments, pull requests, reviews, review comments, pushes and releases, plus
check runs, check suites and workflow runs for CI.

Allowance accounting tables are in `opengeni_private`, with FORCE RLS and
EXECUTE-only lifecycle access. This preserves older binaries' exact data-schema
inventory during a rolling upgrade; no maintenance drain is required for these
additions. The final `knowledge_index_claim` replacement pins
`pg_catalog, <data schema>, pg_temp`, so temporary tables cannot shadow its
accounting sources. Upgrade consumers before enabling producer writes.

## People suspended or offboarded before 2121

Only for an installation whose database owner does not have `BYPASSRLS`. There,
suspending or offboarding a member skipped the member's private chats and the
chats they had started from an app. Since `2121` the commands reach them, but
what was skipped before is still there.

Check once after upgrading. Before `2142`, also check **before giving that owner
`BYPASSRLS`**: until then a waiting message in such a chat fails to start only
because the owner can't see the chat, so it would start with that right. Since
`2142` it is refused whoever owns the database, and so is a goal in such a chat;
only a result that arrives later, such as a child chat's, still starts a turn.
Run the check as a superuser or a separate role with `BYPASSRLS`, never by giving
the right to the owner. Nothing is written, and the result has only ids and
numbers:

```sql
begin transaction read only;
set local row_security = off;
with chat as (
  select member.account_id, member.id as membership_id, member.status, session.id
  from organization_memberships member
  join sessions session on session.account_id = member.account_id
    and session.owner_organization_membership_id = member.id
  where member.status in ('suspended', 'revoked')
    and (session.visibility = 'user_private' or session.site_access_root_id is not null)
), still_open as (
  select turn.session_id, 'turns' as kind from session_turns turn
  where turn.status in ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
    -- A turn that is being stopped right now.
    and not exists (
      select 1 from session_attempt_interruptions stop
      where stop.attempt_id = turn.active_attempt_id
        and stop.kind = 'organization_membership_revoked'
    )
  union all
  select call.session_id, 'calls' from session_realtime_modes call
  where call.state = 'active'
  union all
  select waiting.session_id, 'updates' from session_system_updates waiting
  where waiting.state = 'pending'
  union all
  select goal.session_id, 'goals' from session_goals goal
  where goal.status = 'active'
  union all
  select task.reusable_session_id, 'schedules' from scheduled_tasks task
  where task.status = 'active' and task.deleted_at is null
)
select account_id, membership_id, status, jsonb_object_agg(kind, amount) as still_open
from (
  select chat.account_id, chat.membership_id, chat.status, still_open.kind, count(*) as amount
  from chat join still_open on still_open.session_id = chat.id
  group by chat.account_id, chat.membership_id, chat.status, still_open.kind
) counted
group by account_id, membership_id, status
order by account_id, membership_id;
rollback;
```

No rows means there is nothing to do. Otherwise, by `status`:

- `suspended`, and the person is not coming back: offboard them. That stops
  everything in one step.
- `suspended`, and the person may come back: reactivate them and suspend them
  again. Stop the turn workers first and start them again afterwards. Between the
  two commands a queued turn in the person's Personal workspace could start
  otherwise; the second command would interrupt it. Suspending ends access to
  shared workspaces, so no turn can start there.
- `revoked`: no command reaches these chats. Since `2142` their messages and
  goals can't start. Before it, don't give the owner `BYPASSRLS`. Report the
  result to the maintainers either way: calls and schedules may still be open.

## Deletion after the retention period (2124, 2125, 2171)

The migrations are rolling and need no configuration. `2124` builds an index
concurrently; `2125` and `2171` replace the retention routines. The previous
release can run the sweep on the new schema.

Before 2125, `bun run db:sweep-organization-retention` could report a deletion
as completed and leave rows and stored files behind, mainly when the database
owner does not have `BYPASSRLS`. If you have run it without `--dry-run`, check
once after upgrading, as a superuser or a role with `BYPASSRLS`. Without that
right the query stops instead of showing too little. Nothing is written:

```sql
begin transaction read only;
set local row_security = off;
select member.account_id, member.id as membership_id, workspace.id as personal_workspace_id,
  (select jsonb_object_agg(kind, amount) from (
     select resource_kind as kind, count(*) as amount
     from opengeni_private.retention_owned_resources_v1(
       member.account_id, member.id, member.subject_id)
     group by resource_kind
     union all
     select 'personalWorkspaces', count(*) from workspaces
     where workspaces.id = workspace.id having count(*) > 0
     union all
     select 'files', count(*) from files
     where files.workspace_id = workspace.id
       and (files.private_owner_subject_ids is null
         or files.private_owner_subject_ids <@ array[member.subject_id])
     having count(*) > 0
     union all
     select 'onlyMeFilesElsewhere', count(*) from files
     where files.account_id = member.account_id
       and files.workspace_id is distinct from workspace.id
       and files.private_owner_subject_ids = array[member.subject_id]
     having count(*) > 0
   ) counted) as left_behind
from organization_user_retention_deletions deletion
join organization_memberships member
  on member.account_id = deletion.account_id and member.id = deletion.membership_id
left join lateral (
  select (event.result ->> 'personalWorkspaceId')::uuid as id
  from organization_user_retention_deletion_events event
  where event.membership_id = member.id and event.kind = 'claimed'
    and event.result ->> 'personalWorkspaceId' is not null
  order by event.created_at desc limit 1
) workspace on true
where deletion.state = 'completed';
rollback;
```

`left_behind` is empty when no rows are left. A deletion completed before 2171
left `knowledge`, `skills`, `instructions` and `learningSettings`: what only the
member could read, which nobody else can open. `onlyMeFilesElsewhere` are the
member's Only me files outside their Personal workspace. Later deletions keep
only those that a chat or something else still uses. For stored files, list these
prefixes in the configured bucket for each `personal_workspace_id`; all of them
should be empty:

- `workspaces/<personal_workspace_id>/`
- `workspace-captures/<personal_workspace_id>/`
- `session-archives/<personal_workspace_id>/`
- `feedback/<account_id>/<personal_workspace_id>/`

A file whose row is also still there, such as another member's private file, was
kept on purpose. If the query or the listing shows anything else, keep both
results and contact the maintainers; there is no repair command yet.

## Stored files of deleted workspaces (2172)

The migration is rolling and needs no configuration. Deleting a workspace now
also removes its uploaded and generated files, recordings, app pages, captures,
browser state and feedback screenshots from object storage. Until now only app
package files and Site Data files went. It works from the moment the migration
has run, also for a workspace the previous release deletes.

The API removes the files after the deletion, at most 64 a second per replica.
A workspace with 100,000 files therefore takes about half an hour or more, and
its deletion takes a few seconds longer. Rows in
`workspace_deletion_cleanup_outbox` show what is left, and `last_error` why
something failed. A person's private files are not the workspace's and stay.

Files of workspaces deleted earlier are still in the bucket, and no row names
them any more. To find them, list the workspace ids under `workspaces/`,
`workspace-captures/` and `feedback/<account_id>/`, and compare them with the
`workspaces` table. Keep any object that `files.object_key` or
`editable_artifact_blob_refs.object_reference` still names. There is no command
for this yet.

## Deleting a published file (2218)

The migration is rolling and needs no configuration. It adds
`delete_published_file_v1`, which deletes a file a person published to Artifacts,
and withholds it: the previous release rejects a runtime grant on a routine it
doesn't know. **Delete…** on files therefore appears once a later migration
grants it. Until then nothing can delete such a file, as before.

It also replaces `retention_files_named_v1` from 2125, which finds the files that
chats, turns and schedules name, with a version that gives the same answer without
collecting every text first. Deleting a member's data uses the same function, in
the previous release too, and gets the same result sooner. The stored object
is removed after the commit through `workspace_deletion_cleanup_outbox`, like
the files of a deleted workspace, so a row there can now belong to a workspace
that still exists.

## Automations in a chat hidden from their owner (2322)

The migration is rolling and needs no configuration. It adds two functions with
which a person can find, pause and delete their own automation after somebody
else made its chat Only me. It withholds both, because the previous release
rejects a runtime grant on a routine it doesn't know. These automations
therefore appear in the owner's list once a later migration grants the
functions. Until then they stay hidden from the owner, as before. Where the
runtime role owns the functions, they appear at once.

## Azure AI Foundry connections and endpoint request options (2080)

The migration is rolling: it adds two nullable columns (`compatible_auth_header`,
`compatible_api_version`) to `organization_model_provider_connections` with check
constraints that every existing row satisfies. See
[Azure OpenAI and Azure AI Foundry on a self-hosted install](azure-foundry.md)
for the connections themselves.

**Rollout order.** The new **Send the key as** and **API version** options on
OpenAI-compatible endpoints are saved by the API but applied by the workers.
Finish rolling out the API, the control worker and the turn worker before
anyone connects an endpoint with either option. Until then an older worker
fails closed: it refuses to route a workspace endpoint saved with the options
(its stricter metadata check rejects them), and it calls an organization
endpoint without the `api-key` header and `api-version` query, which the
endpoint refuses. The key only ever goes to the URL the administrator
connected. Endpoints saved without the options behave exactly as before
throughout the rollout.

**Instance metadata endpoint.** With
`OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` (or
`OPENGENI_AZURE_OPENAI_AUTH_MODE=managed_identity` for the built-in provider),
the API and both workers must reach Azure's instance metadata endpoint
(`169.254.169.254`); sandboxes must not, because a process that reaches it gets
tokens for every role the host's identity holds. Block it on every network
attached to Docker sandbox containers (verify from a sandbox) or use a remote
sandbox backend, and keep the identity's roles minimal. A Docker sandbox that
can reach the endpoint is refused with the firewall rule to add. With
`OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true`, whichever identity it
uses, the API and workers start only when
`OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` names the
resources or is `*`, except in local access mode
([Sign in without keys](azure-foundry.md#sign-in-without-keys-managed-identity)).

## Organization instructions (2077)

`2077_organization_instruction_policy.sql` is rolling: it adds new FORCE-RLS
tables that only this release reads and writes. Turn workers from before it
never compose organization instructions, so the API refuses saves and
rollbacks (409 `ORGANIZATION_INSTRUCTIONS_NOT_ENABLED`) until
`OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED=true` (default false; the
deployment artifacts render it explicitly). Set it on the API only once every
turn worker, and every image a rollback could restore, runs this release or
later. Reading stays available while it is off, and turning it off later stops
new changes without removing text already saved. See
[workspace instruction policies](workspace-instruction-policies.md#organization-instructions).

## Workspace list pages (1893, 1917, 2149)

All three migrations are rolling. `1893_workspaces_account_created_idx.sql`
builds `workspaces_account_created_idx` on `(account_id, created_at, id)`
concurrently, so it takes no write lock. `1917_organization_workspace_page.sql`
creates `opengeni_private.list_organization_workspace_page_v1`, which selects
one page of an organization's shared workspaces on that index, withheld from
the runtime. `2149_grant_organization_workspace_page.sql` grants it, and from
that release readiness requires the grant: an organization key's
`GET /v1/workspaces?view=page` reads only its page. The release before it
accepts the grant and uses it as soon as it exists, so both run side by side
and rolling back needs no database change. A release older than 1917 refuses
the grant; to go back that far, first revoke it from the runtime role. No
configuration is needed.

## Owner routines and the caller's temporary schema (1866, 1867, 1868, 1931, 1968, 1989)

All six migrations are rolling. Routines the migration owner owns run as the
owner, and PostgreSQL searches the calling session's temporary schema first
for tables, views and types unless the routine's `search_path` lists `pg_temp`
last. `1866_owner_routines_temp_schema_last.sql` lists it last on every owner
routine that older readiness lets change. Older readiness requires exactly
`search_path=pg_catalog` on 27 due checks and capability predicates, so
`1867_owner_definer_bodies_name_types_by_schema.sql` writes the types in their
bodies with their schema (`pg_catalog.uuid`) instead. It does the same for the
SQL policy and constraint helpers that pin no path (so they can be inlined),
which resolve names with their caller's path. Signatures, grants, owners,
settings and results do not change. A routine whose installed body differs
from what the migration expects is left alone with a warning; check the
migration log for `left alone`.

`1931_owner_routines_catalog_path_temp_last.sql` (rolling) then sets those 27
routines to `search_path = pg_catalog, pg_temp`, keeping their other settings.
Readiness accepts that path from @opengeni/db 6.46.0 (the release with 1866),
so 1931 is rolling only from 6.46.0 or later; an install upgrading from 6.45.1
or older applies it in a maintenance window, because its old pods fail
readiness once 1931 commits. It also appends `pg_temp` to any other routine
the migration owner owns in the data schema or an `opengeni_` schema that
still pins a path without it, so an install where 1866 left one alone gets a
second pass. On an install whose data schema is `public` this includes any
function there that the migration owner owns and that pins a path. After it,
every owner routine that pins a path lists `pg_temp` last. It too logs
`left alone` for a routine it skips. From the release with 1989 readiness
accepts only `pg_catalog, pg_temp` for those 27 routines (and only
`pg_catalog, <data schema>, pg_temp` for the maintenance-probe routines), so
an install where 1931 left one alone fails `db:assert-runtime-posture` in the
migration job until its path is fixed.

`1968_runtime_role_owner_trigger_execute.sql` (rolling) revokes EXECUTE from
PUBLIC and the application roles on the trigger functions the migration owner
owns in the data schema and the `opengeni_` schemas. Triggers fire without
it. Readiness up to @opengeni/db 6.47.0 still requires the grant on some
private trigger functions, so those keep it for now (role provisioning keeps
exactly those too); a later release revokes them. Every SECURITY DEFINER
trigger function the migration owner owns now first refuses to run for a
table whose owner lacks its rights (only the owner itself, a member of it or
a superuser has them), so a grant left in place or restored later
lends no owner rights. One it cannot change that way (not PL/pgSQL, or
attached to another role's table) is left as it is with a warning and loses
its grants. `opengeni_private.ensure_workspace_session_activity_revision`,
whose runtime grant older readiness also requires, now writes only to a
schema whose revisions table has such an owner. Readiness from @opengeni/db
6.15.0 on reports a revoked grant it expects as degraded and pods keep
serving; an install still on an older release should drain its old pods
before this migration runs. On a `public` install the revoke covers every
trigger function the migration owner owns in that schema.

`1989_runtime_role_owner_trigger_execute_rest.sql` (rolling) revokes the
grants 1968 kept: EXECUTE for PUBLIC and the application roles on every
trigger function the migration owner owns in the data schema and the
`opengeni_` schemas, and on
`opengeni_private.ensure_workspace_session_activity_revision`. Readiness from
@opengeni/db 6.48.0 (the release with 1968) requires neither; readiness from
6.15.0 to 6.47.0 reports them as degraded and keeps serving. Role
provisioning revokes the same grants on every run, so it also clears the
default PUBLIC grant of a trigger function a later migration creates. From
this release the strict posture check (`db:assert-runtime-posture`, the
compatibility workflow) rejects runtime or PUBLIC EXECUTE on an owner trigger
function or the seed. Running pods report it as degraded instead of going
unready, because a later migration's new trigger function holds PUBLIC's
default grant until role provisioning revokes it.

`1868_subscription_connection_lifecycle_policies_name_routine_by_schema.sql`
makes two `subscription_connections` policies look up the lifecycle routine
whose owner they admit by schema and argument types. Before, a runtime session
that could create in a schema on its own path could create a same-named
function there and read or delete other tenants' connections. Like 1867, it
leaves a changed policy alone with a warning.

Opengeni does not revoke PUBLIC's TEMPORARY privilege or, on clusters created
before PostgreSQL 15, PUBLIC's CREATE on schema `public`. In an embedded
install both belong to the host database and its other roles. A standalone
install already fails readiness if the runtime role can create in its data
schema `public`, and its migration owner may create there only through that
grant. Readiness does not check `public` on an embedded install, whose owner
routines list it after their data schema; a role that can create there could
add a function overload they would pick. If the host does not need it, run
`REVOKE CREATE ON SCHEMA public FROM PUBLIC` as the schema's owner.

## Dropping unread session indexes (1862)

`1862_drop_unread_session_write_indexes.sql` is rolling: it drops two indexes
that every write to their table maintains and no query reads.
`sessions_workspace_activity_revision_idx` orders by a column nothing reads in
order, and because it includes `updated_at`, every session update inserts into
it. `session_events_meaningful_attention_idx` is the 0503 attention index that
only API processes older than 0527 probed. Each `DROP INDEX` takes its table's
exclusive lock briefly, under the migrator's 5 s lock timeout.

The other `updated_at` indexes on `sessions` went with 2210 to 2212 (below).

## Session updates in place (2145 and 2209 to 2212)

A turn updates its `sessions` row many times. PostgreSQL can write such an
update beside the old version of the row and leave every index alone (a HOT
update), but only if no index contains a column that changed and the page has
room. Three indexes contained `updated_at` or `activity_xid`, which change with
every update that counts as activity, so each of those updates wrote to every
index of the table. Lists take their order from `session_event_cursors` (1878),
so nothing reads the three in order any more.

- 2145 sets the table's fill factor to 75: pages written from now on keep a
  quarter free for updates. Full pages change only as their rows are updated,
  so the share of HOT updates in `pg_stat_user_tables` rises over days on an
  installation with a long history. Do not run `VACUUM FULL` for it; that
  blocks the table.
- 2209 builds `sessions_workspace_creator_idx`, which finds the chats somebody
  created, the one use that was left.
- 2210 to 2212 drop `sessions_workspace_activity_xid_idx`,
  `sessions_workspace_creator_updated_id_idx` and
  `sessions_workspace_updated_id_idx`, each on its own and without blocking
  reads or writes.

All five are rolling. Like every concurrent index migration, the last four wait
for transactions that are already open, so a long backup or a forgotten open
transaction delays the migrator, not the traffic. The rollout waits too if they
run before it, which they do when a later migration in the same release has to
run before the rollout. The previous release's queries work with either set of
indexes. An index that `pg_stat_user_indexes` still shows as used is not always
read by a query: the planner looks up the smallest and largest `workspace_id`
through one of the indexes that start with it.

## Removing content masking (1259)

This release stops masking secret values and secret-shaped text in tool
results, model input and storage (docs/secrets.md, "Agent-visible content").
`1259_drop_audit_events_secret_used_index.sql` is rolling: it drops the index
only masking used; a previous-release worker that still loads earlier secret
uses during the rollout falls back to the workspace audit index.

Each active chat takes about one prompt-cache miss on its first request after
the upgrade, because the model input is no longer re-masked; later requests
repeat earlier items byte for byte.

After the rollout, run the one-off tool-name fix with a maintenance
connection (superuser or `BYPASSRLS`):

```sh
OPENGENI_MAINTENANCE_DATABASE_URL=... bun run db:repair-invalid-tool-names           # dry run: counts
OPENGENI_MAINTENANCE_DATABASE_URL=... bun run db:repair-invalid-tool-names --apply   # writes
```

It gives every stored tool name a provider would reject (a masked name, or a
dotted `server.tool` call stored as written) one valid name per session in
model history and saved run states, and changes nothing else. Earlier releases
repaired these names on every request; this release no longer does, so a chat
holding one fails with a provider 400 until the fix runs. Rerunning it is a
no-op.

## Receiving chat execution context (0608)

`0608_receiver_execution_context.sql` requires maintenance. Stop every API,
control-worker and turn-worker database writer; supply their complete login list
through `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`, migrate, and provision
runtime roles. Start only images containing this migration's context-aware inbox
code. After activation, recover forward; do not restart older writers.

The backfill selects each chat's latest proved, started user/API request within
its current execution-authority epoch. Queued or refused requests do not qualify.
Chats without a qualifying request retain explicit-source inbox behavior until
a new user/API request starts. Existing inbox rows and read receipts are unchanged.

## Scheduled Slack channel posts (0530)

`0530_scheduled_slack_bot_messages.sql` is rolling. It adds the private
`opengeni_private.scheduled_slack_bot_messages` table and its two runtime
capabilities; the public-schema table inventory of older processes is
unchanged. Run `db:provision-roles` after it as usual. Older API and worker
processes ignore the new `slackBotChannelId` task field, so a task keeps
running without the posting tools until the matching worker creates its next
run. See [`slack-bot.md`](slack-bot.md#scheduled-tasks).

## Organization Slack bot posting (0622)

`0622_organization_slack_bot_delivery.sql` is rolling. It adds private, explicit
organization-admin bot sharing and extends immutable prepared messages to ordinary
chats. Existing installations are not automatically shared. Deploy the matching
API and workers, then enable **Use the bot across the organization** in the
installation workspace's Slack settings. Personal accounts are unchanged.

## Assistant message phases (0527)

`0527_session_attention_excludes_commentary.sql` is rolling: it builds the
commentary-free attention index concurrently, and the 0503 index keeps serving
older API processes. The same predicate admits a `turn.completed` whose
`reply` records the answer a human's message received before its turn waited
for input. Workers from this release stream one
`agent.message.completed` per assistant message, including progress notes
(`phase: "commentary"`). Only API processes from the same release treat those as
activity. While an older API process still runs next to a newer worker, it can
post up to three progress notes per Slack interaction, wake `session_wait`
change mode on each note, and mark a session unread for a note. Roll the API
before the workers to avoid that window; nothing is stored wrongly either way.
Migration 1862 drops `session_events_meaningful_attention_idx` (the 0503 index)
and its schema entry.

## Signup and free-credit abuse controls

See [signup abuse protection](signup-abuse-protection.md) for Turnstile configuration,
rolling migrations 0981–0982, operator review, and default-off automatic holds.
Funding enforcement requires every API and worker reader to be upgraded first.

## Verified signup trial runtime switch (0521)

**Current behavior after 0845:** new verified signup receipts carry zero money
and establish one-human/one-org eligibility for monthly Free credit. Existing
positive trial balances remain untouched. Neither of the legacy money switches
below disables eligibility or re-enables a signup bonus. No production config
edit is needed to stop bonus money; monthly funding still requires enabled
subscription plans and the configured free-credit model policy. There is no
eligibility backfill. See [subscription plans](subscription-plans.md).

The remainder of this section documents the historical, pre-0845 money switch.

`0521_verified_signup_trial_runtime_switch.sql` is a rolling migration. It needs
no drain and no `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`; migrate, then
run the normal `db:provision-roles`. Its seed revision allows grants, so this
migration changes no behavior on its own.

A new verified self-service setup gets the one-time $10 trial credit only when
**both** switches allow it:

- `OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED` is the deployment master
  opt-in. The API reads it at startup, so changing it needs a config rollout
  and an API restart. Leave it `false` until the campaign is approved.
- The runtime switch is the newest row of the append-only
  `opengeni_private.verified_signup_trial_switch_revisions` table. Use it as
  the fast kill switch for abuse response. A change applies to the next setup
  transaction on every API replica, with no deploy or restart.

To pause or resume grants, connect as the migration owner (the role in
`OPENGENI_MIGRATIONS_DATABASE_URL`) and call the audited setter:

```sql
select set_verified_signup_trial_credits_enabled(
  false,                                                        -- true resumes grants
  'github:<owner>/<repo>:actor:<actor>:run:<run id>:attempt:<n>', -- operator identity, 1-200 characters
  'abuse response: pause signup trial'                          -- reason, 6-1000 characters
);
```

Use the same `github:<owner>/<repo>:actor:<actor>:run:<run id>:attempt:<n>`
identity that an audited CI operator job records, so manual and automated
revisions read the same in the audit table.

It returns the new revision as JSON (`revision`, `grantsEnabled`,
`previousGrantsEnabled`, `changed`, `operator`, `reason`, `databaseRole`,
`changedAt`). Every call appends one revision, even when the value does not
change, and records the calling database login. Revisions cannot be updated,
deleted, or truncated. Run it from an audited, access-controlled operator job
(for example, a protected CI environment that already holds the migration
credentials), never from an application pod. Read the current state with:

```sql
select revision, grants_enabled, previous_grants_enabled, operator, reason,
       database_role, changed_at
from opengeni_private.verified_signup_trial_switch_revisions
order by revision desc
limit 1;
```

What the switch guarantees:

- The setter holds an exclusive advisory lock until commit. Each grant takes
  the shared form of that lock before it reads the switch. After a disable
  commits, no setup that commits later can still receive a grant.
- A setup that runs while grants are off still succeeds, but gets no credit.
  Turning grants back on never backfills it: its one-shot receipt already
  exists.
- The setter is `SECURITY DEFINER` and callable only by its owner. PUBLIC and
  every runtime role lack `EXECUTE`. The migration strips every non-owner
  grant on the table and the setter at creation, including grants from default
  privileges. `db:provision-roles` revokes any later stray grant, and runtime
  posture fails readiness if a runtime role can call the setter or write the
  table. Runtime roles get `SELECT` only, from `db:provision-roles`.
- If the table has no revision, grants fail closed.

The control worker's sandbox-lease reaper pass (`OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS`,
default 30 seconds) publishes two 0/1 gauges:

- `opengeni_verified_signup_trial_credits_runtime_enabled`: the runtime switch
  (1 allows grants, 0 blocks them).
- `opengeni_verified_signup_trial_credits_deployment_enabled`: the
  `OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED` master opt-in as the worker's
  configuration sees it. The chart and deployment tooling give the API and the
  workers the same shared setting.

New grants happen only while both gauges are 1. The runtime gauge alone reads 1
on every deployment that never opted in, so never read it as "the trial is live".

## New account sign-up switch (0596)

`0596_managed_auth_new_signups_switch.sql` is a rolling migration with the same
shape as the 0521 trial switch above. It needs no drain and no
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`; migrate, then run the normal
`db:provision-roles`. Its seed revision keeps sign-ups open, so this migration
changes no behavior on its own.

It is the launch-load safety switch for managed deployments: it stops new people
from creating accounts without affecting anyone who already has one. A new
managed account is created only when **both** switches allow it:

- `OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED` (default `true`) is the
  deployment ceiling. The API reads it at startup, so changing it needs a config
  rollout and an API restart. Set it with the API's own `api.extraEnv` so only
  the API Deployment rolls (changing the shared `config` map restarts every
  component that mounts it). While it is `false`, Better Auth is also built with
  `emailAndPassword.disableSignUp` and per-provider `disableSignUp`.
- The runtime switch is the newest row of the append-only
  `opengeni_private.managed_auth_new_signups_switch_revisions` table. Use it as
  the fast path during a launch. The API reads it on every sign-up request and
  every `GET /v1/config/client`, so a change applies to the next request on
  every API replica, with no deploy or restart. Sessions are untouched, so
  nobody is signed out.

To pause or reopen sign-ups, connect as the migration owner (the role in
`OPENGENI_MIGRATIONS_DATABASE_URL`) and call the audited setter:

```sql
select set_managed_auth_new_signups_enabled(
  false,                                                        -- true reopens sign-ups
  'github:<owner>/<repo>:actor:<actor>:run:<run id>:attempt:<n>', -- operator identity, 1-200 characters
  'launch load: pause new sign-ups'                             -- reason, 6-1000 characters
);
```

Use the same operator identity convention as the 0521 switch. The setter
returns the new revision as JSON (`revision`, `signupsEnabled`,
`previousSignupsEnabled`, `changed`, `operator`, `reason`, `databaseRole`,
`changedAt`); every call appends one revision, even without a change, and
records the calling database login. Revisions cannot be updated, deleted, or
truncated. Run it from the same audited, access-controlled operator path as the
0521 switch, never from an application pod. Read the current state with:

```sql
select revision, signups_enabled, previous_signups_enabled, operator, reason,
       database_role, changed_at
from opengeni_private.managed_auth_new_signups_switch_revisions
order by revision desc
limit 1;
```

Then confirm the combined decision the browser sees:

```bash
curl -s "$OPENGENI_PUBLIC_BASE_URL/v1/config/client" | jq '.auth.newSignupsEnabled'   # false
```

Do not probe by submitting a real sign-up: while sign-ups are open it creates
an account and sends a verification email.

While sign-ups are paused (by either switch):

- `POST /v1/auth/sign-up/email` is refused with `403`
  `{ "code": "NEW_SIGNUPS_PAUSED", "message": "..." }` before any password
  hashing or email, for new and already-registered addresses alike (no account
  enumeration). The Better Auth user-create hook refuses every other creation
  path with the same code.
- Google and GitHub refuse an unknown provider account, including one that
  asks for `requestSignUp`; the browser returns with `error=signup_disabled`.
- Existing humans are unaffected: email and social sign-in (including verified
  linking of a new provider to an existing human), existing sessions, password
  reset, email verification of accounts that already exist, post-sign-in
  organization setup, and invitation acceptance by a signed-in human.
- Invited people can still create their account from the invitation link
  (`/setup-account`, `POST /v1/auth/organization-setup`): that path is bound to
  the pending invitation and does not create users through Better Auth. See
  [organization tenancy](organization-tenancy.md#post-sign-in-organization-setup-and-one-time-invited-user-setup-0348).
- `GET /v1/config/client` reports `auth.newSignupsEnabled: false`, and the web
  sign-up screen shows a capacity message with sign-in still available instead
  of the form and social buttons. A tab opened before the pause switches to the
  same message when its sign-up is refused. A tab opened while paused shows the
  form again after a reload once sign-ups reopen.

Nothing is queued while sign-ups are paused; people who were turned away try
again later.

What the switch guarantees:

- A read failure never decides sign-ups on its own: the API keeps the last
  value it observed, and before its first successful read it follows the
  deployment ceiling. A missing revision (an API running before the migration)
  also follows the ceiling.
- A sign-up request that already passed the check when the setter commits may
  still finish; every request that starts after the commit sees the new value.
- The setter is `SECURITY DEFINER` and callable only by its owner. PUBLIC and
  every runtime role lack `EXECUTE`. The migration strips every non-owner grant
  on the table and the setter at creation, `db:provision-roles` revokes any
  later stray grant, and runtime posture fails readiness if a runtime role can
  call the setter or write the table. Runtime roles get `SELECT` only.

The control worker's sandbox-lease reaper pass publishes
`opengeni_managed_auth_new_signups_runtime_enabled` (1 open, 0 paused) for the
runtime switch. It does not see the API-only ceiling; `/v1/config/client` is
the combined answer.

## Meaningful child attention (0503)

`0585_session_attention_cursor.sql` persists the newest meaningful attention
sequence in the narrow event cursor. Stop the declared application login roles
for this maintenance migration: it backfills one indexed history probe per
existing cursor and restores FORCE RLS in the same transaction. Cursor-backed
readers must start after the migration commits. Older writers remain compatible
because the existing event-insert trigger advances the raw and meaningful
frontiers together; the change does not alter personal acknowledgements or
rewrite event history. The current partial attention index remains available
for exact content and lifecycle evidence reads.

`0503_session_meaningful_attention.sql` is a maintenance migration. Stop all old
API/control/turn workers, provide the exact application login list through
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (or `applicationDatabaseRoles`),
and migrate before starting the matching binary. Do not restart pre-0503 writers:
they do not maintain the new personal `manually_unread_through` intent fence.
The nullable sequence (not a sticky boolean) is necessary to distinguish replay
of an old answer from consumption of activity newer than a human mark-unread.
Existing attention revisions do not record that event position. Although the
column is additive, old attention writers neither capture nor clear its fence
and old claim writers still advance to the current raw cursor. A mixed-version
rollout would therefore violate the attention contract; this focused migration
uses a drain rather than adding a second compatibility-trigger protocol.

The owner-only transactional NO FORCE windows cover `session_pins`,
`session_event_cursors`, and `session_events` and restore FORCE RLS before commit. The backfill protects
ambiguous historical human attention intent at the migration-time raw frontier;
only a newer proven consumed event or explicit mark-read clears that protection.
Human-read-through-final rows followed only by cleanup are not fenced. The old
schema cannot distinguish a manual mark made only against housekeeping from such
a read; no historical intent is invented when meaningful work is already read.
The backfill never advances an acknowledgement cursor. Meaningful frontier derivation clears bookkeeping-only dots without a
backfill over event history. Optional bounded historical consumption repair is
dry-run by default; see [session monitoring](session-monitoring-mcp.md#child-unread-and-consumption).

## Unpaid fleet limits

The free compute bounds (`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`) limit each
unpaid organization and person; fleet limits bound every unpaid organization
together, so many fresh accounts cannot add up to a large fleet.
`OPENGENI_SANDBOX_FLEET_LIMITS_JSON` (separate from the plan limits, so it can
change during a rolling deploy: unknown fields are ignored and a malformed
value keeps its default) overrides these defaults; `null` removes one bound:

| Field | Default | Effect |
| --- | --- | --- |
| `unpaidRunningBoxes` | 40 | Starting or warm boxes of all unpaid organizations together. A sleeping compute sandbox no turn holds does not count. |
| `unpaidBoxSecondsPerDay` | 1080000 (300 box-hours) | Metered `sandbox.warm_seconds` of unpaid organizations since 00:00 UTC; past it no new unpaid box starts until the next UTC day. |
| `youngOrganizationAgeMs` / `youngOrganizationRunningBoxes` | 86400000 (24 h) / 1 | An unpaid organization younger than the age runs at most this many boxes (chat, terminal and browser share one box). |
| `youngOrganizationBoxSeconds` | 21600 (6 box-hours) | Metered box time a young unpaid organization gets since it was created; past it, like a spent daily budget, no box starts and only a box a turn holds stays usable until the organization is older. |
| `youngTurnlessBoxSeconds` | 900 (15 box-minutes) | Metered box time a young unpaid organization in which no turn was ever started gets (a desktop, browser, terminal or viewer with no chat). Past it, someone using a running box keeps it, but a box that is not running does not start again for holders other than a turn (`young_turnless`), and the reaper drains a box no turn holds once it is idle (`compute_turnless`, see `youngTurnlessIdleMs`). Starting a chat always works and lifts it. 95% of new people start their first turn within 15 minutes of their first session. |
| `youngTurnlessIdleMs` | 300000 (5 minutes) | How long nothing on such a box (requests, reported viewer interaction, processes, Browser/ComputerSessions) must be active before the turnless drain. A box running a command or holding a Browser/ComputerSession is never drained for this. |
| `pressureEngageWarmBoxes` / `pressureReleaseWarmBoxes` / `pressureReleaseAfterMs` / `pressureUnpaidRunningBoxes` | 50 / 40 / 900000 (15 min) / 15 | When more managed boxes (every plan, self-hosted ones and sleeping compute sandboxes no turn holds excluded) are warm than the engage level, the unpaid cap drops to the pressure cap until every reading for the release window is below the release level. |

Unpaid means the free compute bounds' rule: tiers `free`, `new`, `none` and
`restricted` with no `credit_topup` and no Stripe subscription. Paid,
Enterprise, host-provisioned and credit-buying organizations are never counted
or limited, and self-hosted backends are exempt. Without subscription plans
(`OPENGENI_SUBSCRIPTION_PLANS_ENABLED` off) `none` is not unpaid: no
organization ever gets a plan row there, so `none` is every organization's
ordinary tier.

Plan and fleet limits are applied by lease admission, so they need
`OPENGENI_SANDBOX_OWNERSHIP_ENABLED`: without it a turn's box is created per
run outside any lease, where no limit can apply. Startup refuses a deployment
that sets `OPENGENI_SUBSCRIPTION_PLANS_ENABLED`,
`OPENGENI_SANDBOX_PLAN_LIMITS_JSON` or `OPENGENI_SANDBOX_FLEET_LIMITS_JSON`
with ownership off.

- Admission checks the fleet only when it elects a new box (cold to warming) or wakes a sleeping compute sandbox no turn holds, for every holder kind; joining a running box, so a turn already on a warm awake box, is never refused. A refusal is `sandbox_capacity_unpaid_busy` (HTTP 429 for terminals, viewers and Browser/ComputerSessions); an agent turn fails with the same message instead of retrying. The young-organization running limit is the organization's running limit, so a turn beyond it waits for its box like any running-box limit; a spent young box time fails the turn with its reason (`sandbox_compute_unavailable`).
- The running cap counts under one transaction advisory lock, so concurrent admissions cannot overshoot it. Boxes are marked unpaid (`sandbox_leases.compute_unpaid`) when elected.
- Pressure reads the live count of starting or warm boxes on managed providers (`opengeni_private.sandbox_fleet_warm_boxes_v1()`) at most every 15 seconds per process. Managed compute spend is watched outside the application, so this count is the in-application proxy for it. Self-hosted (Connected Machine) boxes cost the deployment nothing and are exempt, so they never count toward pressure. Migration 1492 created that function withheld and 1575 grants it; 1574 leaves sleeping compute sandboxes out of it. A runtime whose database does not grant it yet reads the count of every lease (`opengeni_private.count_sandbox_leases_by_liveness()`, the source of `opengeni:sandbox_leases:fresh_max`), self-hosted ones included.
- Without subscription plans the reaper does not read or report pressure (no `opengeni_sandbox_fleet_warm_boxes`, never the `pressure` state), because every organization's ordinary tier there (`none`) is not unpaid. Admission still applies pressure to an organization it finds unpaid.
- Unpaid admissions fail closed: if the warm count cannot be read for two minutes, or the unpaid count or today's box time cannot be read, a new unpaid box is refused and `opengeni_sandbox_compute_standing_fallbacks_total{part="fleet"}` counts it. Paid admissions never read the fleet.
- The unpaid count and today's box time come from the `SECURITY DEFINER` function `opengeni_private.sandbox_unpaid_fleet_v1` (migration 1486, created withheld), which migration 1490 grants to the runtime in the following release.
- Each reaper pass records `opengeni_sandbox_unpaid_fleet_checks_total{state}` (`normal`, `pressure`, `daily_budget_exhausted`) and the gauges `opengeni_sandbox_fleet_warm_boxes`, `opengeni_sandbox_unpaid_fleet_running_boxes` and `opengeni_sandbox_unpaid_fleet_box_seconds_today`. `OpenGeniUnpaidSandboxDailyBudgetExhausted` pages while the budget is spent; `OpenGeniSandboxFleetPressureEngaged` warns while pressure holds. The daily breaker stops new boxes only: running boxes keep their organizations' own bounds.

## Consented sandbox recovery (0495)

Fresh bootstrap may migrate before runtime roles exist. Migration 0495 grants
read access to existing configured roles only; normal `db:provision-roles`
converges newly created and later-added app roles to SELECT-only access on the
rollout row. Re-provisioning revokes activation writes and PUBLIC access; it
never enables consent. Do not precreate runtime roles merely to run migration.

`0495_consented_sandbox_recovery.sql` is additive and rolling, but does not enable
consent. Supply the runtime login list through
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (or `applicationDatabaseRoles`),
migrate and provision the normal application role. The owner-only
`opengeni_private.sandbox_recovery_rollout` singleton defaults to disabled;
runtime roles receive SELECT only. Database triggers reject new consent while
disabled, regardless of API/UI configuration. Additive DDL may briefly wait for
locks; rolling does not mean zero latency impact.

Before deliberate activation, the deployment owner must verify immutable
API/control/turn image digests, drain incompatible in-flight workers, and inspect
all templates that can recreate them, including scaled-to-zero deployments and
jobs. Record that verified release evidence when changing `consent_enabled` to
true as the migration owner. This is an operator procedure, not a public API or
an action performed by migration. Evidence text records attribution; it is not
binary attestation. Never inject `opengeni.filesystem_discontinuity_protocol_v1`
through role defaults, connection configuration or deployment settings.

Before the first accepted consent, application rollback remains compatible with
the additive schema. Afterwards, finalized consent receipts permanently require
the warning-aware worker protocol at attempt INSERT, including conflicting-insert
reattachment. Old workers fail closed only for affected sessions; repeated old
claims can still harm availability. Disabling new consent does not erase this
protection, invalidate exact receipt replay or interrupt accepted restoration.
Rollback after use is limited to warning-compatible builds. Session deletion
alone removes its warning receipt through the legitimate parent cascade.

This adds canonical-human consent for singleton managed-home Modal recovery only.
Consent itself never recovers shared groups, replays commands, resets to an empty
workspace or changes the cancellation/reaper protocol. System continuity after
definitive loss is separate (0526 and 0548 below). See [run lifecycle](run-lifecycle.md).

## Automatic checkpoint continuity (0526)

`0526_automatic_checkpoint_discontinuity.sql` is maintenance-only. Stop old
API/control/turn workers, migrate and provision roles, then start only the
matching binaries. A pre-0520 worker does not reconstruct a system-selected
filesystem warning. The replacement claim guard requires the worker's
transaction-local warning protocol v2 for sessions with an automatic receipt;
human-consented sessions still require v1. Never put either declaration in a
role default, pool configuration or deployment environment.

The worker may automatically select the registered CURRENT native Modal
checkpoint of a managed home when definitive provider loss made its archive
generation older than the workspace generation (shared groups since 0548).
Selection is a separate system-attributed durable receipt, not human consent or
proof of restore. The ordinary provider snapshot and artifact verification must
finish before the box is usable. Live writers in any group member still block.
Every affected agent attempt
reconstructs a deterministic warning after the static instruction prefix;
unknown command outcomes are never replayed. Operator metrics and alerts
record the fallback even when the next turn succeeds. A read-only, aggregate
`opengeni_private.sandbox_recovery_observations()` inventory reconstructs
the last 30 minutes of provider-loss and fallback decisions from a small
indexed private ledger, committed with their RLS-verified source audit events.
The ledger stores only event IDs and fixed kinds, not tenant or provider data;
normal role provisioning grants exact EXECUTE-only capabilities, not table reads.

## Lost sandbox group continuity (0548)

`0548_lost_sandbox_group_continuity.sql` is rolling. It only extends guards for a
new receipt kind and adds one fixed operator-ledger kind; rows and receipts that
older images write keep their exact 0526 behavior, and older images never create
the new receipt. Apply it before rolling API/control/turn images, then provision
roles as usual. During the overlap an older worker fails closed (SQLSTATE
`55000` at attempt claim, retried by the ordinary wake) only for a session that
holds an empty-workspace receipt, and older API/worker images keep refusing the
new lanes, so affected sessions stay blocked until the new images serve them.
Rollback of images after a fresh-workspace decision is limited to v3-warning
builds for those sessions; do not roll the migration back.

After definitive Modal loss (the reaper's missing-before-capture commit or an
exact warm-instance `NOT_FOUND`, never a failed replacement box) the worker
decides, for the complete quiescent sandbox group, either the latest verified
checkpoint (outcomes `selected` and `selected_shared`) or, when none can be
restored automatically, continuation on a new EMPTY workspace
(`fresh_workspace`). Both write one permanent warning receipt per group member;
the empty-workspace receipt requires warning protocol v3 at claim. The empty
workspace additionally waits until the lost box is past its hard provider
lifetime (its stamped deadline plus one hour, else loss plus 24 hours). Only a
definitive, non-retryable content-integrity failure abandons a checkpoint; a
missing archive object or unconfigured archive storage never does, so fix
storage and Retry. Other restore failures retry with backoff and then wait for
an operator. A complete archive is never
bypassed. The lost archive fields and checkpoint references stay on the lease
for review. Sessions stuck before this release qualify on their next turn or
Retry when their loss is provable from the row or its loss audit; a capture
that was in flight when the box vanished may publish only within one hour, and
decisions wait for that window. `OpenGeniModalFreshWorkspaceContinuity` warns
on each empty-workspace decision; see [run lifecycle](run-lifecycle.md) and the
Sandbox Health dashboard notes.

## Selective Knowledge source discovery (0469)

`0469_knowledge_source_discovery.sql` requires maintenance. Stop every API,
control-worker and turn-worker using this database. Supply every old/new runtime
login through `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (or
`applicationDatabaseRoles` for programmatic migration). Missing/invalid roles or
a live listed identity abort with SQLSTATE `55000`. Apply migrations and start
only the new source-purpose-aware binaries. Pre-0469 strict readers reject the
new `source.purpose` field; do not restart them after activation.

The migration changes discovery, not retained content. Typed historical chat and
agent-prepared file evidence disappears from default published search/listing;
explicit evidence reads, review, references, original files and revision history
remain available. No customer content is deleted or rewritten. Ordinary chat
attachments stop creating source entries automatically. See [Knowledge](knowledge.md).


## Unified Knowledge cutover (0461)

`0461_unified_knowledge.sql` is a maintenance migration. Stop every API,
control worker and turn worker that uses the target database, then supply every
runtime login through `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`. A live
listed login aborts activation. Back up the database and its retained object
storage before the cutover.

Run `bun run db:migrate` with the new binary's TypeScript migration runner;
running the SQL file directly is unsupported and fails. Its conversion callback
preserves legacy content and references, creates canonical Knowledge revisions,
imports pending review work and converts pending text-only Skill proposals into
valid folders. It freezes the retired Memory/learning writers and changes the
runtime role/posture contract. Run `bun run db:provision-roles`, then
`bun run db:assert-runtime-posture` before starting only the new API and workers.
Never restart a pre-0461 runtime after commit. Rollback requires restoring the
consistent pre-cutover backup with the matching old binary.

Source schedules keep their ids, cadence, selected source and connector version,
but receive an ordinary `agent_turn` revision. Unfinished native source occurrences
are closed with `knowledge_source_agent_cutover`; checkpoints and provider cursors
are retained for the next agent run. Historical native workflow inputs cannot
fetch provider content after activation. An owning human with current source and
connection authority is required. Legacy schedules without an active organization
member who can access the control workspace are preserved paused; that owner
must update and re-enable the source before it can run. Personal sources
additionally require private session availability. Source fetching now includes ordinary agent/model usage.

The new control worker registers the Knowledge indexing schedule. Search caches
are rebuildable; original files, canonical revisions, evidence and review
receipts are retained authorities. Old learning source exceptions remain
historical evidence: set future exceptions on the relevant chat or scheduled
task. Existing category opt-outs are preserved.
See [Knowledge](knowledge.md) for scope, review and compatibility behavior.

### Native instance resolver registration (0463)

`0463_host_mcp_resolver_registration.sql` adds organization-owned encrypted
resolver configuration and append-only, metadata-only operation receipts.
This is a maintenance-only runtime-role contract change: stop old API/control/
turn workers, supply every application database role, migrate, provision the
matching roles, and start only matching binaries. Do not restart pre-0463 code.
Configure `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` consistently across API/workers.
This is historical schema guidance. The current runtime has removed the resolver
registration API and callback execution; new integrations use ordinary native
OAuth connections. See [cutover notes](remote-mcp-credentials.md#native-instance-registration).

`0467_host_resolver_full_organization_keys.sql` is a rolling correction to the
existing write trigger: resolver administration uses the `workspace:admin`
permission issued by full organization API keys, not human `account:admin`.
This correction remains part of migration history; it does not restore resolver
administration in the current API.

### Host MCP, native-link and Connect authority migrations (0443–0456)

`0443_host_mcp_binding_registry.sql`, `0444_host_mcp_delegations.sql`, and
`0445_host_mcp_turn_authorities.sql` introduce the registry and direct-turn contract.
Migrations 0446–0448 extend it with exact causal continuation, immutable task
revision selections, and guarded child inheritance.
Migrations 0449–0452 add optional native consent, immutable linked-work provenance,
bounded consent identity previews and scheduled-origin checks. Migration 0453
allows separately owned native host bindings through organization membership;
it never transfers an external binding or changes existing resource owners.
Migration 0454 preserves immutable external Connect origin authority separately
from the effective owner. All setup mutations and callback receipts recheck that
origin as well as current request authority; changing API keys cannot bypass
revocation. Do not restart a pre-0454 Connect writer that omits this restriction.
Migration 0455 adds bounded, participant-only identity labels for link inventory;
it does not grant application roles direct access to external identity mappings.
Migration 0456 versions social connections on every update, including refresh and
disconnect. Reconnect commits must match the observed version and upstream account;
a concurrent change produces a conflict rather than overwriting another account.
Stop old API and worker database sessions and provide the complete runtime login
list through `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` before migration.
Provision the matching binary's application role afterward; do not restart an
older runtime against this schema. The new registry stores no credentials and
does not automatically opt existing host references or inline credentials into
durable renewal. A registered binding alone never authorizes execution: accepted
work must capture an explicitly selected delegation.
The delegation migration adds owner-scoped, immutable grant metadata and terminal
revocation. Verified native and external owners can issue/read/revoke metadata through the
API and SDK; direct human starts explicitly select grants for atomic
initial-turn capture. Worker runtime
validation requires an exact captured authority snapshot and denies missing records.
Existing inline credentials remain unchanged; durable renewal is still opt-in.
Migration 0445 adds direct-turn snapshot storage with a canonical insert guard
and SELECT/INSERT-only application privileges. Its binding/delegation foreign
keys prevent deleting referenced metadata while accepted work remains. Internal
capture is reached through verified direct-create admission, gated by the host
authority fleet switch. Follow-up send/steer captures selections atomically on
fresh turns. Scheduled selections are frozen per task revision and captured at
claim in all three existing execution modes. Causal resumptions copy only their
exact source; children inherit only selected, live `always` grants, never a
parent's session-bound grant. Scheduled descendants retain their scheduled origin
for live authorization. No worker needs the original host API key. Drain the
complete API/control-worker/turn-worker fleet for these maintenance migrations;
deploy matching code and provision runtime privileges before enabling host renewal.

Opengeni deployment work is organized around a repo-owned deployment contract, deterministic artifacts, and conformance checks. Repository CI validates deployment artifacts; it does not deploy maintainer-owned preview infrastructure from pull requests.

Managed deployments using organization recovery must first complete the
provider-neutral browser-slot rollout and then follow the migration,
fake-provider conformance, rollback, and unsupported-operation contract in
[`organization-recovery.md`](organization-recovery.md). Repository delivery does
not enable an external recovery notification provider or perform a production
mutation.

## Organization-scoped external workspace cutover

Migration `0437_organization_scoped_external_workspaces.sql` is maintenance-only.
The combined embedding cutover includes `0457_canonical_session_scope_subject.sql`:
drain every old API/control-worker/turn-worker database login, provide the complete
application-role list, and start only the matching release. Do not restart old
label-authority writers. The new canonical scope column is nullable for old
sessions; no user is inferred from unverified historical end-user labels.
Historical session-scoped Memory rows remain stored, but their old session
selector reads as `off`; new requests must use workspace/user/off and task notes
for task-local data. Do not backfill private rows into workspace Memory.
Stop every old API, control worker, and turn worker, and supply the exact runtime
database login list through `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`.
The migration checks those sessions before and after its workspace lock, replaces
the external identity index with organization/source/id uniqueness, and updates
the native membership conflict targets and personal-workspace conflict guard.
Existing workspace IDs and rows are preserved. After commit, do not restart an
old binary: its global `ON CONFLICT` target no longer matches the database.
Rollback requires a reviewed database restore or forward repair, not an old image.

Migration `0438_durable_connect_attempts.sql` adds actor-scoped setup state and
changes the exact FORCE-RLS/runtime table contract. Drain the same complete
API/worker role list, apply it, then run `db:provision-roles` for the matching
runtime role. Do not restart an older binary after this cutover. Attempt state
and operation receipts are distinct from provider credentials. Claims are not
reclaimed merely because the caller times out; an uncertain provider effect
requires reconciliation. Actor-local creation prunes at most 100 attempts older
than 30 days after expiry, including their setup idempotency receipts, but never
deletes the associated Connection.

Migration `0439_external_identity_provisioning.sql` requires the same maintenance
drain and matching role provisioning. Migrations
`0440_external_workspace_member_removal.sql` and
`0441_external_identity_membership_lifecycle.sql` are rolling extensions of the
existing lifecycle routines. The first adds live-key external-member removal;
the second adds explicit service attribution to immutable organization lifecycle
history and synchronizes external admission generations with member transitions.
Both refuse drift in the existing privileged function definitions. Neither
grants Personal/private access or changes retention/scheduling policy. Service
transitions require explicit `account:admin`, and reactivation does not restore
revoked memberships or durable grants. Include the nullable native actor and
separate service subject when projecting lifecycle audit records.

Migration `0442_external_owning_user_authority.sql` adds persisted external-owner
consistency checks to the existing self-membership and private-create routines.
It does not enable private sessions by itself: shared-workspace organization
settings still apply. Pair it with the API's dedicated external
owning-user proof; do not synthesize native-cookie flags or grant Personal
workspace membership to service keys. The matching runtime adds live external
authority checks before session-create, visibility-change, and fork commits.

The former remote host MCP credential adapter and its environment setting are
removed. Use native OAuth connections; see [cutover notes](remote-mcp-credentials.md).

## Workspace MCP OAuth

The public MCP authorization server is disabled by default. Enable it only in
managed or local product-access mode with
`OPENGENI_MCP_OAUTH_ENABLED=true` and an exact credential-free
`OPENGENI_PUBLIC_BASE_URL` origin. Non-local environments require HTTPS.
Generated runtime env and Helm artifacts carry the explicit enable switch and,
when set, `OPENGENI_API_TRUSTED_PROXY_HOPS`; enabling OAuth makes the public base
URL a required artifact input and rejects configured product-access profiles
before deployment.

The deployment then publishes authorization-server and protected-resource
metadata, public Dynamic Client Registration, and authorization-code/token
endpoints for the exact workspace MCP resources. Consent uses the existing
current-human browser session; no separate OAuth signing secret is required.
Access and refresh values are opaque, only their hashes are retained, and the
runtime accepts access tokens only on `/v1/workspaces/:workspaceId/mcp`,
`/mcp/docs`, or `/mcp/files`. Keep the public base URL stable across upgrades
because it is the issuer and part of every exact resource identifier. See
[`mcp-surfaces.md`](mcp-surfaces.md) for the client-facing contract.

The metadata and protocol endpoints live at the issuer origin root, outside
`/v1`: `/.well-known/oauth-authorization-server`,
`/.well-known/oauth-protected-resource/...`, `/oauth/register`,
`/oauth/authorize`, and `/oauth/token`. While the switch is on, the Helm chart
renders a dedicated `<release>-mcp-oauth` Ingress that routes exactly those
paths to the API for every ingress host that already routes to the API
(`ingress.mcpOAuthIngress`); repeat any edge-auth annotations of the primary
Ingress there. An edge outside this chart must route the same paths to the API.
If they reach the web application instead, discovery returns HTML and MCP
clients cannot sign in.

Auto-connect (Enterprise-Managed Authorization) needs nothing more in either
direction. Claude and identity providers redeem ID-JAGs at the same
`/oauth/token`, and the routes answer only while the switch is on with a
public base URL. Opengeni's own per-organization issuer, for auto-connect
organization connectors, is served under `/v1` and signs with a key encrypted
by the same stable `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` that protects other
connection material. Keep the public base URL stable: it is part of each organization's issuer URL that
outside apps trust. Migrations `1263`, `1264` and `1265` are rolling.

Dynamic client registration is durably limited to 20 registrations per source
and 600 registrations globally per ten-minute window. Registrations that are
never used expire after one day; successful client use extends retention
through the refresh-token lifetime plus one day. Bounded opportunistic cleanup
removes expired clients, consent requests, authorization codes, access tokens,
and refresh tokens without requiring a separate scheduler.

The source quota keys on the API request source address described in
[API request source and auth rate limits](#api-request-source-and-auth-rate-limits):
the transport peer by default, or the forwarded client when
`OPENGENI_API_TRUSTED_PROXY_HOPS` declares a trusted proxy chain.

Current-human HTTP/SDK calls classified for human approval use the ordinary API
database and require migration `0405_tool_gateway_approval_capabilities.sql`.
No additional secret or service is required. The API stores only a token hash,
binds each capability to the current human and exact call, expires it after five
minutes, and consumes it once. Issuance opportunistically removes bounded
expired/consumed rows. Existing database readiness therefore covers this path.
Site calls do not use this approval store: their active immutable version's
requested identities are intersected with the current viewer's live gateway and
revalidated by the API on every direct call. A saved Allow makes a connection
tool callable from a Site, even when its provider recommends Ask. A saved Ask
on a tool the provider allows keeps it listed and the call returns approval
required; a tool that is still Ask by default stays hidden from Sites.

Refresh-token rotation is family-fenced. Reuse of any known revoked generation
atomically revokes every descendant refresh and access token before returning
`invalid_grant`.

Gateway calls emit `opengeni_tool_gateway_operations_total` and
`opengeni_tool_gateway_operation_duration_seconds` with bounded adapter,
operation, source, and outcome labels. The same observer emits
`opengeni.tool_gateway.operation` spans and safe structured log attributes
(`surface`, `op`, `provider`, `outcome`, `durationMs`). It never emits workspace,
subject, tool-name, argument, result, credential, or approval-token values.

## Integration OAuth short state (0507)

Every integration sign-in (MCP, API-integration provider OAuth, Slack install,
personal GitHub, social and Fiken) sends providers a short signed reference as
`state` and keeps the full callback context encrypted in
`integration_oauth_pending_states` (rolling migration
`0507_integration_oauth_pending_states.sql`) for its 10-minute lifetime, so the
authorize URL stays short whatever the sign-in carries. The reference's kind
names its flow (`<flow>_oauth_reference`); MCP's is the `mcp_oauth_reference`
older releases already read. Callbacks still accept a full signed state, so
grants started before an upgrade finish normally.
The former `OPENGENI_INTEGRATIONS_OAUTH_SHORT_STATE_ENABLED` switch is retired:
the API ignores it, so remove it from deployment configuration.
An API older than migration 0507 cannot read a short reference;
when upgrading straight from one, a connect started on a new replica whose
callback lands on an old replica during the rollout fails and the user retries.
Likewise, an API from before the other flows sent references cannot read
theirs: during that rollout, a non-MCP sign-in started on a new replica whose
callback lands on an old replica returns with an invalid-state error once, and
the person starts it again.

## GitHub App on a self-hosted install

A self-hosted install can create its GitHub App from the app: with
`OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED=true` (the self-host profile sets
it), an organization owner or admin gets **Create app** in the repository
picker while no `OPENGENI_GITHUB_APP_ID` or private key is configured. It
uses GitHub's manifest flow and shows the settings to add, as in local mode.
See [GitHub on a self-hosted install](self-hosting.md#github-on-a-self-hosted-install).

## Slack app on a self-hosted install

Likewise, with `OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED=true` (the self-host
profile sets it) and none of `OPENGENI_SLACK_CLIENT_ID`,
`OPENGENI_SLACK_CLIENT_SECRET` or `OPENGENI_SLACK_SIGNING_SECRET` configured,
a workspace admin who also administers the organization gets **Create Slack
app** on the Slack page. It opens Slack's create-from-manifest page with this
deployment's manifest (`GET
/v1/workspaces/{workspaceId}/connections/slack-bot/app-setup`) and names the
settings still to set. See
[Slack on a self-hosted install](self-hosting.md#slack-on-a-self-hosted-install).

## Personal GitHub OAuth

Personal GitHub is disabled by default. Managed staging and production must use
different GitHub OAuth Apps and configure the exact API-origin callback
`/v1/integrations/github-personal/oauth/callback`. Local and self-hosted
operators create one OAuth App for their own installation; localhost HTTP is
accepted in local/test, while non-local environments require HTTPS. Keep device
flow disabled and store each client secret only in that environment's secret
manager. Runtime
artifacts pass through `OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED`,
`OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_ID`,
`OPENGENI_GITHUB_PERSONAL_OAUTH_CLIENT_SECRET`, and (when set)
`OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES` (default `repo workflow`; only `repo`
and `workflow` are allowed),
`OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED`, which offers "All my
repositories", and `OPENGENI_GITHUB_PERSONAL_PARTIAL_ACCESS_ENABLED`, which
lets a turn use Your GitHub when the person's access covers only some of the
chat's repositories. Turn on each of the last two only once every API and
worker runs a release that supports it;
enabling the feature also
requires integrations state signing and environment encryption. See
[`personal-github.md`](personal-github.md) for the authority and rollout
contract. Repository delivery does not create the external OAuth Apps or write
their secrets.

## Profiles

List supported profiles:

```bash
bun run deployment:profiles
```

Render a stack plan before creating anything. The plan lists resource classes,
platform dependencies managed by wrapper commands, external dependencies,
required secret keys, deploy commands, verification commands, and destroy
commands:

```bash
bun run deployment:stack -- --profile gcp-managed
bun run deployment:stack -- --profile aws-existing-services --json
```

After Terraform apply, generate private deployment artifacts from Terraform
outputs and the current shell environment. The generated Helm values file
contains non-secret provider wiring; `runtime.env` is intended for a private
Kubernetes Secret and must not be committed:

For the API, control worker, and turn worker, the chart loads the Helm ConfigMap
before the selected runtime Secret. If both sources define the same key, the
protected runtime value is authoritative. This permits reviewed runtime
provider/model rotations without weakening the application's configured-model
allow-list; keep the Secret and non-secret Helm defaults intentionally aligned
for the next ordinary deployment.

To run Claude on Amazon Bedrock with the pods' AWS identity (IRSA or EKS Pod
Identity on the chart's service account), see [Amazon Bedrock](./amazon-bedrock.md).

```bash
terraform -chdir=deploy/terraform/gcp output -json \
  > .agent/generated/gcp-managed/terraform-output.json

OPENGENI_ACCESS_KEY="$OPENGENI_ACCESS_KEY" \
OPENGENI_DATABASE_URL="$OPENGENI_DATABASE_URL" \
  bun run deployment:runtime-artifacts -- \
  --profile gcp-managed \
  --terraform-output .agent/generated/gcp-managed/terraform-output.json \
  --out-dir .agent/generated/gcp-managed

kubectl -n opengeni create secret generic opengeni-runtime \
  --from-env-file=.agent/generated/gcp-managed/runtime.env \
  --dry-run=client -o yaml | kubectl apply -f -
```

### Single-machine Kubernetes

For a new server people sign in to over https, layer `values.self-host.yaml`
on this profile as in the [self-hosting guide](self-hosting.md): the chart
then creates the Secrets itself (`generatedSecrets`), serves everything at
`publicUrl` through the Ingress, and installs in one step without a checkout
or Bun. It is for new installs only: it switches sign-in to email and password
accounts (`OPENGENI_PRODUCT_ACCESS_MODE=managed`), so don't layer it on an
existing install that uses local access. The steps below remain for
private-network installs.

`deploy/helm/opengeni/values.single-node.example.yaml` is the supported
persistent, non-HA profile for running the complete control plane on one
machine. Kubernetes is used only as the process, restart, volume, and upgrade
supervisor. It is not an autoscaling or failover layer in this profile.

The profile renders one API, web, control worker, turn worker, relay, Postgres,
Temporal, NATS, and Garage process. It disables HPAs, disruption budgets, and
topology spreading. Container resource requests and limits are omitted, so a
busy role may use otherwise-idle CPU and memory on the machine.

Site SQL, live hints and app server code need the optional app runtime
(`appRuntime.enabled`, off by default): two small workerd pods and a volume,
about 50 MiB of memory at idle. See
[self-hosted-app-runtime.md](self-hosted-app-runtime.md) for enabling it, its
isolation model and sizing.

The profile lets OpenAI-compatible model endpoints use `http` and private,
LAN and localhost addresses (`OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`),
and sends a `localhost` model URL that nothing in the pod answers to the
node (`OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` from `status.hostIP`), so a
model server on the machine works with `http://localhost:<port>/v1`. Anyone
who can add a model connection can then reach private addresses, including
in-cluster services, from the API and workers; set the setting to `"false"`
where you don't trust them.

The single-node profile creates four non-preempting Pod priority tiers. Under
kubelet-managed node pressure, presentation (web and relay) is evicted before
turn execution, then live control (API, control worker, and NATS), while
durable services and the migration gate are retained longest. Priority is not a
CPU or memory partition, and it cannot order a kernel OOM that happens before
kubelet reacts. Configure a node-wide `memory.available` eviction threshold
with enough measured OS/Kubernetes headroom, and include every disk/inode
threshold when overriding `eviction-hard`; Kubernetes otherwise zeroes omitted
defaults. This preserves elastic sharing while giving the kubelet room to
enforce the intended order.

The API's single-node readiness probe uses `/traffic-readyz`, which checks only
Postgres. If NATS or Temporal restarts, Kubernetes keeps routing safe
database-backed reads while commands that need the unavailable dependency fail
explicitly and recover after reconnect. `/readyz` remains the complete
Postgres/NATS/Temporal dependency report, so the outage is still visible to
operators. Losing Postgres fails both readiness paths.

Both paths read Postgres on the API's own readiness connection, never on the
runtime pool that serves requests, and keep a passing model-catalog check for
a minute. A burst of slow requests that holds every runtime connection (a
GitHub webhook burst did this on every replica at once) therefore leaves the
replicas in the load balancer while Postgres answers. Watch the API pool for that
saturation instead: `opengeni_database_pool_transaction_admission_seconds{pool="api"}`
is how long an API transaction waited for a runtime connection, and
`opengeni_database_pool_transactions_waiting{pool="api"}` is how many are
waiting now. `/metrics` never waits for that pool, so both stay readable.

A readiness connection can also stop answering without closing, when a firewall
drops its flow or a proxy freezes. The API and the workers replace it: the
probe that times out fails, and the next one checks Postgres on a new
connection. The first replacement is immediate. Later ones are at least 30
seconds apart, doubling to 5 minutes until the stuck check passes, so a slow
Postgres is not given ever more connections and queries. A pod has one
readiness connection, and for a few seconds around a replacement up to three
(the old one, its cancel request and the new one).

The API's runtime connections may have died the same way. After a replacement
an API pod is therefore ready again only once its runtime pool has started a
transaction or answered `select 1`, or once the replaced connection answers
after all. Until then a probe may ask it again after 8 seconds, then after twice
as long each time; after one answer it asks nothing more. The pod keeps the
replaced connection until then, so it can have up to four. A pod whose runtime
pool is full and entirely silent stays out of the load balancer, unless the
replaced readiness connection ends first, and needs a restart if it stays
silent: liveness doesn't check Postgres, so nothing restarts it.

One answer is enough, so a pod comes back if some runtime connections still work
or the pool has room to open a new one. Requests that reach a silent connection
hang. If the working connections can't carry the load, requests queue while the
pod stays ready: `opengeni_database_pool_transactions_waiting{pool="api"}`
keeps climbing. Restart a pod that stays ready like that.
[Counting queries that get no answer](#counting-queries-that-get-no-answer)
shows whether connections died or queries are only slow.

After the machine reboots, every service starts at once, and the API and
workers listen only once Postgres, NATS and Temporal answer. The chart gives
them startup probes (up to 5 minutes, every profile) so liveness doesn't
restart them with growing back-off while they wait, and the chart's Temporal
waits for Postgres with a short connect timeout: right after boot the Postgres
Service may not be routed yet, and Temporal's own single check could hang for
about 2 minutes. In our k3s test this brought the core services back about
80 seconds after boot instead of about 4 minutes.

The one turn worker uses Temporal's resource-based slot tuner. It admits more
agent turns while whole-machine CPU stays below 80% and memory stays below 75%,
up to 256 active turns; excess work remains durable in Temporal. This is a
safety ceiling, not a reservation or a promise that 256 heavy turns fit. The
ordinary chart default remains a fixed 16 turns per worker so multi-worker
deployments can scale replicas predictably. Fixed/HPA turn workers use a custom
Temporal slot supplier that reserves 100 MiB for the complete physical
`runAgentTurn` promise lifetime, retains 512 MiB for runtime/native/GC headroom,
and refuses another poll when either the startup-baseline or current-cgroup
projection would exceed the pod memory limit. Logical settlement, drain, or a
quiescence recovery receipt never releases that permit early; Temporal releases
it only after the physical activity promise ends. Resource-based turn workers
also sample the most pressured finite process cgroup or ancestor every five
seconds after admission, falling back to whole-host `MemAvailable` only when no
finite cgroup exists. Process RSS pressure first receives a bounded asynchronous
GC opportunity. If the authoritative scope remains at or above the distinct 90%
emergency threshold for 30 seconds, it
requests the ordinary graceful worker drain: the worker stops polling, lets
in-flight turns finish naturally for its shutdown grace, and checkpoints the
rest for recovery on replacement capacity. Override the
emergency threshold, cadence, and sustained window with
`OPENGENI_TURN_WORKER_EMERGENCY_MEMORY_USAGE`,
`OPENGENI_TURN_WORKER_MEMORY_GUARD_INTERVAL_MS` and
`OPENGENI_TURN_WORKER_MEMORY_GUARD_SUSTAIN_MS`; do not replace this protection
with a turn-duration limit or a blind hard kill. Managed profiles may combine a
hard per-process maximum with resource-based admission and HPA.

A draining turn worker (rollout, scale-down, eviction or the memory guard)
stops polling at once, lets in-flight turns finish naturally for
`OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS` (default 90000), then cancels the rest
with the recoverable `WORKER_SHUTDOWN` checkpoint; the Temporal SDK force-stops
at `OPENGENI_TURN_WORKER_SHUTDOWN_FORCE_MS` (default 105000) and the process
exits at most 10 seconds later. Keep that exit inside the pod's termination
grace. The Helm chart renders both from `worker.turns.shutdown` (derived from
`worker.turns.terminationGracePeriodSeconds`, default 120, when unset); see
[worker autoscaling](worker-autoscaling.md#deletion-and-shutdown-limitations).

The ordinary dependency services remain private `ClusterIP` services. Five
one-port NodePort services are the complete private-edge surface:

| NodePort | Destination    | Purpose                                      |
| --- | --- | --- |
| `30080`  | web            | browser application                          |
| `30081`  | API            | API, SSE, enrollment, and agent distribution |
| `30222`  | NATS websocket | enrolled-machine command/event transport     |
| `30443`  | relay          | live terminal/desktop byte streams           |
| `30900`  | Garage S3 API  | signed browser file transfer only            |

The NATS client/monitor ports and Garage RPC/admin/web ports are not exposed. On K3s,
bind NodePorts to loopback with
`--kube-proxy-arg=nodeport-addresses=127.0.0.0/8`, then publish only the five
loopback listeners through a private edge such as Tailscale Serve. Route `/` to
web and route `/v1`, `/healthz`, `/readyz`, `/traffic-readyz`,
`/install.sh`, `/install.ps1`, `/uninstall.sh`,
`/opengeni-agent-minisign.pub`, `/agent`, and `/desktop` to the API. Give the NATS
websocket, relay, and Garage S3 API their own private TLS ports. Set
`selfhosted.natsUrl`, `selfhosted.relayUrl`, and `garage.publicEndpoint` to those
private URLs. Also set `OPENGENI_PUBLIC_BASE_URL` to the browser/API origin. The
API uses it when serving the installer, so an enrolled machine downloads the
agent version baked into this deployment and connects back to that same external
HTTPS origin rather than falling back to either public default.

HTTPS/WSS is the supported private-edge posture. The web bootstrap retains a
cryptographically random UUID compatibility path so a private HTTP origin can
render the core workspace UI and useful diagnostics instead of crashing, but
that fallback does not make HTTP feature-complete: browsers still withhold APIs
used by uploads, voice, clipboard, and encrypted browser-side artifact
operations. Treat HTTPS as required for every non-loopback browser address;
localhost and loopback development URLs remain subject to the browser's secure
context rules. On an insecure self-hosted origin, the stock console keeps a
persistent warning visible, and picker, drag-and-drop, and pasted-image
attachments all fail before any upload request with the typed SDK code
`secure_context_required` plus HTTPS setup guidance on the attachment card.
Opengeni deliberately does not provide a hashing fallback that would make only
uploads appear healthy while the rest of the secure-browser feature contract
remains broken.

For a tailnet-only deployment, `OPENGENI_AUTH_REQUIRED=false` and
`OPENGENI_PRODUCT_ACCESS_MODE=local` mean there is no shared deployment access
key; tailnet membership is the outer access boundary. Internal database, NATS,
enrollment-signing, relay-token, object-storage, and model-provider credentials
remain required because services must still authenticate to each other. They
are not an additional user-facing gateway.

Create the four Secrets before installation:

- `opengeni-postgres`: the Postgres owner `POSTGRES_PASSWORD`;
- `opengeni-garage`: `GARAGE_ACCESS_KEY_ID`, `GARAGE_SECRET_ACCESS_KEY`,
  `GARAGE_RPC_SECRET`, and the `garage.toml` file (the image has no shell);
- `opengeni-runtime`: the restricted `opengeni_app`
  `OPENGENI_DATABASE_URL`, the environments encryption key, object-storage
  credentials, and Connected Machine signing/NATS/relay secrets;
- `opengeni-migrations`: the owner
  `OPENGENI_MIGRATIONS_DATABASE_URL`,
  `OPENGENI_APP_DATABASE_USER=opengeni_app`, and
  `OPENGENI_APP_DATABASE_PASSWORD`.

Generate the matched database and NATS credentials locally. The command creates
a new mode-`0700` directory of mode-`0600` files (the env files, `garage.toml`,
and a `kustomization.yaml` that turns them into the four Secrets), refuses to
overwrite an existing directory, and prints no secret values:

```bash
bun run deployment:single-node-secrets -- \
  --out-dir .agent/generated/single-node/secrets

kubectl create namespace opengeni --dry-run=client -o yaml | kubectl apply -f -

kubectl -n opengeni apply -k .agent/generated/single-node/secrets
```

`apply -k` needs kubectl 1.21 or later. For a directory generated before the
kustomization existed, add it without regenerating (which would rotate the
database passwords):
`bun run deployment:single-node-secrets -- --out-dir <dir> --kustomization-only`.

This bootstrap does not require a model-provider API key. An organization owner or
admin can connect a ChatGPT/Codex subscription once from Organization settings →
Models and choose which workspaces use it (all by default, or only some), after the
application starts. If the deployment instead uses API-billed models, add the
selected provider's credential to `opengeni-runtime` separately. Keep the
generated directory as a private recovery artifact or move the values into a
secret manager; never commit it. The generated environments encryption key must
remain stable across upgrades because it protects persisted subscription and
workspace credentials.

`OPENGENI_SUPERGROK_SUBSCRIPTION_ENABLED=true` additionally exposes the
SuperGrok/xAI connected-subscription rail. Workspace scope is the default shared
connection path; private user scope requires the exact managed-browser human.
Organization owners and admins can also share subscriptions with their shared
and Personal workspaces. The same stable environments encryption key protects its OAuth material. See
[`supergrok-subscription.md`](supergrok-subscription.md).
`OPENGENI_SUPERGROK_RESPONSE_STREAM_IDLE_TIMEOUT_MS` optionally overrides the
five-minute maximum silence between complete, valid SSE response events; it is
not a total model-call or agent-run deadline.

Bootstrap a new machine in two phases. First install only the persistent
dependencies and wait until they are healthy:

```bash
helm upgrade --install opengeni deploy/helm/opengeni \
  --namespace opengeni --create-namespace \
  --values deploy/helm/opengeni/values.single-node.example.yaml \
  --set api.enabled=false \
  --set worker.enabled=false \
  --set web.enabled=false \
  --set relay.enabled=false \
  --set migrations.enabled=false \
  --wait --timeout 10m
```

Then enable the application. Because this is an upgrade, the pre-upgrade
database Job can reach the already-running Postgres. It applies forward
migrations, converges the restricted runtime role, and proves a connection
through that role before Helm replaces application pods:

```bash
helm upgrade opengeni deploy/helm/opengeni \
  --namespace opengeni \
  --values deploy/helm/opengeni/values.single-node.example.yaml \
  --wait --timeout 15m
```

Every later `helm upgrade` must pass the profile file again, before your own
values, or use `--reuse-values`. The chart's in-cluster Postgres, Temporal,
NATS and Garage are off by default and the profile turns them on, so an upgrade
without it would delete them. The chart refuses such an upgrade: it looks up
the release's running dependencies and fails the render with the workloads it
would delete. To remove one on purpose, for example after moving to managed
PostgreSQL, set `upgradeGuard.allowRemoval` (for example
`--set upgradeGuard.allowRemoval='{postgres}'`). Their PersistentVolumeClaims
are kept either way. Offline renders (`helm template`, Argo CD) can't look up
and skip the check, so keep the profile in the Application's value files. See
the [chart's upgrade guard](../deploy/helm/opengeni/README.md#upgrade-guard).

Local access (`OPENGENI_PRODUCT_ACCESS_MODE=local`, the chart default) has one
built-in person, who can start Only me chats in the Local workspace like a
signed-in person on a managed install. Agents and delegated tokens cannot.

Generated Kubernetes deployment plans default to one rolling `helm upgrade
--install`. When the Helm release does not yet exist they first install a
revision without the application, so in-cluster Postgres/Temporal/NATS/object
storage exist and the next revision's pre-upgrade Job migrates before API and
worker pods start; later releases skip it, so it never causes an outage. Database migrations are forward-only: after a migration succeeds, stay on the
new image and schema and fix forward.

Failure behavior is intentionally uneven:

- web and relay hold no durable product state; losing them removes the browser
  UI or live terminal/desktop streams;
- a turn worker can restart while queued work remains in Temporal/Postgres;
- NATS stores no authoritative history, but losing it disconnects enrolled
  machines and pauses their command path as well as live fanout;
- Garage owns uploaded file bytes;
- Temporal owns durable orchestration state;
- Postgres owns the durable product record and database migration ledger.

This profile promises restart and persistence on one machine, not service
continuity while that machine is down.

### Small cluster profile

For a small cluster with more than one node, or with managed Postgres,
Temporal, NATS, and object storage, pass
`deploy/helm/opengeni/values.small.yaml` first, before your own values, which
override it. It keeps the chart's services and limits but runs one replica of
each Opengeni process with right-sized requests (about 0.5 CPU and 1.75 GiB in
total for those processes, against 3.2 CPU and 7.5 GiB for the highly
available defaults; Postgres, Temporal, NATS and object storage are extra).
Pods are scheduled by those requests, so a pod can burst to its limit only
when the node has spare capacity, and above its request it is among the first
evicted under memory pressure. The defaults remain the recommendation for
production clusters.

### Postgres orchestrator (without Temporal)

Opengeni can coordinate sessions, turns, background jobs and user schedules
in PostgreSQL instead of Temporal ([design](postgres-orchestrator.md)).
Temporal remains the default everywhere; nothing changes until you set:

| Setting | Helm value | Values | Default |
| --- | --- | --- | --- |
| `OPENGENI_ORCHESTRATOR` | `orchestrator.backend` | `temporal`, `postgres` | `temporal` |
| `OPENGENI_ORCHESTRATOR_DRAIN` | `orchestrator.drain` | `auto`, `true`, `false` | `auto` |
| `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` | (environment) | 15000–600000 | 60000 |
| `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` | (environment) | 1–10000 | 512 |
| `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` | (environment) | 1–100 | 10 |
| `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` | (environment) | 1–100 | 3 |

With the defaults, the only new work a worker or API process does is one
statement at startup and every 30 s that checks the one-row
`orchestrator_cutover_marker` table and the per-workspace list
`orchestrator_workspace_engines`; while both are empty everything runs
as before, except that a background workflow start (a session title, a
recording, a video) whose Temporal request hangs fails after 30 s and is
retried by its caller. It also records the process in `orchestrator_processes`
(one row per process, updated every 30 s, removed on shutdown). If the marker appears (another process ran the Postgres
engine on this database), the process starts the Postgres engine in place to
fence and drain it: its session engine, and on workers its job lanes and the
user schedule tick. A workspace on the list starts the same engine for that
workspace only, and it stops again once the list is empty
([per-workspace selection](postgres-orchestrator.md#31-per-workspace-selection)).
A failed start is retried every 30 s, and each failure is logged with its cause.
`OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` is how long a turn on the Postgres
engine may go without a lease renewal (every 10 s) before it is declared lost
and recovered. `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` caps the session loops
one control worker runs at once; a loop whose turn is running gives its slot
back, so it does not cap running turns. When
`opengeni_orchestrator_due_sessions` or `opengeni_orchestrator_oldest_due_seconds`
stays high, add control workers or raise the cap.
`OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` and `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX`
size the engine's own connection pool in a control and a turn worker (opened
on demand, on top of the shared pool); each connection counts against
`max_connections`. An API running the Postgres
engine logs an error while sessions wait and no control worker runs it
(`opengeni_orchestrator_coordinator_seen_seconds`).

`OPENGENI_ORCHESTRATOR` chooses the engine for new work. Work that is already
running stays with the engine that owns it, and `OPENGENI_ORCHESTRATOR_DRAIN`
decides whether a process also runs the other engine to finish it. With `auto`,
the Postgres engine drains Temporal while `OPENGENI_TEMPORAL_HOST` is set, and
the Temporal engine drains Postgres once Postgres has been used on that
database. Use `true` or `false` only to override that. The chart writes the two
settings into the shared ConfigMap only when they differ from the defaults, so
default releases render exactly as before; every role and the hook Jobs read
them from there.

#### Postgres-only install

A new install needs no Temporal at all: chats, background jobs, user scheduled
tasks and the internal maintenance cadences all run on PostgreSQL after the
normal migrations, with no extra grant or manual step.

- Single machine: add
  `deploy/helm/opengeni/values.postgres-orchestrator.single-node.example.yaml`
  after `values.single-node.example.yaml`. The release has no Temporal
  Deployment, Service, ServiceMonitor or schema setup, and no
  `OPENGENI_TEMPORAL_*` setting.
- Cluster: add
  `deploy/helm/opengeni/values.postgres-orchestrator.multi-node.example.yaml`
  after your managed or existing-services profile, and leave
  `OPENGENI_TEMPORAL_HOST` and `OPENGENI_TEMPORAL_API_KEY` out of the runtime
  Secret. Skip the official Temporal chart.
- Terraform (Azure, AWS, GCP): set `orchestrator = { backend = "postgres" }`
  and `temporal = { mode = "none" }`. `helm_set_values` then carries
  `orchestrator.backend=postgres` and no Temporal settings.
- Stack plans and runtime artifacts: run `bun run deployment:stack`,
  `deployment:preflight` and `deployment:runtime-artifacts` with
  `OPENGENI_ORCHESTRATOR=postgres`. The plan then has no Temporal platform
  release, Temporal checks or Temporal runtime settings, and its Helm commands
  add the matching Postgres-only values file. Runtime artifacts follow the
  orchestrator chosen in Terraform unless the environment overrides it. While
  Temporal still drains (`OPENGENI_ORCHESTRATOR_DRAIN=true`, or
  `OPENGENI_TEMPORAL_HOST` set, including Terraform's `temporal_host`), the
  plan keeps Temporal; for the chart's embedded Temporal, which has no host
  setting of its own, use `OPENGENI_ORCHESTRATOR_DRAIN=true` during the
  cutover.
- Local: set `OPENGENI_ORCHESTRATOR=postgres` in `.env`
  ([local development](local-development.md#without-temporal)).

Turn-worker autoscaling is unchanged: the backlog metric keeps its names and
labels (`temporal_namespace` and `task_queue` keep the built-in values) and is
counted in PostgreSQL, so the HPA, the queue-demand rules and dashboards keep
working. Liveness and readiness probes do not depend on Temporal when no
Temporal host is configured. With the Postgres engine running, `/readyz`
reports it as `orchestrator` (its database clock and job queue) and has a
`temporal` entry only when the process uses Temporal; a Postgres-only process
has none. Without the Postgres engine the output is unchanged.

A Temporal host set by mistake (or an unreachable Temporal during the drain)
makes every process wait for Temporal at startup, retrying
`OPENGENI_STARTUP_DEPENDENCY_RETRY_ATTEMPTS` times (logged as the
`Postgres orchestrator` startup dependency) and then exiting with
`Cannot reach Temporal at …: the Temporal drain … needs it`. Remove
`OPENGENI_TEMPORAL_HOST` (an empty value counts as unset) and leave drain at
`auto` once the drain check is 0. `OPENGENI_ORCHESTRATOR_DRAIN=true` with
`OPENGENI_ORCHESTRATOR=postgres` and no `OPENGENI_TEMPORAL_HOST` is refused at
startup (`OPENGENI_ORCHESTRATOR_DRAIN=true needs OPENGENI_TEMPORAL_HOST`)
instead of draining the built-in loopback address.

#### Scheduled tasks on the Postgres orchestrator

Control workers fire due schedules from
`scheduled_task_orchestration_claims` (migration 2015), a table that holds
only ids, the owning engine and the next fire time; the task itself is read
inside its workspace when it fires. No new `SECURITY DEFINER` routine is
involved, so the previous release's readiness check and role provisioning
accept the schema during a rolling upgrade or a rollback. A schedule fires on
exactly one engine: each task records its owner, and a fire is started with
the same id Temporal Schedules use, so a boundary fire is never doubled.

#### Moving an existing release off Temporal

Each session, schedule and job records which engine owns it, so the switch is
gradual and reversible:

1. Deploy a release that contains the Postgres engine with the defaults
   unchanged. Its migrations create the orchestrator tables; nothing else
   changes.
2. Drain phase: set `orchestrator.drain=true` (`OPENGENI_ORCHESTRATOR_DRAIN=true`)
   and keep `orchestrator.backend=temporal`. Every process now also runs the
   Postgres engine and fences Temporal session runs, while Temporal still takes
   all new work. Let the rollout finish so that no process of the previous
   release runs. Do not skip this phase: processes of the previous release do
   not fence, and during step 3 they could keep a session's Temporal loop
   running next to its Postgres loop. A Postgres-primary control process logs
   a warning at startup when this phase never ran on a database that shows
   Temporal history (`OPENGENI_TEMPORAL_HOST` set, or a session or schedule
   recorded as Temporal's); on a new Postgres-only install it logs at info
   that there is nothing to drain.
3. Set `orchestrator.backend=postgres` (`OPENGENI_ORCHESTRATOR=postgres`) and
   keep the Temporal connection: `temporal.enabled`, `OPENGENI_TEMPORAL_HOST`
   and the queue-name settings stay as they are, and drain stays `true` (or
   `auto` with the host set). New work starts on Postgres. Every process keeps
   running the Temporal engine for the work Temporal still owns: idle sessions
   move over as their Temporal loops close, and schedules are handed over one
   at a time (the API's handover sweep runs every 30 seconds). The sweep finds
   the schedules Temporal still owns from Temporal's own schedule list, so keep
   Temporal reachable until step 4 passes; without Temporal, a task still on it
   moves only when it is next saved. Control workers delete the two internal
   Temporal Schedules (file-upload reaper, session storage maintenance) and run
   them on PostgreSQL.
4. Wait until Temporal owns nothing. Control workers emit the drain check every
   30 s while they run both engines; all of these must read 0:
   - `opengeni_orchestrator_temporal_owned_sessions` for every `state`
     (`running`, `start_owed`, `handover_pending`);
   - `opengeni_orchestrator_temporal_owned_work` for every `kind`
     (`schedules`: `scheduled-task-*` Temporal Schedules;
     `schedule_rows`: scheduled tasks recorded as Temporal-owned or with a
     handover in progress; `workflows`: running Temporal workflows of any
     type, which covers scheduled runs and background jobs);
   - live Temporal turn attempts and the SQL below, run as the migration
     owner (row level security hides rows from other roles):

   ```sql
   SELECT
     (SELECT count(*) FROM session_turn_attempts
      WHERE state IN ('claimed', 'running')
        AND temporal_workflow_run_id NOT LIKE 'pg:%') AS temporal_turns,
     (SELECT count(*) FROM scheduled_tasks t
        LEFT JOIN scheduled_task_orchestration o ON o.task_id = t.id
      WHERE t.deleted_at IS NULL AND t.schedule->>'type' <> 'manual'
        AND coalesce(o.backend, 'temporal') = 'temporal') AS temporal_schedules,
     (SELECT count(*) FROM scheduled_task_orchestration
      WHERE handover IS NOT NULL) AS schedule_handovers,
     (SELECT count(*) FROM orchestrator_sessions
      WHERE backend = 'temporal' AND handover_requested_at IS NOT NULL)
       AS session_handovers;
   ```

   `temporal workflow count --query 'ExecutionStatus="Running"'` and
   `temporal schedule list` (no `scheduled-task-*` schedules) give the same
   answer from Temporal's side. Sessions without an open Temporal loop need no
   move: rows still marked `temporal` in `orchestrator_sessions`, and sessions
   with no row, are taken over by the Postgres engine on their next message.
   While Temporal is configured, processes keep running both engines even if
   it is unreachable (nothing Temporal owns is taken over); only once the host
   is removed does a wake take a Temporal-owned session over.
5. Remove Temporal only after step 4 reads 0: drop `OPENGENI_TEMPORAL_HOST` (with drain `auto` the
   processes stop connecting), then remove the Temporal server. For the
   chart's embedded Temporal, apply the Postgres-only values file with
   `--set upgradeGuard.allowRemoval={temporal}`; the upgrade guard otherwise
   refuses to delete it. For the official chart, uninstall `opengeni-temporal`;
   with Terraform, set `temporal = { mode = "none" }`. Keep a backup of the
   `temporal` and `temporal_visibility` databases until you no longer need to
   roll back.

Rollback: set `orchestrator.backend=temporal` again, with Temporal reachable
(reinstall it first if it was removed). New work returns to Temporal, and the
durable cutover marker keeps the Postgres engine draining what it owns. Leave
drain at `auto` (or `true`) until Postgres owns nothing; `false` would strand
that work, so a worker with `false` logs an error and fails readiness while
Postgres still owns sessions, unprocessed turns, schedules or unfinished jobs
(it does not exit). A reinstalled Temporal starts empty: the control workers
recreate the internal Schedules and the handover recreates each user
schedule, so restoring the `temporal` databases is not needed.

Postgres owns nothing once every kind of
`opengeni_orchestrator_postgres_owned_work` reads 0 (`sessions`,
`dispatches`, `schedules`, `jobs`; emitted every 30 s by control workers that
run the Postgres engine). The same check as SQL, in the data schema (the
jobs schema is `opengeni_jobs` for `public`, otherwise `<schema>_jobs`):

```sql
SELECT
  (SELECT count(*) FROM orchestrator_sessions
   WHERE backend = 'postgres' AND (lease_owner IS NOT NULL OR next_wake_at IS NOT NULL)) AS sessions,
  (SELECT count(*) FROM orchestrator_turn_dispatches
   WHERE outcome_processed_at IS NULL) AS dispatches,
  (SELECT count(*) FROM scheduled_task_orchestration_claims
   WHERE backend = 'postgres' OR handover_pending) AS schedules,
  (SELECT count(*) FROM opengeni_jobs.job
   WHERE state IN ('created', 'retry', 'active')) AS jobs;
```

Rolling the image back below the release that added the Postgres engine
(after step 3) needs that first: a release before it runs nothing Postgres
owns. Set `orchestrator.backend=temporal` with drain `auto`, wait until the
check above reads 0, then roll the image back. That older release's
`db:provision-roles` revokes the runtime role's grants on the seven tables it
does not know (`orchestrator_sessions`, `orchestrator_turn_dispatches`,
`orchestrator_cutover_marker`, `scheduled_task_orchestration`,
`scheduled_task_orchestration_claims`, `orchestrator_workspace_engines`,
`orchestrator_processes`). When you roll forward again, this release's pods
report 503 on readiness until this release's `db:provision-roles` runs,
which grants them again; run it with the migrations as usual. Until then
every process warns every 30 s that it cannot read the process registry and
the workspace list.

#### Postgres sizing and autovacuum

The orchestrator adds lease renewals, wake counters, turn-dispatch rows and job
queues to the application database, which replaces Temporal's own `temporal`
and `temporal_visibility` databases. Measured on PostgreSQL 17 (dev VM, 500
active sessions with turns of 0.5–4 s, three processes each running a control
and a turn worker, steady state):

| Item | Measured |
| --- | --- |
| Orchestrator work per turn | About 17 statements, 6.4 KB of WAL and 175 shared blocks per turn, including the message's signal and the NOTIFY hint statements; no `Lock:object` waits (hints are sent after commit). The application's own turn statements (events, messages) come on top. |
| Database connections per process, `OPENGENI_ORCHESTRATOR=postgres` | API 3, control worker 10, turn worker 5 established after startup, including the one LISTEN connection each process with the Postgres engine holds and the API's readiness connection (open from its first readiness probe); one more per API process where the GitHub App's webhooks reach event sources (its webhook processor). Pools open lazily up to their maxima (API `OPENGENI_API_DATABASE_POOL_MAX`, default 32; workers `OPENGENI_WORKER_DATABASE_POOL_MAX`, default 10), so size for the maxima plus one LISTEN connection per worker and API process, one readiness connection and up to 5 GitHub webhook connections per API process, and the Postgres engine's own pool of at most 10 per control worker and 3 per turn worker. |
| Database connections per process, default (Temporal) mode | API 4, control worker 10, turn worker 4 (with the Postgres drain engine started by the marker: API 4, control 7, turn 5), counting the API's readiness connection; one more per API process where the GitHub App's webhooks reach event sources. |
| Parked and idle sessions | Cost nothing: no lease, no renewal and no read until their timer is due or a signal arrives. |
| Autovacuum | Default settings kept up at 500 active sessions: `orchestrator_sessions` was vacuumed about every 2 minutes and each `orchestrator_turn_dispatches` vacuum touched about 1.3% of its pages. No per-table overrides are needed at that scale. |
| `max_connections` | Sum of the pool maxima and LISTEN connections of all API and worker pods, plus migrations and operators. The chart's Postgres keeps the image default (100) unless you set `postgres.parameters.max_connections`; the Postgres-only single-node example suggests 200 in a comment. |

Set server parameters through `postgres.parameters` for the chart's Postgres
or your provider's server parameters for managed Postgres.

#### Parallel upgrades

Only one upgrade of a database runs at a time. A second one prints
`[migrate] Waiting for another upgrade of this database to finish.` and starts
when the first ends. After 30 minutes it fails without changing anything, and
the migration Job's retries try again. A wait does not block the running
application.

Helm usually times out before that. The Job keeps waiting and may still upgrade
the database later, even after `--atomic` has rolled the release back. Check
`kubectl logs job/<release>-migrate` (`job/<release>-opengeni-migrate` when the
release name does not contain `opengeni`), or run `helm upgrade` again to
replace the Job.

An upgrade from a release without this message can still deadlock while it waits
behind a newer one, and one of the two fails with `deadlock detected` (40P01).
When upgrading an existing database that is usually the older release's job; on
a fresh install it is usually the newer one. Run the failed one again: it
continues where it stopped and rebuilds an index left invalid.

`db:provision-roles` takes the same lock, because two overlapping permission
changes can fail with `tuple concurrently updated`. It waits the same way and
prints `[provision-roles] Waiting for another upgrade of this database to
finish.` Releases without this message do not take the lock. If an upgrade or
role provisioning fails while one of them provisions roles, run the failed one
again.

On a database that a newer release has upgraded, `db:provision-roles` changes no
permission. The database is newer when `schema_migrations` lists a migration
this release doesn't know. The command first checks that this release's roles
can work with the permissions in place, then sets logins and passwords, and logs
that existing permissions were kept. If the check fails, it stops before
changing any role, password or permission, and says why:

- **This release needs different permissions**, for example for a login role that
  is new to this database, or because an older release's job added some. Run the
  newest release's upgrade job with the same role settings, then retry. If the
  same permissions are still reported, this release can't run on the database.
- **An object this release needs is gone or has changed.** This release can't
  run on the database, and no upgrade job can help. Deploy the newest release.
  The check covers what this release's startup check covers, so it doesn't
  notice a renamed column, for example.

Extra permissions also stay until the newest release's job runs, and the check
doesn't look for all of them.

The command also stops, unchanged, if Opengeni is installed but the list of
applied migrations is missing, empty or unreadable. A database that once ran a migration the newest release doesn't have, such as a
dropped hotfix or a renamed development migration, looks newer to every release:
delete that row from `schema_migrations`.

Point `OPENGENI_MIGRATIONS_DATABASE_URL` directly at PostgreSQL, not at a
transaction-mode pooler such as PgBouncer. Such a pooler can move the upgrade to
a server session without the lock, which stops it, and can keep the lock on a
pooled session after the upgrade has ended. `db:provision-roles` also needs a
direct connection, whichever setting it uses: `OPENGENI_MIGRATIONS_DATABASE_URL`,
`OPENGENI_DATABASE_ADMIN_URL` or `OPENGENI_DATABASE_URL`.

If the upgrade fails with `CONNECTION_ENDED` or `CONNECTION_CLOSED`, it lost its
database connection. Check the database, then run the upgrade again.

If an upgrade waits while no other one is running, find the session that holds
the lock with this query, run in that database:

```sql
SELECT a.pid, a.usename, a.application_name, a.client_addr, a.state, a.query_start, a.query
FROM pg_locks l JOIN pg_stat_activity a USING (pid)
WHERE l.locktype = 'advisory' AND l.classid = 0 AND l.objid = 727458
  AND l.objsubid = 1 AND l.granted
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database());
```

A Job that was killed keeps the lock until its last statement ends. If the
session is left over, end it with `SELECT pg_terminate_backend(<pid>);`.
Ending another role's session may need a database administrator.

### Database identities and runtime posture

On managed PostgreSQL where only a provider administrator can install pgvector,
install it in the target database's `public` schema before the first migration.
An installation with a [schema of its own](embedding.md#persistence) needs it in
that schema instead, without the setting below.
Set `OPENGENI_MIGRATIONS_PREINSTALLED_VECTOR=true` for the migration Job (or
`MigrationRuntimeOptions.preinstalledVector` for a programmatic invocation).
The runner verifies the extension-owned `public.vector` type and omits only the
exact vector-installation statement in `0000_initial.sql`. A missing extension
or changed initial preamble fails before initial migration DDL; other migrations
and the default path remain unchanged. Do not set this flag merely to hide an
extension permission error without independently confirming installation.

Migrations also install the `pg_trgm` and `btree_gin` extensions, which back
indexed conversation message search. Both are trusted extensions that the
database owner may create, but a managed service with an extension allowlist
(Azure Database for PostgreSQL's `azure.extensions`, for example) must allow
them before the migration that installs them runs.

The Azure Terraform module also allows `pg_stat_statements` for query cost
attribution. Migrations do not install it; an operator creates it and sets
`pg_stat_statements.track` when statistics are wanted. Azure preloads the
library by default, so neither step restarts the server.

The ordinary SQL migration runner applies a transaction-local 5-second
`lock_timeout` before each migration body. This bounds lock acquisition in
migrations without a later timeout override, including 0510. Migration-specific
`SET LOCAL` and historical `SET`/`RESET lock_timeout` statements still control
subsequent statements; a historical migration that resets the setting before
more DDL does not retain this default bound. Review those files separately.
A lock-wait timeout fails the Job without recording that migration in
`schema_migrations`; the implicit transaction rolls back its DDL, so resolve
the blocker and retry the forward migration Job. This is a lock-acquisition
limit, not a statement-duration limit or permission to roll back an already-
applied migration. Concurrent-index and batched-backfill migrations retain
their separately governed lock-wait settings.

Standalone deployments using the default `OPENGENI_RLS_STRATEGY=force` require
two distinct secret paths:

- **migration/provisioning:** `OPENGENI_MIGRATIONS_DATABASE_URL`,
  `OPENGENI_APP_DATABASE_USER=opengeni_app`, and the corresponding
  `OPENGENI_APP_DATABASE_PASSWORD`; this identity owns/applies schema and is
  available only to migration and role-provision Jobs;
- **ordinary runtime:** `OPENGENI_DATABASE_URL`, structurally targeting the same
  database but authenticating as `opengeni_app`; this is the only database URL
  available to API and worker containers.

`db:provision-roles` grants `CONNECT` on the Opengeni database explicitly to
every login role it provisions (the app role, the optional host-export and
artifact roles; Temporal roles receive their own databases), so a host that
revokes PostgreSQL's default `CONNECT` from `PUBLIC` needs no extra grant.

After every migration and before rolling workloads, the Helm migration hook runs:

```bash
bun run db:provision-roles
bun run db:assert-runtime-posture
```

The Job reads an incoming-release ConfigMap snapshot created before its hook,
not the previous release's still-live workload ConfigMap. Chart-managed runtime
Secrets (`secret.create=true`) receive the same hook-scoped snapshot treatment;
externally managed runtime and migration Secrets must already contain the desired
values before Helm runs. Migration and catalog-import snapshots reuse the
canonical chart rendering and follow their Job's hook events at an earlier
weight, with cleanup after the hook event succeeds. See the
[chart hook settings contract](../deploy/helm/opengeni/README.md#hook-release-settings).

After that config source, the Job receives the ordinary runtime Secret first and the separate
migration-only Secret second. This gives the assertion the restricted
`OPENGENI_DATABASE_URL` while keeping the owner URL and provisioning password
out of API and worker pods. Its default command serializes `db:migrate`,
`db:provision-roles`, and `db:assert-runtime-posture`; any failure aborts
`helm upgrade` before workload replacement begins. Operators running without
Helm must preserve the same order explicitly.

API and worker readiness probes evaluate the same posture on every probe, with
one difference in how they read it: each probe first computes a fingerprint of
the schema, privilege, ownership, policy, trigger, role and membership catalog
rows the inspection depends on, in the inspection's own snapshot, and re-reads
those catalogs only when the fingerprint changed since the previous probe.
Identity, activation and cutover receipts are read live on every probe. Any
DDL, GRANT, REVOKE or role change changes the fingerprint, so a stray grant
still fails the next probe. The release-gate assertion and the startup check
always read every catalog. See
[the readiness catalog fingerprint benchmark](benchmarks/readiness-catalog-fingerprint.md).

After a successful install or upgrade, the default-on `catalogImport` hook Job
imports the committed reviewed integrations snapshot. It receives the runtime
Secret for object-storage configuration but overrides `OPENGENI_DATABASE_URL`
from the migration-only Secret because global catalog and import-provenance
tables are deliberately unavailable to the runtime role. The Job uses a SHA-256
snapshot reference and performs no database, network, or logo-storage work when
that exact revision already completed. Set `catalogImport.enabled=false` to opt
out. Network logo fetching is disabled by default so third-party availability
cannot block a rollout, but the curated connector set still renders logos: the
importer copies the reviewed assets vendored under `data/catalog/logos/` into
object storage regardless of `skipLogos`, so a default install shows logos for
every curated connector without an external image request. Set
`catalogImport.skipLogos=false` to additionally fetch, validate, and self-host
logos for the uncurated long tail. See the vendored-logo notes in
[`capabilities.md`](capabilities.md#vendored-logos).

The provisioner converges `opengeni_app` to `LOGIN NOSUPERUSER NOBYPASSRLS
NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT`, refuses to guess through any
privilege-bearing role membership or ownership, revokes database/schema creation
and all table privileges, then grants the exact current-ledger table contract:
full CRUD on 83 ordinary runtime tables; SELECT only on
`nested_agent_depth_configuration`, preference lifecycle events, and preference
snapshots; SELECT + INSERT on five append-only/proposal/revision tables; and no
direct table DML on the five FORCE-RLS host-export tables. Preference head
UPDATE/DELETE is available only through target-schema-local SECURITY DEFINER
lock/lifecycle functions, which migrate-then-provision explicitly regrants.
PostgreSQL 16+ automatically records an ADMIN-only reverse membership when a
non-superuser `CREATEROLE` principal creates the app role. Provisioning and
posture checks accept only that exact creator-management edge when `SET=false`,
`INHERIT=false`, and the grantor is a superuser. It cannot inherit the app
role's privileges or activate them with `SET ROLE`; every outbound edge,
privilege-bearing reverse edge, uncertain grantor, and PostgreSQL 15 edge is
still rejected.
When the provisioning principal is not a superuser, Opengeni first proves
`SUPERUSER`, `BYPASSRLS`, `CREATEDB`, and `REPLICATION` are already false, then
converges only the role attributes PostgreSQL permits a `CREATEROLE`
administrator to alter. An unsafe protected attribute fails with an explicit
operator action instead of being left for runtime startup to discover.
The runtime assertion connects through the runtime URL and checks, using only
PostgreSQL catalogs in a repeatable-read/read-only transaction:

- exact current/session role, attributes, zero privilege-bearing role-graph edges, and
  `row_security=on`;
- no database/schema/relation/private-routine ownership and no database/schema
  CREATE;
- exactly 86 declared tenant tables with ENABLE + FORCE + active RLS and at
  least one policy each;
- exact SELECT/INSERT/UPDATE/DELETE grants for each declared privilege class,
  absence of TRUNCATE/REFERENCES/TRIGGER everywhere, and no privileges on any
  undeclared or protected no-direct-DML table;
- access to the `opengeni_private` helpers.

API and worker startup run the same assertion before NATS, Temporal, HTTP
serving, or workflow polling begins. Their readiness endpoints repeat it instead
of treating `select 1` as database readiness. `OPENGENI_RUNTIME_DATABASE_ROLE`
defaults to and should remain `opengeni_app` for standalone deployments.

The `scoped` strategy is an explicit embedding contract: Opengeni checks only
coherent connectivity/identity because the host owns the role and isolation
boundary. It must not be used to bypass the standalone `force` posture.

Changing an existing standalone environment from an owner, superuser, or
`BYPASSRLS` runtime identity to `opengeni_app` is an identity/ownership cutover,
not an ordinary rolling secret edit. Serialize the first transition through a
reviewed maintenance plan: stop admission/claiming, preserve the migration-only
URL, update the runtime Secret to the restricted URL, provision, run the posture
probe from that exact Secret, then start only the posture-gated runtime. A
rollback may restore a compatible image digest, but must never restore the old
broad database URL or role attributes. If an older image cannot run through the
restricted role, remain in maintenance and fix forward.

Migration `0138_sandbox_checkpoint_artifacts_and_deadlines.sql` is also a
maintenance-only protocol cutover. Old workers do not stamp provider deadlines
or honor rotation admission fences, so a rolling/mixed-version application
deployment would create permanently unrotatable leases after the one-time
backfill. The required sequence is:

1. bind and verify the exact production subscription, cluster context,
   namespace, release, database, and image digests;
2. stop the API, control-worker, and turn-worker Deployments while preserving
   the migration-only secret and Job identity;
3. query `pg_stat_activity` through the migration connection and prove zero
   other sessions with `usename = 'opengeni_app'`;
4. run the new digest's migration Job and require 0138 to appear in
   `schema_migrations`;
5. start only the same new digest's API and workers, then require startup/readiness
   posture checks before reopening traffic.

The migration repeats the `opengeni_app` guard before and after taking exclusive
lease-lifecycle table locks, so a missed live application fails with SQLSTATE
`55000` and leaves the prior schema intact. After 0138 commits, rollback to an
older application image is forbidden; stop admission and fix forward.

Migration `0197_knowledge_source_sync_schedules.sql` is likewise a
maintenance-only application and index cutover. A pre-0197 control worker does
not understand the scheduled-task action discriminator and can route a newly
created `knowledge_source_sync` task through session/model/billing dispatch.
The migration also replaces the live Document file-identity index. Therefore:

1. stop the API plus every control and turn worker before running 0197;
2. prove there are no other `opengeni_app` sessions in `pg_stat_activity`;
3. run the migration from the exact new image and require 0197 in
   `schema_migrations`;
4. start only that same image generation and complete readiness checks before
   reopening admission.

The migration repeats the application-session guard around exclusive locks on
the schedule and Document identity tables. A live application rejects the
cutover with SQLSTATE `55000`; a lock timeout or guard failure rolls back the
whole migration. After commit, never restart a pre-0197 image or attempt a
mixed-version rolling rollback—remain in maintenance and fix forward.

### Connection names

Every PostgreSQL connection is named (`application_name`, shown in
`pg_stat_activity`, server logs and PgBouncer's `SHOW CLIENTS`) after the
service that opened it: `PGAPPNAME` when the deployment sets it, otherwise
the process's own name. Since migration 2028:

| Connection | `application_name` |
| --- | --- |
| API pool | `api [opengeni-writer-v2]` |
| Control and turn worker pools (and their readiness probe) | `worker-control [opengeni-writer-v2]`, `worker-turn [opengeni-writer-v2]` |
| Artifact services | `artifact-materializer [opengeni-writer-v2]`, `artifact-outbox-dispatcher [opengeni-writer-v2]`, `artifact-pdf-converter [opengeni-writer-v2]` |
| Session-list LISTEN connection (it also drains list hints) | `<service>:session-list [opengeni-writer-v2]` |
| Orchestrator LISTEN connection | `<service>:orchestrator-listen` |
| Migration runner | `<service>:migrate` (`opengeni:migrate` without `PGAPPNAME`) |
| Operator scripts using `createDb` | the script's file name, then ` [opengeni-writer-v2]` |

The ` [opengeni-writer-v2]` suffix is the writer receipt: it tells the
database that a connection speaks the current content protocols, which the
legacy content fence, the sessions protocol policy and credit spend stamping
check. Keep it when renaming connections some other way; `PGAPPNAME` only
replaces the service part. Names are cut to PostgreSQL's 63 bytes from the
service part, never from the suffix. Releases before 2028 connect as
`opengeni-lossless-v1-session-variable-sets-v1`, which the database still
accepts, so both run side by side during a rolling deploy. The suffix is a
protocol version, not a credential.

### Connection pooler

Every api and worker process keeps its own spare PostgreSQL connections, and
each connection holds its own copy of the plans it has used (tens to hundreds
of megabytes). `pgbouncer.enabled=true` puts one PgBouncer in transaction mode
between them and PostgreSQL. All of them then share `pgbouncer.poolSize`
connections, so the number follows the transactions running at once instead of
the number of processes. It pays off when PostgreSQL's memory is mostly
connections: `opengeni_database_pool_*` and `pg_stat_activity` show many open
connections and few in a transaction.

**What goes through it.** The application pools of the api, worker-control and
worker-turns pods, and managed auth. Those pods keep `OPENGENI_DATABASE_URL`
and get `OPENGENI_DATABASE_POOLER_URL` beside it: the same login, password and
database at another address. `LISTEN` keeps the direct URL, and so do
migrations, other jobs and the dedicated services. Named prepared statements
stay on, unlike for an unknown pooler on port 6432, because this one carries
them (`pgbouncer.maxPreparedStatements`). A dedicated schema
(`OPENGENI_DB_SCHEMA`) is refused together with the pooler: it is a
`search_path` set once per connection.

**Sizing.** Set `poolSize` above the peak of connections in use at once, summed
over all pods. A transaction that finds none free waits, which
`opengeni_database_pooler_clients_waiting` and
`opengeni_database_pooler_wait_seconds_total` show. A client that has waited 3 s
gets one of a small reserve, an eighth of `poolSize` on top of it: some
transactions need a second connection before they end, and the reserve lets them
finish when they hold the whole pool. When they hold the reserve as well (108 at
the same moment by default), they wait for each other until PgBouncer ends the
waiting ones after 2 minutes. During a rollout the
old and the new pooler both hold connections, so `max_connections` needs room
for twice `poolSize` and its reserve, plus the direct connections (Temporal
alone holds about 45). Without it the new pooler gets none and transactions fail
until the old one has gone. The chart checks this only for its own PostgreSQL.
Keep `maxClientConnections` above the sum of all application pools. PgBouncer
has one thread: watch its container CPU, and don't enable the pooler where it
would come near one core (a statement costs it roughly 50 to 100 us). Keep its CPU
request (`pgbouncer.resources`, 500m by default): it uses less on average, but
every transaction waits for it when the node has no CPU to spare.

**Access rules.** Row security depends on settings that every transaction sets
for itself (`SET LOCAL`), so nothing carries over to the next transaction on
the same connection. Runtime code must keep no state on a session;
`packages/db/test/pooler-agent.test.ts` guards that.

**Password rotation.** Use the password files of the next section. The agent
beside PgBouncer reads the same files, finds the password PostgreSQL accepts
and hands it to PgBouncer. Clients whose login is refused meanwhile switch and
retry as they do on a direct connection.

**Restarts.** A stopping pod first waits until another one serves, then closes
its clients' connections between transactions, starts no further ones and lets
those that run finish. A transaction that had not begun opens again elsewhere,
unless it has already waited more than 5 seconds for a connection (a full pool):
then it fails with `CONNECTION_CLOSED`.
A single statement outside a transaction can meet the closing connection and
fail with `CONNECTION_CLOSED`: 2 of about 5,460 did in one measured rollout.
Nobody can tell whether such a statement ran, so it is not repeated.

- **Rollout:** the next pod is ready before the old one stops.
- **Eviction** (a node drain or upgrade): the replacement starts only when the
  old pod has been told to stop. Until it serves, the old pod keeps serving, new
  connections included, for up to `terminationGracePeriodSeconds` minus 30 s (60 s
  by default). If scheduling, pulling the images and starting take longer, no
  pooled transaction can start from then until the replacement serves. Raise the
  setting, or run two pods.
- **Lost pod or node:** the transactions it carried fail, as when PostgreSQL
  closes a connection. With one pod, no pooled transaction can start until its
  replacement runs.

The last 30 s of `terminationGracePeriodSeconds` are for the move itself: closing
idle clients takes up to 10 s, and the pooler gets its final stop signal 10 s
before the end. So when the replacement serves only at the end of the wait, a
transaction still running after the clients have moved has about 5 to 10 s left.
One that runs longer fails.

**Two pods.** `pgbouncer.replicas=2` keeps one pooler serving through an eviction
and the loss of a node. Each has its own pool: up to twice `poolSize` and its
reserve in normal running, and three times during a rollout. With the default
`poolSize` of 96 that is 216 and 324 connections instead of 108 and 216. Clients
spread over the pods by chance, so half the `poolSize` each is only enough when
the peak is well below it.

**TLS.** The pooler uses the `sslmode` of `OPENGENI_DATABASE_URL` towards
PostgreSQL. For `verify-ca` and `verify-full`, name a Secret with the CA in
`pgbouncer.serverCaSecret`. `pgbouncer.clientTlsSecret` makes TLS mandatory
between the pods and the pooler.

**Turning it off** takes two upgrades, because replaced turn workers finish the
turns they run and still need the pooler for that. First set
`pgbouncer.connect=false`: with that rollout every new pod connects directly,
and the pooler stays for the old ones. When those are gone, set
`pgbouncer.enabled=false`. `helm upgrade` refuses the second step while a pod
still connects through the pooler and names it. Offline renders (`helm template`,
Argo CD) and `helm rollback` to a release without the pooler can't check this, so
keep to the order there. Nothing is stored in the pooler.

### Rotating the runtime database password

PostgreSQL keeps one password per role, and every runtime pool keeps opening
new connections (30 s idle timeout, 600 s maximum lifetime, growth under load).
A password that is fixed in `OPENGENI_DATABASE_URL` at process start therefore
fails every new connection with SQLSTATE `28P01` from the moment the role's
password changes until each pod restarts. To rotate `opengeni_app` while pods
keep serving, without restarting them, give the runtime its password through
files instead:

| Setting | Meaning |
| --- | --- |
| `OPENGENI_DATABASE_PASSWORD_FILE` | File with the current password. Missing or empty: the URL password. |
| `OPENGENI_DATABASE_PREVIOUS_PASSWORD_FILE` | File with the previous password during a rotation. Missing or empty: none. |

Both are optional. Unset, the runtime uses the URL password exactly as before.
Each pool that logs in as the runtime role re-reads the files on every new
connection (trailing newlines are ignored) and keeps the candidates
`[previous, current]` (previous only when non-empty and different). It starts
on the previous password, moves to the current one after the first `28P01` of
a login that used the previous password, and then stays there. Each refusal is
attributed to the password that refused login actually used: logins that were
already authenticating with a password the pool has since replaced are refused
without moving the pool again (stale refusals). A refusal of the newly selected
password moves the pool on at once, back to the first candidate after the last
(for example when a rollback restored the old password); there is no
time-based grace. Only a change in the files' contents starts the order over.
Logs and metrics never carry a password. Each pool logs one content-free
warning per event (`reloaded database credential candidates`, `database
credential candidate refused`, `switched database credential candidate`,
`database credential retries exhausted`, `database password file
unreadable; treating it as missing`) with the fields `databasePool` (`api`,
`managed-auth`, `worker`, `worker-readiness`, `worker-activities`, with a
`-notifications` suffix for the API's LISTEN connection), `credentialIndex`,
`credentialFromIndex`, `credentialToIndex`, `credentialCandidates`,
`credentialStale` (refusals), and `credentialFile` and
`credentialFileErrorCode` (unreadable files), plus `reason` on exhaustion
lines. Indexes are positions in `[previous, current]`: while both files are
set, 0 is the previous password and 1 the current one.
The same events are counted, labelled by `pool`, in
`opengeni_database_credential_refusals_total` (`index`, and `refusal` =
`stale` or `fresh`), `opengeni_database_credential_switches_total`
(`from_index`, `to_index`), `opengeni_database_credential_exhaustions_total`
(`index`, and `reason` = `every_candidate_refused` or `attempt_cap`, also on
the log line) and `opengeni_database_credential_reloads_total`
(`candidates`). The counters are exact; repeated refusal, switch and
exhaustion lines of one pool are logged at most once per 10 seconds per kind,
the next line carrying `suppressedCount`. A rotation should show exactly one
switch per pool and no exhaustion; stale refusals are expected, at most one per
connection that was logging in when the password changed.

A query or transaction start refused with `28P01` is retried on the newly
selected candidate, but only at the connection layer, and only when the pool
now selects another password than the refused login used (a stale refusal, or
a fresh one that moved the pool on). A rotation costs an operation at most one
extra attempt (two when a rollback lands while it retries), and no operation
makes more than five attempts. This is safe
because PostgreSQL raises `28P01` only while authenticating a new connection,
before any statement runs. With a single candidate (no previous password), a
wrong password fails fast exactly as before. Session persistence, turn
admission and the API add no retry of their own.

This covers the API's application pool, its session-list LISTEN connection and
the Better Auth (managed auth) pool; the worker's application, readiness and
activity pools; and the `db:assert-runtime-posture`, session-content compaction
and (when it falls back to the runtime URL) lifecycle backfill commands.
Migration, role-provisioning and dedicated service logins (artifact
materializer, outbox dispatcher) keep their own URLs.

With Helm, set `runtimeDatabasePasswordFiles.enabled=true`. The api,
worker-control and worker-turns pods then mount the optional keys
`OPENGENI_DATABASE_PASSWORD` and `OPENGENI_DATABASE_PREVIOUS_PASSWORD` of the
runtime Secret (or `runtimeDatabasePasswordFiles.secretName`) read-only at
`/var/run/opengeni/database/password` and
`/var/run/opengeni/database/previous-password`, and set both file settings.
The volume is optional, so pods start and keep using the URL password while
the keys are absent. It is a directory mount, because `subPath` mounts never
receive kubelet's Secret updates. Because the pods also load the runtime
Secret as environment variables, the two keys also appear as unused
environment variables of the same names; the runtime ignores them.

To rotate, in this order:

1. Write `OPENGENI_DATABASE_PREVIOUS_PASSWORD` = the old password and
   `OPENGENI_DATABASE_PASSWORD` = the new one into the runtime Secret. The
   pools keep using the old password, which is still valid. Before step 2,
   confirm that every api, worker-control and worker-turns pod sees both
   files. kubelet refreshes them on its sync period plus its Secret cache TTL
   (often one to two minutes), so check rather than wait a fixed time, without
   printing the files: for example `kubectl exec <pod> -- test -s
   /var/run/opengeni/database/previous-password` on each pod (when the image
   has `test`), or a `reloaded database credential candidates` log line with
   `credentialCandidates: 2` (or a `candidates="2"` reload counter) from each
   pod.
2. In one step, with no release in between: run `ALTER ROLE opengeni_app
   PASSWORD ...` with the new password, set `OPENGENI_APP_DATABASE_PASSWORD`
   (role provisioning resets the role to it on every release), and set the
   password in `OPENGENI_DATABASE_URL` to the new value (release jobs such as
   `db:assert-runtime-posture` log in with the URL and mount no files). Update
   every source those values are rebuilt from as well, such as CI secrets.
   Running pods keep using the files, and each pool meets one `28P01` on its
   next new connection and switches to the new password.
3. Clear `OPENGENI_DATABASE_PREVIOUS_PASSWORD`.

To roll back after step 2, mirror it: write the files reversed (previous = the
new password, current = the old one), confirm every pod sees them, then
restore the role's old password. A change in the files starts the order over
at the first candidate, which is then the password the server still has, so
nothing is refused until the role changes back, and each pool switches once.

A rotation needs no connection to close. PostgreSQL checks a password only at
login, so connections that are already open keep working with the old one until
their lifetime ends. To end them earlier, for example because the old password
leaked, restart the pods or end the role's sessions with `pg_terminate_backend`. For the same reason a change made with `ALTER ROLE ...
SET` reaches a pool only as its connections are replaced.

Change the role only after the files show both passwords. If the role changes
first, new connections fail until the files catch up. Outside Kubernetes,
where the files are written one at a time, write the previous file before the
current one: the other order briefly leaves only the new password, and a
single password fails fast.

### Rotating signing secrets

Three signing secrets have an optional `_PREVIOUS` setting holding the value
being retired, so they can be rotated while most sessions, sign-ins and
running agents keep working. The effects that remain are listed below.

| Setting | Accepted under the previous value while set |
| --- | --- |
| `OPENGENI_DELEGATION_SECRET_PREVIOUS` | Delegated access tokens (`ogd_`, `ogd2_`, `ogd3_`), calling-workspace proofs (both the valid and the expired check), interaction frame-proxy grants, artifact catalog cursors, and secret-leak ledger lines written into sandboxes. |
| `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` | Session and remember-me cookies (re-signed under the current value as each request arrives), session-set CSRF tokens, and stored sign-in (OAuth) tokens. |
| `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS` | Signed browser state of round trips in progress: GitHub App setup and install, and Codex and SuperGrok sign-in. Personal GitHub and integration connect returns use `OPENGENI_INTEGRATIONS_STATE_SECRET` instead, which has no previous value. |

Unset, nothing changes. New values are always signed, sealed or encrypted
with the current secret. While any `_PREVIOUS` value is set, the API logs "a
retired signing secret is still accepted" at startup. The API refuses to start
when:

- a `_PREVIOUS` value has no current value or equals it;
- `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` is set without
  `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true`;
- the delegation secret rotates while `OPENGENI_ENROLLMENT_SIGNING_SECRET` or
  `OPENGENI_STREAM_TOKEN_SECRET` is unset. Both fall back to the delegation
  secret (the relay secret falls back to the stream secret), so rotating it
  would silently invalidate every Connected Machine enrollment, stream and
  relay credential. Before step 1 below, in a rollout of its own, set both to
  the current delegation value, which keeps those credentials valid. Choosing
  new values instead means re-enrolling every Connected Machine.

Without an explicit `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET`, the
manifest-state key is derived from `OPENGENI_INTEGRATIONS_STATE_SECRET` or,
without that, from `OPENGENI_BETTER_AUTH_SECRET`. A derived key has no previous
value: when its source changes, the round trips in progress fail once and are
started again.

Some values stay current-only on purpose:

- Where the signature alone is the authority, the retired value (which may be
  exposed) is never accepted: email verification links, Microsoft Entra SSO
  state and Codex redemption confirmations. Links and sign-ins in progress at
  the switch fail and are started again.
- Short-lived values fail once at the switch: image proxy and Office workbook
  tickets, login transaction secrets and retried managed-auth requests.
  Sign-up network grouping starts new groups and email throttle buckets reset.
- Organization invitations waiting for a delivery retry are bound to the
  Better Auth secret and can't be sent afterwards. List them before rotating
  and invite those people again. Delivered links keep working.
- Browser and computer controller credentials are derived from the delegation
  secret and installed in the controller. When the signer switches, the API
  re-provisions each controller on its next use, which ends the live browsers
  there, and a pending deadline checkpoint can't reach them. Checkpoint or end
  live browser and computer sessions before switching the signer.
- Secret-leak ledger lines that sandboxes wrote under the old value are no
  longer read after step 3, so the commit and push guard stops catching secret
  values recorded before the switch in sandboxes that are still alive.

#### Delegation and manifest-state secrets

Rotate the delegation and manifest-state secrets in three rollouts. Wait for
every API and worker pod to run each one before starting the next:

1. Accept the new value: keep the old value current and set `_PREVIOUS` to
   the new one.
2. Sign with the new value: make the new value current and set `_PREVIOUS`
   to the old one. Embedding hosts that mint delegated tokens with the shared
   secret switch to the new value after step 1 has rolled out everywhere and
   before step 3.
3. Unset `_PREVIOUS` once everything signed under the old value has expired:
   one hour for tokens Opengeni mints, and up to 24 hours if an embedding host
   mints delegated tokens with the shared secret itself. For the manifest-state
   secret, wait 24 hours. The API's "HTTP request completed" log records
   `delegatedKey` (`current`, `previous` or `none`), `delegatedMintedBy` and
   `delegatedPrincipalKind` for each completed request with a delegated
   token, so requests still signed with the old value show who has yet to
   switch.

Delegated tokens and frame-proxy grants are bearer tokens: anyone holding the
old value can still mint ones that are accepted until step 3. When the old
value may be exposed, run step 3 as soon as the wait allows.

When the old value is known or suspected to be leaked, skip the overlap
instead: make the new value current without `_PREVIOUS` in one rollout, and
finish that rollout promptly. Until every pod runs it, old and new pods refuse
each other's tokens, so agent turns and tool calls keep failing during the
rollout; afterwards everything signed with the old value fails once (delegated
tokens embedding hosts hold, sign-ins in progress), and live browser and
computer controllers re-provision. Switch embedding hosts in the same window.
For the delegation secret, give `OPENGENI_ENROLLMENT_SIGNING_SECRET` and
`OPENGENI_STREAM_TOKEN_SECRET` new values in the same rollout too, whether
they are unset (falling back to the delegation secret) or set to its old
value, and `OPENGENI_SELFHOSTED_RELAY_TOKEN_SECRET` if it is set to the old
value; every Connected Machine then enrolls again.

To roll back step 1 or 2, go back to the previous step's settings. After step
3, undoing it means rotating again.

#### Better Auth secret

Rotate the Better Auth secret in one rollout, then re-encrypt stored sign-in
tokens:

1. Switch: make the new value current, set
   `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` to the old one and set
   `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true`. Don't swap the roles first,
   as step 1 for the delegation secret does: while a previous value is set,
   Better Auth reads sign-in tokens stored before the switch only with it.
2. Once every API and worker pod runs the switch, re-encrypt stored sign-in
   tokens under the new value from an API pod:
   `bun run auth:reencrypt-tokens`. Then run it
   with `-- --check` until it reports nothing left to re-encrypt. Tokens it
   reports as unreadable were already unreadable before the rotation; those
   people sign in with that provider again.
3. After the session lifetime (7 days by default), unset
   `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS`. Keep
   `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true` from then on: stored tokens
   now carry a secret version that the single-secret configuration can't read.

During the switch's rollout, pods still on the old value refuse cookies and
CSRF tokens that updated pods issued and can't read sign-in tokens they
stored, so finish the rollout promptly. A social sign-in started before the
switch and finished after it fails once, because its short-lived state cookie
isn't re-signed; the person signs in again.

The old Better Auth value never works alone: session cookies also need a
session in the database, CSRF tokens the browser's session-set cookie, and
stored tokens database access. So the overlap is safe even when the old value
may be exposed.

The switch's release is a rollback floor: older releases can't read the
versioned tokens it stores, and going back to the old value alone has the same
effect. After the switch, only roll forward. To move off the new value, rotate
again.

Update every source the runtime secrets are rebuilt from (for example CI
environment secrets used by bootstrap jobs), or a later bootstrap restores
the old values.

### Pre-registration invitation cutover (0314)

`0314_unregistered_organization_invitations.sql` is a drained application
protocol cutover. Old API binaries can accept an invitation without its initial
workspace grants and old authentication hooks can provision a fallback
organization before verified-email binding. Before applying 0313:

1. stop every API, control worker, and turn worker using the target database;
2. supply the exact old/new runtime login list through
   `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (or
   `applicationDatabaseRoles` for a programmatic migration);
3. prove those roles have zero other sessions in `pg_stat_activity`;
4. apply 0314 from the exact new image and require it in `schema_migrations`;
5. start only that same image generation and complete readiness checks before
   reopening admission.

The migration checks the explicit role list before and after exclusive locks
on the invitation and organization membership writer tables. A live listed
session rejects the cutover with SQLSTATE `55000`. After commit, never restart
a pre-0314 image; remain in maintenance and fix forward.

### Post-sign-in organization setup cutover (0348)

`0348_named_signup_and_user_setup.sql` is a drained application protocol
cutover. It moves self-service organization creation out of Better Auth signup
and behind the first verified managed-cookie sign-in, and adds the invitation
bound one-time account setup bearer. Old API binaries and old authentication
hooks still synthesize a `better-auth:user` fallback organization and a
`Default workspace`, and old browser clients do not speak the Personal-only
setup contract. Before applying 0348:

1. stop every API, control worker, and turn worker using the target database;
2. supply the exact old/new runtime login list through
   `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (or
   `applicationDatabaseRoles` for a programmatic migration);
3. prove those roles have zero other sessions in `pg_stat_activity`;
4. apply 0348 from the exact new image and require it in `schema_migrations`;
5. start only that same image generation and complete readiness checks before
   reopening admission.

The migration checks the explicit role list before and after exclusive locks on
`auth_users`, `auth_identities`, `managed_accounts`, the invitation tables, the
organization membership table, `workspaces`, and `workspace_memberships`. A
live listed session rejects the cutover with SQLSTATE `55000`. After commit,
never restart a pre-0348 image; remain in maintenance and fix forward.

### Session-event raw-lane cutover (0379)

`0379_session_event_raw_lane_activation.sql` moves accepted raw exact-attempt
appends off the wide `sessions` row while retaining cursor allocation, exact
turn/attempt fencing, and semantic state/event atomicity. Old API readers expose
`sessions.last_sequence`, and old SQL writers allocate from that projection, so
the cutover is drained rather than rolling:

1. stop every API, control worker, and turn worker using the target database;
2. supply the exact runtime login list through
   `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`;
3. prove those roles have zero other sessions in `pg_stat_activity`;
4. apply 0379 from the exact new image and require it in `schema_migrations`;
5. start only that image generation and require readiness before reopening
   admission.

The migration repeats the role drain before and after exclusive locks on
`sessions`, `session_event_cursors`, and `session_events`, temporarily opens the
complete FORCE-RLS inventory to the migration owner, and refuses missing
cursors, sequence gaps, duplicates, or a session projection ahead of its
cursor. A deferred constraint keeps that projection from leading after commit.
For a forward application rollback, set
`OPENGENI_SESSION_EVENT_RAW_LANE_ENABLED=false`: the current image keeps cursor
validation active but restores wide-session locking and raw compatibility
writes. Do not restart a pre-0379 image after isolated raw traffic until the
session projection has been synchronized to every cursor under maintenance.

Two operator-visible consequences follow the commit. `POST /v1/organizations`
becomes the one-time setup entry point rather than an organization factory: a
human who already holds an organization membership can no longer create a
second organization through it. And `OPENGENI_API_CONTRACT_REVISION` advances,
so every cookie-authenticated browser tab must reload onto the new bundle before
its next mutation; bearer-authenticated integrations stay admitted (see
`docs/architecture.md` §3.10).

No backfill is required. A human left holding a legacy `better-auth:user`
fallback organization whose organization membership was never anchored is
adopted by the setup lifecycle on their next sign-in - it reuses that exact
account, names it from the one-shot signup intent, and creates the owner
membership plus canonical Personal workspace against it - so no operator SQL is
needed to unstick them. `OPENGENI_PUBLIC_BASE_URL` and
`OPENGENI_BETTER_AUTH_SECRET` become required for invitation creation, which is
checked before the invitation row commits and reported as `503`.

### Browser login session-set rollout (0362)

`0362_managed_auth_session_sets.sql` is rolling and deliberately activation-free.
It backfills exact Better Auth login-binding stamps, installs hash-only/FORCE-RLS
browser session-set authority, and leaves
`OPENGENI_MANAGED_AUTH_SESSION_SET_MODE=legacy`. Apply it with the owner migration
job and provision the restricted runtime routines before deploying the matching
API/web generation. Do not change the mode as part of migration or PR merge.

`dual` and `broker` require a fresh deployment authorization, one canonical HTTPS
web/API origin, consistent Better Auth signing/origin/cookie configuration, the
same mode on every API replica, and the complete real PostgreSQL/Better Auth plus
Chromium/Firefox/WebKit `accounts` acceptance lane. `dual` is the measured
coexistence state; `broker` is a later all-replica cutover. Never mix modes or
restart an arbitrary old image after broker activation. The complete rollout,
rollback, self-hosting, header/proxy, and security contract is
[`browser-login-session-sets.md`](browser-login-session-sets.md).

### Managed social sign-in

Managed deployments may enable either provider independently with
`OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID` plus
`OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET`, and
`OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID` plus
`OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET`. A partial pair is rejected at
startup. These credentials are separate from the Google Drive connector, the
personal GitHub connector, and the Opengeni GitHub App, although an operator may
deliberately use an existing provider application when its redirect and consent
configuration is compatible.

Register these exact callback URLs against the canonical public origin:

- `<OPENGENI_PUBLIC_BASE_URL>/v1/auth/callback/google`
- `<OPENGENI_PUBLIC_BASE_URL>/v1/auth/callback/github`

The public client config exposes only the enabled provider names. OAuth tokens,
client secrets, Better Auth state, and provider session identifiers remain
server-side. Social sign-ins may automatically attach a new login
method to an existing human only when the email matches and both the existing
email and the provider's email assertion are verified. This also supports a
verified email/password user signing in through a social provider. Linking adds
a method to that same canonical human; it never merges separate users or changes
organization memberships, workspace access, or billing ownership.

Keep provider email verification and local email verification checks enabled.
Do not use Better Auth's `trustedProviders` option to bypass the incoming
email-verification check. An unverified email or conflicting provider identity
must not silently acquire another human's authority.

#### Sign in with Apple

In [Apple Developer](https://developer.apple.com/account/resources/identifiers/list),
enable Sign in with Apple on the primary App ID for your app. For the hosted
Opengeni iOS app use `ai.opengeni.app`, or its existing primary App ID if it is
already grouped. Register a separate **Services ID**, enable Sign in with
Apple on it, and associate it with that primary App ID. In its Website URLs,
enter the public sign-in host (for example `app.opengeni.ai`) and the exact
Better Auth return URL `<OPENGENI_PUBLIC_BASE_URL>/v1/auth/callback/apple`
(for example `https://app.opengeni.ai/v1/auth/callback/apple`). Register each
additional public host where you offer Apple sign-in with its own HTTPS
return URL; Apple does not accept localhost. Create a **Sign in with Apple**
key for the same primary App ID, note its Key ID and Team ID, and download its
`.p8` file.

Set these values in the managed API runtime environment:

| Setting | Value |
| --- | --- |
| `OPENGENI_MANAGED_AUTH_APPLE_CLIENT_ID` | Services ID |
| `OPENGENI_MANAGED_AUTH_APPLE_TEAM_ID` | Apple Developer Team ID |
| `OPENGENI_MANAGED_AUTH_APPLE_KEY_ID` | Sign in with Apple Key ID |
| `OPENGENI_MANAGED_AUTH_APPLE_PRIVATE_KEY` | Secret `.p8` PEM text (literal `\n` line breaks also accepted) |
| `OPENGENI_MANAGED_AUTH_APPLE_APP_BUNDLE_IDENTIFIER` | Optional additional ID token audience (not needed for the hosted/browser sign-in, including `/native-sign-in`) |

The four credentials are all-or-none. Apply the Apple auth migration and
roll out the API and web change before enabling the provider. Opengeni mints
and renews its own 30-day ES256 client secret JWT; there is no JWT to rotate
manually. Keep the key in the runtime Secret, not in public configuration.
Register the deployment's email sender with Apple's Private Email Relay to
deliver mail to Hide My Email addresses. An email allowlist still applies to
relay addresses when configured. To connect Apple to an existing account, the
email Apple provides must match that account's verified email; a new relay
address does not link to an account with a different email.

#### Sign in with Microsoft

Register a dedicated app in Microsoft Entra (**App registrations > New
registration**), separate from any Teams or Dynamics app:

- Supported account types: **Accounts in any organizational directory and
  personal Microsoft accounts**, or, for people of one tenant only,
  **Accounts in this organizational directory only** with
  `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` set to its Directory (tenant) ID.
- Web redirect URIs: `<OPENGENI_PUBLIC_BASE_URL>/v1/auth/callback/microsoft`
  (sign-in) and `<OPENGENI_PUBLIC_BASE_URL>/v1/sso/microsoft/callback`
  (organizations connecting Entra ID SSO).
- API permissions (Microsoft Graph, delegated): `openid`, `profile`, `email`,
  `offline_access`, `User.Read`.
- Token configuration: optional ID token claims `email`, `acct` and
  `xms_edov`, and the groups claim **Directory roles** (`wids`), which SSO uses
  to confirm the connecting person is a tenant administrator.
- Certificates & secrets: upload a certificate (preferred) or create a client
  secret. Set a publisher domain and, ideally, publisher verification so
  admins of other tenants see a verified publisher on the consent prompt.

| Setting | Value |
| --- | --- |
| `OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID` | Application (client) ID |
| `OPENGENI_MANAGED_AUTH_MICROSOFT_PRIVATE_KEY` | The certificate's RSA private key, PEM (literal `\n` line breaks accepted) |
| `OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT` | The certificate's SHA-256 thumbprint, hex or base64url |
| `OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET` | Instead of the certificate: a client secret |
| `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` | Optional: the tenant ID of a single-tenant app. Sign-in, ID tokens and SSO consent are then limited to that tenant; unset uses `common` |
| `OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS` | Optional, `true` offers Entra ID SSO to every organization instead of only those on the `enterprise` plan (the self-host profile sets it) |

Set the client ID with either the key and thumbprint or the secret, not both.
Apply migration `1703_microsoft_sign_in_entra_sso` before enabling the
provider. The same app serves organizations' Entra ID single sign-on; nothing
else needs configuring. See [entra-sso.md](entra-sso.md).

Personal sign-in settings expose connected login methods separately from
repository, Gmail, and Drive integrations. Sensitive changes require fresh
authentication, and disconnecting the last usable method is refused. An explicit
disconnect must remain effective: subsequent same-email sign-in cannot silently
reconnect that method; the user must explicitly reconnect it with provider proof.

The sign-in-method boundary requires a maintenance rollout, not mixed old/new
API replicas. Follow [Personal sign-in methods](browser-login-session-sets.md#personal-sign-in-methods):
drain the old runtime writers, apply the migration and role provisioning, then
start the matching release. Do not restart an older API that exposes the raw
provider-management routes. This feature does not authorize changing the
deployment's configured browser session-set mode.

### Opengeni Console host

Opengeni Console can be served on its own host (`console.opengeni.ai`,
`staging.console.opengeni.ai`) by the same web and API deployment. Add the
host to `OPENGENI_BETTER_AUTH_ALLOWED_HOSTS` and its origin to
`OPENGENI_BETTER_AUTH_TRUSTED_ORIGINS`, optionally share the session with
`OPENGENI_BETTER_AUTH_COOKIE_DOMAIN` (unset, the Console host has its own
sign-in, reached through the app host's sign-in with a one-time code), and
register its Google sign-in callback for Console's own fallback sign-in (which
offers no GitHub). `OPENGENI_BETTER_AUTH_COOKIE_PREFIX` optionally renames the
auth cookies (for example to keep staging and production apart on one parent
domain); changing it signs everyone out, and leaving it unset keeps Better
Auth's default names. The sign-in handoff needs no other setting: its Console
origins are the allowed hosts and trusted origins whose host is a Console host,
and it is off in the `dual` and `broker` session-set modes. See
[`opengeni-console.md`](opengeni-console.md#its-own-host).

### Managed passkey sign-in

Managed deployments in the legacy browser session-set mode offer passkey
(WebAuthn) sign-in on any trusted browser origin served over HTTPS or from
`localhost`. The relying party is that origin's hostname, so a passkey made on
one public hostname does not sign in on another. Migration 0998 is rolling: it
adds `auth_passkeys` and the `mutate_managed_passkey` routine, and counts a
passkey as a usable sign-in method.

Passkeys ship in two releases. The previous release's readiness check refuses
runtime access to a table and routine it doesn't know, so 0998 withholds both
from the runtime role; a release with 0998 but not 1110 offers no passkeys
(client config reports `passkeySignIn: false`). Rolling migration 1110 grants
them, and readiness requires them from then on. A release that still has the
0998 gate turns passkeys on within a minute of seeing the grant.

- Anyone signed in can add passkeys under their sign-in methods and sign in
  with one instead of a password. Removing the last usable method is refused as
  before.
- `OPENGENI_MANAGED_AUTH_PASSKEY_SIGNUP_ENABLED` (default `false`) also lets a
  new person create an account with only a name and a passkey, with no email
  address or password. It applies only while new sign-ups are open (both
  sign-up switches above), no `OPENGENI_ALLOWED_USER_EMAILS` allowlist is set
  and the signup challenge, when enabled, passes. Such an account has no email
  address, so it gets no sign-in notices or password resets; its passkeys are
  its only way in, and its last passkey can't be removed. Recommend that these
  people add a second passkey.
- Before enabling passkey-only accounts, settle the public hostname and the
  session-set mode. Passkeys belong to the hostname they were made on and are
  offered only in the legacy session-set mode, so moving the deployment to
  another hostname or switching session-set modes leaves passkey-only accounts
  with no way to sign in and no email address to recover through.
- Removing a passkey signs the person out everywhere, as a password change
  does: sessions don't record which passkey opened them, so ending all of them
  is the only way to shut out a removed passkey.
- `OPENGENI_ADMIN_PASSKEY_STEP_UP=required` (default `off`) makes owners and
  admins change who can access the organization and its data from a browser
  session confirmed with a passkey: members, roles, invitations, service
  accounts and ownership recovery; creating organization and workspace API keys
  (or changing what one may do), and creating a personal API key; and creating,
  changing or removing shared connections, including Gmail. Settings, billing,
  policies, integration installs and revoking keys are not asked. A session signed in with a passkey is confirmed;
  otherwise the API refuses with `ADMIN_PASSKEY_STEP_UP_REQUIRED` in the error
  details, the console asks for the passkey once and sends the change again,
  and the session stays confirmed until it ends (`auth_sessions.mfa_verified_at`,
  removed with the session on sign-out or revocation). Someone without a
  passkey is sent to add one. The phone app, and agents and personal API keys
  acting for a person, act under the person's existing authority and are not
  asked; normal members, personal workspaces, reads and organization or
  workspace API keys are not affected. It applies only where passkey sign-in
  is offered. Production sets `required` (CASA 3.3.1).
- Ceremonies are single use, expire after five minutes and are bound to the
  origin that started them. Requests for new ceremonies are rate limited per
  client address. Credentials are stored as public keys only; the signature
  counter only moves forward.

The dual and broker session-set modes do not offer passkeys yet.

### Breached-password check

Email sign-up, password reset, password change and invited-user account setup
refuse a new password that appears in the Have I Been Pwned breached-password
corpus. The API sends only the first five characters of the password's SHA-1
hash to `api.pwnedpasswords.com` (k-anonymity). Unset
`OPENGENI_MANAGED_AUTH_BREACHED_PASSWORD_CHECK` checks outside `local` and `test`; `true`
or `false` turns it on or off in every environment. A lookup that fails or takes
longer than five seconds lets the password through and logs a warning, so an
unreachable service never blocks sign-up.

### Password sign-up email verification

`OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION` optionally overrides the
password sign-up verification requirement. Unset preserves the existing default:
required outside `local`, skipped in `local`. `true` requires it in every
environment; `false` skips the verification email and attests new password
sign-ups before provisioning and session creation. Restart all API replicas with
the same setting.

Disabling this check trusts the supplied email address, including email-based
invitation claims and later account linking. Only use this setting where an
independent access boundary admits trusted users. Existing users are not
bulk-verified or migrated. Social providers still need a verified email assertion
outside `local`; provider-linking, allowlists and paused sign-up gates remain in
force. Password reset and invitation delivery still need an email provider;
this setting does not remove production email-provider configuration requirements.

### Email delivery over SMTP

Every email Opengeni sends (sign-up verification, password reset, organization
invitations, sign-in method notices, account deletion confirmation, credit
notices and published-app abuse notices) goes through one provider, chosen by
`OPENGENI_MANAGED_EMAIL_DELIVERY`: `resend` (the default), `ses` (Amazon
SES, see [Email](self-hosting.md#email)), `smtp`, or `disabled`. With `smtp` the API sends through your own SMTP relay and no
message leaves for a third-party email service. Nothing about the Resend path
changes unless you select `smtp`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `OPENGENI_MANAGED_EMAIL_DELIVERY` | `resend` | Set to `smtp`. |
| `OPENGENI_SMTP_HOST` | required | Hostname or IP address of the relay, without scheme, port or brackets. |
| `OPENGENI_SMTP_PORT` | by TLS mode | `465` for `implicit`, `587` for `starttls`, `25` for `none`. |
| `OPENGENI_SMTP_TLS_MODE` | `starttls` | `implicit`: TLS from the first byte. `starttls`: the session must upgrade with STARTTLS before anything else is sent, and a relay that does not offer it is refused. `none`: never encrypted. |
| `OPENGENI_SMTP_ALLOW_PLAINTEXT` | `false` | Must be `true` to use `none`, and is refused with any other mode. |
| `OPENGENI_SMTP_TLS_VERIFY` | `true` | Verify the relay's certificate and name. `false` encrypts without authenticating the relay and logs a warning at startup. |
| `OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64` | unset | Base64 of a PEM CA certificate or bundle (`base64 -w0 ca.pem`) for a relay behind a private CA. When set, it is the only authority trusted for the relay, and only for the SMTP connection; unset, the runtime's bundled public roots apply. |
| `OPENGENI_SMTP_USERNAME`, `OPENGENI_SMTP_PASSWORD` | unset | Set both or neither. The password is a secret: with Helm it goes in the runtime Secret, never in values. It is refused with `none`, because credentials are never sent unencrypted, and it is never logged or stored. |
| `OPENGENI_EMAIL_FROM` | required | `Name <local@domain>` or `local@domain`, a sender your relay accepts. The built-in default sender is refused. Its address is also the SMTP envelope sender. |
| `OPENGENI_SMTP_CONNECT_TIMEOUT_MS` | `10000` | Connecting: DNS, TCP, the greeting and the TLS upgrade (1000-60000). |
| `OPENGENI_SMTP_SOCKET_TIMEOUT_MS` | `30000` | Longest silence tolerated after connecting (1000-60000). |
| `OPENGENI_SMTP_SEND_TIMEOUT_MS` | `60000` | One whole delivery (5000-90000). It stays below the two-minute invitation delivery claim. |

All of it is validated at startup. `OPENGENI_RESEND_API_KEY` must be unset in
`smtp` mode, and setting any `OPENGENI_SMTP_*` value without selecting `smtp`
fails the boot, so a relay that was configured but not selected never falls
back to Resend unnoticed. The API opens one connection per message and keeps
no pool. With Helm, put the non-secret settings under `config` and
`OPENGENI_SMTP_PASSWORD` in the runtime Secret; the API is the only process
that sends, so the relay must be reachable from the API pods.

SMTP has no idempotency key: a relay cannot tell a retry from a new message.
The outcome of each send is therefore mapped conservatively:

| What happened | State | Retry |
| --- | --- | --- |
| The relay answered the complete message with 2xx. | `sent` | |
| No message byte left Opengeni: the connection, TLS upgrade, certificate, login, sender, recipient or `DATA` command was refused (4xx or 5xx), the connection was lost, or a timeout struck first. | `failed` | Safe: the relay never had the message. |
| The relay took the complete message and answered it with 4xx or 5xx. | `failed` | Safe: the relay declined it. A 4xx reply means "not accepted now", so it is a refusal, not an ambiguity. |
| Message bytes left, and no reply to the message came back: the connection was lost, a timeout struck, or the reply was unreadable. | `outcome_unknown` | Never by the server. The relay may have queued it. |

Because there is no key retention window, an `outcome_unknown` invitation is
`reconciliation_required` at once: People & invitations offers no retry.
Find the message in the relay's log by its `Message-ID`, which the API logs
with the `ManagedEmailDeliveryError` (`emailMessageId`, in the form
`<og.<40 hex>@<sender domain>>`). It is the same for every attempt of one
delivery, so a receiving system that deduplicates by `Message-ID` also
collapses a copy. If the relay delivered it, nothing more is needed: the
invited person's link works. If it did not, revoke the invitation and create a
new one. A `failed` invitation can be sent again from its row, including after
you correct the relay settings; changing `OPENGENI_EMAIL_FROM` between attempts
is refused, as with Resend. An invitation whose delivery was first attempted
under one provider cannot be retried under the other after you switch between
Resend and SMTP: revoke it and create a new one.

The other emails follow the same rule through their own ledgers. A sign-in
method notice and a credit notice are attempted once over SMTP and not
repeated, whatever the outcome. An account deletion confirmation is retried
after a refusal, and an ambiguous send ends that step instead of being
repeated. Verification and password reset emails are sent once per request;
the person asks again. With Resend these notices keep their existing retries,
which its idempotency key makes safe.

A signed-out password reset or verification email request gets its answer
before the account is looked up, the same answer and in the same time whether
or not the account exists and however long the provider takes. The lookup and
the send then run in the API process after the answer. A rolling restart waits
for them with what is left of its HTTP drain budget; a crash, or sends still
running when that budget ends, lose those emails, and the person asks again.
With 1,000 such sends for the same endpoint already running in one API
process, a new request to it gets
503 `EMAIL_REQUESTS_BUSY` with `Retry-After: 5` instead, decided before the
lookup. A signed-in verification resend still sends before answering and gets
the coded delivery errors.

Email sign-up works the same way when email verification is required (every
managed deployment except local, unless `OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION`
turns it off). After the refusals that don't depend on the address (allowed
addresses, paused sign-ups, the signup challenge, the setup code, a breached
password, an invalid address or password, and Heedeo scoring, which now covers
every such sign-up; docs/signup-abuse-protection.md),
every sign-up gets Better Auth's "check your email" answer for the address it
names, before the address is looked up. Creating the account, replacing an
unverified account's password, and sending the verification email then run in
the API process after the answer, under the same restart behaviour and its own
1,000-send limit. So the account exists a moment after the answer rather than
at it. Two sign-ups for one new address at the same moment both get their
link (the one that loses the race to create the account goes again as a
repeated sign-up, so the newest password wins); a sign-up whose account
creation fails for another reason, such as a database error, gets the same
answer and no email, where it used to get an error.
A reserved `.invalid` address, which reaches no one, is still refused in the
request.
Signing in with an unconfirmed email asks the person to confirm it, which can
hint that an address has an account; that is an accepted, low risk.

### Durable invited-user email delivery (0351)

Migration 0351 is rolling and additive. Before inviting users, configure
`OPENGENI_RESEND_API_KEY` and `OPENGENI_EMAIL_FROM`, or an SMTP relay (see
[Email delivery over SMTP](#email-delivery-over-smtp)); production managed-mode
configuration validation requires the Resend key unless
`OPENGENI_MANAGED_EMAIL_DELIVERY` is `ses`, `smtp` or `disabled`. The default sender,
`Opengeni <auth@mail.opengeni.ai>`, works only on a Resend account that has
verified that domain, so a deployment with its own key must set
`OPENGENI_EMAIL_FROM` to a sender on a domain verified in its account; the API
warns at startup when a key is paired with the default sender, and every
failed or outcome-unknown managed email logs a `ManagedEmailDeliveryError`
with its errorClass, the provider's status and error name, for Resend the
refused field, and the sender domain; the sender hint appears only when Resend
refused the sender or its domain. `OPENGENI_MANAGED_EMAIL_DELIVERY=disabled` is for
deployments that provision accounts another way: the provider key must then be
unset, nothing is ever sent, and sign-up verification, organization user setup
and sign-in method notices settle as failed with `delivery_disabled`.
`OPENGENI_MANAGED_EMAIL_DELIVERY=ses` sends through Amazon SES (SESv2
SendEmail) with the AWS SDK default credential chain instead, so no email key
is stored: set `OPENGENI_SES_REGION` and `OPENGENI_EMAIL_FROM` (an identity
verified in SES), leave `OPENGENI_RESEND_API_KEY` unset, and allow
`ses:SendEmail` on that identity. SES has no idempotency keys, so a send whose
outcome was lost is not retried (it may not arrive). Optional:
`OPENGENI_SES_CONFIGURATION_SET` and `OPENGENI_SES_ENDPOINT_URL`. See
[Email](self-hosting.md#email). Embedded hosts may bind an
equivalent host-owned `ManagedEmailTransport` at API composition, but that seam
does not relax the deployment preflight today. Keep
`OPENGENI_PUBLIC_BASE_URL` and `OPENGENI_BETTER_AUTH_SECRET` stable: invitation
bearers are stable HMAC identities. The repository-safe default,
`OPENGENI_ORGANIZATION_USER_SETUP_EMAIL_TOKEN_TRANSPORT=fragment`, preserves
compatibility with pre-query web images. Query transport is a deliberate
second-stage rollout because API and web replicas update independently:

Apply rolling migration
`0401_organization_user_setup_token_transport.sql` before deploying the API
that freezes and recovers per-delivery transport. Old API replicas continue to
use the v1 claim/prepare capabilities while the new API uses additive v2
capabilities. Migration 0401 replaces the v1 claim with a compatibility fence:
an old replica that reaches a query-frozen retry receives a clear database
error, and its nested claim/attempt mutation rolls back so a v2 replica can
service the row. Do not deploy the new API against a pre-0401 database.

1. deploy the new chart/web and 0401-aware API image everywhere while the
   setting remains
   `fragment`; verify every public web replica returns the protected
   `/setup-account` shell, its first inline head bootstrap executes before any
   subresource, and the dedicated Ingress exists for every host that routes to
   web. Confirm no pre-0401 API replica remains before enabling query mode;
2. prove every controller and external edge suppresses or redacts query-bearing
   request targets in access logs, traces, and error logs. Then set
   `OPENGENI_ORGANIZATION_USER_SETUP_QUERY_EDGE_SANITIZATION_CONFIRMED=true`,
   change the transport setting to `query`, and roll the API. Email links then
   use a bounded query parameter so mail security gateways preserve it;
3. before any rollback, restore `fragment` on every API replica. A rollback to
   a pre-0401 API image additionally requires every retryable query-frozen
   failed or `outcome_unknown` delivery to be drained through a v2 replica or
   its invitation to be revoked and reissued; old replicas are deliberately
   unable to claim those rows. Before rolling web back to an image that
   predates query normalization, also wait until every previously sent query
   link has expired or revoke/reissue those invitations. An emergency rollback
   that skips either drain can strand live or retryable invitations.

The production web handler serves the setup shell directly with no-store,
no-referrer, and noindex protections and emits no redirect at all, preserving
the no-downgrade and untrusted-Host boundary behind TLS termination. HTTP
servers cannot inspect a URL fragment, so the first executable inline script in
the HTML head counts canonical query and fragment candidates together, rejects
ambiguity, and scrubs both with `history.replaceState` before the favicon,
module graph, or API work. It hands one token to the SPA through short-lived
process memory and never stores it. The same bootstrap works under Vite and
generic static serving. A deployment Content Security Policy must authorize
this exact inline bootstrap with its existing nonce/hash process; if it cannot,
leave query transport disabled. This compatibility does not make rollback to
an older SPA safe; follow the staged rollout above.

The managed Helm chart renders a dedicated exact ingress-nginx location only
for hosts that actually route to web and unconditionally disables both access
logging and ingress-nginx OpenTelemetry tracing there. Keep those protections,
and keep `ingress.setupAccountIngress.enabled=true` in query mode: chart
rendering fails closed if query transport would fall through the normally
logged/traced primary Ingress. This chart-owned route is required in addition
to the separate controller/edge error-log proof,
but do not treat them as query-log sanitization: ingress-nginx configures a
controller-wide `error_log`, and NGINX upstream failures/timeouts can append the
full request line, including `?token=...`. The chart and runtime therefore fail
query mode closed until the separate confirmation flag above is true.

For ingress-nginx, a location-scoped `error_log /dev/null;` supplied through
`nginx.ingress.kubernetes.io/configuration-snippet` is one supported mitigation
when the controller explicitly enables snippet annotations and admits their
Critical risk level. Because many clusters correctly disable snippets, this is
not a chart default or a portable guarantee. Verify the generated NGINX config
and force both upstream connection failures and timeouts while checking every
controller/sidecar sink before setting the confirmation flag. If snippets are
forbidden, use a reviewed custom controller template or an upstream edge with a
demonstrated request-target redaction policy; otherwise keep query transport
disabled. External load balancers, CDNs, WAFs, service meshes, analytics SDKs,
APM agents, non-NGINX ingresses, and other edges need the same access/trace/error
proof. The database continues to retain only the bearer digest.

The API records a durable attempt and `provider_started` marker before provider
I/O. A clear refusal is shown as `failed`; a network timeout, server ambiguity,
or released provider-started claim is shown as `outcome_unknown`. Do not repair
either state with database DML or by crafting a new email. Resend keeps an
idempotency key for 24 hours. Its adapter declares that guarantee and a keyed
provider-account scope; the database persists the resulting absolute safe-until
fence at the first provider boundary. People & invitations offers a retry for a
clear failure and for an ambiguous outcome only while that immutable provider-
specific fence remains open; retries never extend an unresolved fence and reuse
the exact delivery id, provider scope/key, bearer digest, effective
`OPENGENI_EMAIL_FROM`, and frozen safe payload. When the fence closes the state
becomes `reconciliation_required`: inspect Resend/provider history and do not
resend. A retry that fails before provider I/O cannot downgrade an older
unresolved outcome to an ordinary failure. SMTP keeps no idempotency key, so
its adapter declares an unkeyed scope with zero retention: the fence is closed
from the start, an ambiguous SMTP outcome is `reconciliation_required`
immediately, and only a clear refusal is offered again.
The delivery also freezes its setup-link transport at first preparation.
Changing the deployment default later does not change retries. For rolling rows
prepared by an older API, the new API derives both link forms and selects only
the one whose rendered message matches the stored payload digest, then persists
that recovered transport before provider I/O. Once a query transport has been
frozen, pre-0401 replicas cannot retry it: the v1 claim fence rolls back without
leaving a claim or attempt, while a v2 replica remains able to claim and prepare
the exact frozen query payload. Drain those rows or revoke/reissue their
invitations before a pre-0401 API rollback.
After confirming provider state, revoke the old invitation before deliberately
creating a new one if access is still required.

`Delivery not started` is the recoverable crash boundary between the committed
invitation and its first journal claim. Use its `Send invitation` control; the
server resolves the original immutable invite receipt, preserves the creator
binding, and creates the missing journal. Expired pre-provider claims project
as failed/retryable rather than staying pending. Do not insert or update journal
rows manually.
Revoking the invitation is authoritative even if an earlier provider call later
reports success, and revocation closes the active claim/attempt. The database
never stores the setup bearer or rendered email body.

Embedded `ManagedEmailTransport` implementations must declare a bounded sender,
a stable non-secret scope that changes with provider, provider account, or
idempotency policy, and a conservative integer retention in seconds. API
composition validates this metadata before accepting invitations. Changing the
scope while an outcome is unresolved is intentionally refused and requires
operator reconciliation. A transport whose provider keeps no idempotency key
at all, as plain SMTP does, declares `idempotency.unkeyed: true` with zero
retention: an ambiguous send is then never repeated by any ledger. Zero
retention without `unkeyed` means the transport cannot send, and a sign-in
method notice is then left unclaimed for a later provider.

Repository onboarding readiness is proven by the curated `onboarding` CI lane,
which uses a bounded process-local transport and writes only safe screenshots
and summarized JSON evidence. That green result proves application behavior,
the real migration/runtime-role boundary, and provider-neutral delivery
semantics. It does **not** prove that Resend or another external provider is
configured, that staging has received a message, or that production is ready.

Provider and environment acceptance are separate, ordered gates:

1. configure `OPENGENI_RESEND_API_KEY` (or the SMTP relay settings and
   `OPENGENI_SMTP_PASSWORD`), `OPENGENI_EMAIL_FROM`,
   `OPENGENI_PUBLIC_BASE_URL`, and `OPENGENI_BETTER_AUTH_SECRET` through the
   environment's secret authority, never repository files or evidence;
2. in an explicitly authorized non-production environment, send an invitation
   through the configured provider and retain provider-side idempotency plus
   delivery evidence without retaining the setup bearer or rendered body;
3. prove the exact candidate in staging, including signup, verification,
   invitation setup, sign-in/password reset, initial shared grants, revocation,
   readiness, logs, and bounded alerts; and
4. promote or run production acceptance only under the repository's existing
   exact-candidate release authority and a fresh deployment authorization.

A merge, green repository CI run, local Docker result, or provider-free capture
must never be interpreted as authorization to mutate staging or production.

### Canonical organization-tenancy authority activation

Organization-tenancy activation follows the same maintenance shape, one
subsystem at a time. `docs/organization-tenancy.md` owns the boundary itself;
this section owns the operator procedure. A pre-0264, pre-0275, or pre-0303
image must never be started again.

`0611_universal_session_tenancy_activation.sql` makes session tenancy
product-active for every organization and is `-- deployment-mode: rolling`: it
only rewrites routine predicates (no table lock, backfill, or receipt write), so
old and new images run side by side and an image rollback stays an ordinary
deployment decision. Only-me chats default to enabled for every organization
with no `organization_private_session_settings` row; owners and admins can
still turn them off. Activation receipts keep only their legacy-lane meaning
(see [`organization-tenancy.md`](organization-tenancy.md)).

History: the `db:activate-session-tenancy` command (single and
`--all-organizations`), the 0586 fleet marker procedure, and
`OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED` with its startup
interlock are retired; the variable is ignored, so remove it from Helm values
and environments at your convenience.

Connection-backed MCP servers use ordinary native connections. Host-provenance
connection refs and the former host credential callback are retired. Integrating
backends provision connections through the normal connection APIs under the
canonical actor; see [MCP connection cutover](remote-mcp-credentials.md).

Agent configuration (`sessions.agent_config`, migration
`0559_session_agent_config.sql`) is always on; it has no deployment switch.
`agent` is admitted on session create, `PUT .../sessions/:id/agent`, MCP
`session_create`, scheduled-task `agentConfig.agent`, automation templates, and
workspace `settings.sessionAgentDefaults`, and a top-level session that omits
`agent` resolves to the workspace default or `{ capabilities: "all" }`. Sessions
created before 0559 keep their NULL configuration and legacy behavior. See
`packages/contracts/src/agent-config/`.

For Azure managed Blob storage, the artifact generator can consume the
sensitive Terraform output `object_storage_azure_connection_string` into the
private `runtime.env` file. Keep the Terraform output JSON under `.agent/` or
another ignored private path.

Inspect required modes, environment variables, and checks:

```bash
bun run deployment:preflight -- --profile azure-existing-services
```

Run live connectivity probes against the current shell environment and Kubernetes context:

```bash
KUBECONFIG=/path/to/kubeconfig bun run deployment:preflight -- --profile azure-managed --live
```

Run API-level deployment conformance against a reachable Opengeni API:

```bash
bun run deployment:conformance -- --base-url https://opengeni.example.com
```

For deployments with the built-in shared-key boundary enabled, pass the same key
used by the backend. Conformance sends it as `x-opengeni-access-key`, verifies
that client config is secret-free, verifies protected routes reject missing
keys, discovers the workspace through `/v1/access/me`, and then exercises
workspace-scoped API/SSE requests:

```bash
OPENGENI_CONFORMANCE_DEPLOYMENT_ACCESS_KEY="$OPENGENI_ACCESS_KEY" \
  bun run deployment:conformance -- --base-url https://opengeni.example.com
```

For managed deployments, conformance should use an Opengeni product API key for
the test workspace:

```bash
OPENGENI_CONFORMANCE_PRODUCT_TOKEN="$OPENGENI_TEST_WORKSPACE_API_KEY" \
  bun run deployment:conformance -- --base-url https://staging.app.opengeni.ai
```

If the target reports deployment-key auth and no conformance deployment key is
provided, conformance fails instead of treating auth as a skipped check.

Managed SaaS operators should keep their release pipeline, live Stripe account
checks, staging/prod canaries, backup/restore drills, observability evidence,
and private deployment inventory in an operator-controlled private repository or
secret-managed CI system. The open-source repository intentionally provides the
reusable product, chart, Terraform roots, and conformance commands; it does not
ship Cloudgeni-specific operational release gates or live-account scripts.

For private in-cluster Garage behind a local port-forward, keep the presigned URL host intact with curl's connect mapping:

```bash
bun run deployment:conformance -- \
  --base-url http://127.0.0.1:18080 \
  --object-connect-to opengeni-garage:3900:127.0.0.1:19000
```

The object-storage check performs a browser-style `OPTIONS` preflight before
the signed `PUT`. Managed and external buckets must allow direct upload CORS
from `*` because the Opengeni browser SDK is designed to run inside arbitrary
customer products, whose origins are not known to the Opengeni operator. CORS
is transport policy, not upload authorization: the API first authenticates the
workspace request, then returns a short-lived, object-scoped signed URL. The
storage account/container remains private and browser PUTs carry no storage
credentials or cookies beyond that signed URL.

The bucket's CORS rule must also allow the headers each signed upload requires
(`requiredHeaders` in the upload response): `content-type`, and the checksum
metadata header `x-ms-meta-sha256` on Azure Blob Storage and
`x-goog-meta-sha256` on Google Cloud Storage. Allowing `*` covers them. On AWS
S3 and on S3-compatible stores that keep metadata sent in a presigned URL's
query (for example Garage), the checksum stays in the signed URL and uploads
need only `content-type`. Some S3-compatible stores (for example Cloudflare R2
and SeaweedFS) accept that query metadata but don't store it. Each API and
worker process checks its store once, before its first checksummed upload,
with an empty probe object under `.opengeni/probes/presigned-query-metadata/`
that it deletes again, and logs the result. On a store that drops the
metadata it signs the checksum as the `x-amz-meta-sha256` header instead, so
the CORS rule of such a bucket must allow that header too. The storage
credentials need put, get (head) and delete access to `.opengeni/probes/`.
If the probe can't run, uploads use the header and the process logs a warning
and checks again a minute later. A probe object left behind, for example
after a denied delete, is empty and harmless.

API CORS has a separate trust boundary. Public API requests are available from
any browser origin with explicit bearer credentials, so the SDK can be embedded
without per-application origin registration. `OPENGENI_CORS_ALLOW_ORIGIN_REGEX`
is only the allowlist for origins that may send browser cookies cross-origin.
Keep that regex narrow; unlisted origins receive wildcard, non-credentialed
CORS responses and therefore cannot use a managed-login session cookie.
A request without an `Origin` header (servers, command-line clients,
same-origin page loads) is not a cross-origin browser read and receives no CORS
headers at all, only `Vary: Origin` so caches keep the two answers apart. Every
API response carries `X-Content-Type-Options: nosniff`.
Browser and desktop controller requests also admit the configured
`OPENGENI_PUBLIC_BASE_URL` and `OPENGENI_WEB_BASE_URL` origins directly; this
does not grant those origins credentialed cross-origin responses.

A marketing site on another origin of the same site (for example `opengeni.ai`
beside `app.opengeni.ai`) can show a signed-in visitor as signed in through
`GET /v1/auth/display-identity`. It resolves the visitor like
`GET /v1/auth/get-session` on a freshly loaded app tab and returns only `{"signedIn": false}` or
`{"signedIn": true, "name": ..., "image": ...}`, never an email, id or session
data, with `Cache-Control: private, no-store` and `Vary: Origin`. List the
site's exact origins in `OPENGENI_LANDING_ORIGINS` (comma-separated, no
wildcards; empty by default, which disables it). Those origins get credentialed
CORS for that one GET path only; the regex above is unchanged and every other
path answers them like any unlisted origin. The session cookie must reach the
API on that request, so the marketing site must be same-site with the API (a
host-only `SameSite=Lax` cookie is sent on same-site fetches).

The unauthenticated local access mode (`OPENGENI_PRODUCT_ACCESS_MODE=local`)
never answers with wildcard CORS, whatever `OPENGENI_ENVIRONMENT` is: a request
without credentials acts as the local user, so any site could otherwise read
its responses. Only the `OPENGENI_WEB_BASE_URL` and `OPENGENI_PUBLIC_BASE_URL`
origins and the exact origins listed in `OPENGENI_LOCAL_ALLOWED_ORIGINS`
receive CORS responses; `OPENGENI_CORS_ALLOW_ORIGIN_REGEX` does not apply, and
every other origin gets no CORS grant. The stock web app served from the same
origin as the API (as in the Helm examples and the tailnet profile above) needs
none of this. If a browser app calls such a deployment from another origin,
set that origin in `OPENGENI_WEB_BASE_URL` or `OPENGENI_LOCAL_ALLOWED_ORIGINS`.

The local development API (local access mode with the default
`OPENGENI_ENVIRONMENT=local`) also checks requests at a stricter browser
boundary: browser `Origin`s limited to its web origin (by default
`http://127.0.0.1:3000`), its own address, and `OPENGENI_LOCAL_ALLOWED_ORIGINS`,
and `Host` limited to this computer's names and configured addresses. See
[local-development.md](local-development.md#start-the-full-stack). Managed and
configured access modes keep the policy above.

For Azure Blob, the blob-service CORS rule must allow origin `*`, method `PUT`
(plus `GET`, `HEAD`, and `OPTIONS` for the complete file flow), and all request
and exposed headers. S3/GCS equivalents must express the same wildcard-origin
contract. Do not add each embedding application to an origin allowlist.

Files have no Opengeni size limit; only the storage backend's own maximum
applies (5 TiB on S3 and GCS, about 190 TiB on Azure Blob). Above 1 GiB, an
uploader that can send parts (the web app, the SDK, browser downloads and
sandbox file publishing) gets one signed URL per part: S3 multipart upload
parts, or Azure Blob blocks that the API commits. GCS takes one signed `PUT`
up to its maximum. Parts are ordinary `PUT`s, so the CORS rules above already
cover them, and the API completes the upload server-side, so browsers need not
read `ETag`. The API aborts a planned upload when it expires. For S3 and
S3-compatible buckets you manage yourself, also add a lifecycle rule that
aborts incomplete multipart uploads after more than seven days (the longest a
signed upload URL lives), as the AWS Terraform root does; Azure discards
uncommitted blocks on its own after seven days.

On AWS S3 with an IAM policy you manage, the runtime role needs
`s3:ListMultipartUploadParts` (the API checks a part upload's parts before
completing it) and `s3:AbortMultipartUpload` (to discard an unfinished one) on
the bucket's objects, besides `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`
and `s3:ListBucket`. Uploads of one `PUT` use neither: the API records each
upload's plan and calls the part actions only for uploads in parts.

For S3-compatible storage on a split network, keep
`OPENGENI_OBJECT_STORAGE_ENDPOINT` browser-reachable and set
`OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT` to the private address reachable
from the API and workers. Signed URLs retain the public host while authenticated
server-side completion checks and object operations use the internal address.
`OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT` is separate and only describes the
address reachable from agent sandboxes.

Do not treat a successful presign as storage acceptance. Release conformance
must exercise the provider-native `OPTIONS` + signed browser `PUT`, API finalize
(which performs authenticated `HEAD`), signed `GET`, and tenant-negative read.
The worker also registers one global `opengeni-file-upload-reaper` Temporal
Schedule. It retains unfinished uploads until the signed URL expires plus one
hour, claims at most 100 objects per run, retries a crashed/failed delete claim
after ten minutes, and settles the RLS row terminal only after the provider's
idempotent delete succeeds. A healthy rollout therefore needs the same worker
Temporal and object-storage access used by normal uploads; disabling or
skipping storage conformance leaves both upload and orphan cleanup unproven.

The conformance command verifies API health, Prometheus metrics exposure, a real session run, event replay, SSE replay, manual scheduled-task dispatch, and file upload/download unless the corresponding `--skip-observability`, `--skip-agent`, `--skip-scheduled-tasks`, or `--skip-storage` flag is set. Skipped checks are explicit verification gaps, not proof that the skipped subsystem works.

Profile the live API → NATS → Connected Machine → process → reply path with an
existing idle machine-backed session:

```bash
bun run deployment:connected-machine-load -- \
  --base-url https://opengeni.example.com \
  --workspace-id 00000000-0000-0000-0000-000000000000 \
  --session-id 00000000-0000-0000-0000-000000000000 \
  --stages 1,10,25,50,100,200
```

The command runs a harmless marker command, warms every supplied session route,
then applies a concurrency staircase. It reports request throughput, p50/p95/p99
latency, and typed failure counts. Before the first write, it reads one supplied
session to discover the target's `X-OpenGeni-Api-Contract` revision and sends
that revision on every terminal probe; older targets that do not advertise a
contract remain supported. Pass multiple `--session-id` values to spread the
test over several machine-backed sessions. Use
`--deployment-access-key` or `--product-token` only when the deployment enables
that boundary; neither credential is printed.

This test measures the Connected Machine control transport and host command
admission. It does **not** measure model-provider capacity, full agent-turn
memory, or useful development-task throughput. Use
`scripts/operator/turn-density-profile.ts` for isolated turn-worker memory, and
run a smaller representative set of real development tasks before choosing an
active-turn concurrency target. A large number of durable idle sessions is not
equivalent to the same number of simultaneously executing turns.

The density profile uses a scripted model and an in-process first-party MCP
endpoint, so it exercises turn setup without a model-provider key or the
deployment's user-facing access mode. It creates a run-scoped account and
workspace, removes both before exit, and prints one
`OPENGENI_DENSITY_RESULT=...` record for automation.

Run this profile only in a bounded non-serving execution class. A production
read-only forensic fingerprint over 3,823 sessions exited 137 in a 1 GiB serving
API pod; neither that forensic scan nor a density sweep may compete with API or
turn-worker serving memory. The release sweep is the exact
`1/2/4/8/12/16/24/32` density set with three waves. Boundary runs may select a
documented subset with `OPENGENI_DENSITY_SWEEP`, but must retain the artifact's
exact source revision, raw samples, cleanup proof, compaction-shrink proof, and
provider-isolation facts.

Direct file, Git, and synchronous terminal APIs follow a machine-targeted
session's active pointer from the first request. They use API → NATS → enrolled
agent request/reply and do not need a preceding model turn, a turn worker, or a
cloud-sandbox lease.

For Azure Blob-backed deployments, no object host rewrite should be needed because upload/download URLs are public Azure Blob SAS URLs:

```bash
bun run deployment:conformance -- \
  --base-url http://127.0.0.1:18080 \
  --timeout-seconds 180
```

Current profiles:

- `local-compose`: existing Docker Compose development stack.
- `local-kubernetes`: local Kubernetes cluster running the Helm chart with in-cluster dependencies.
- `single-node-kubernetes`: persistent non-HA Kubernetes stack on one machine, using official images and a private edge.
- `kubernetes-external`: Kubernetes workloads connected to existing customer services.
- `azure-managed`: AKS plus Azure-managed substrate where supported, provider-native object storage, and stack-wrapper managed upstream NATS/Temporal charts unless you replace them with existing endpoints.
- `azure-existing-services`: Azure Kubernetes workloads connected to existing Postgres, Temporal, and object storage.
- `aws-managed`: EKS plus AWS-managed substrate where supported, provider-native object storage, and stack-wrapper managed upstream NATS/Temporal charts unless you replace them with existing endpoints.
- `aws-existing-services`: EKS workloads connected to existing Postgres, Temporal, and object storage.
- `gcp-managed`: GKE plus GCP-managed substrate where supported, provider-native object storage, and stack-wrapper managed upstream NATS/Temporal charts unless you replace them with existing endpoints.
- `gcp-existing-services`: GKE workloads connected to existing Postgres, Temporal, and object storage.
- `preview-pr`: operator-managed pull-request preview environment shape.
- `preview-branch`: operator-managed branch preview environment shape.
- `self-contained-kubernetes`: Kubernetes-hosted dependencies for demos or air-gapped evaluation.

## Local Development Stack

`bun run dev` is the primary full local path. `OPENGENI_DEV_BACKEND=auto`
prefers Docker only when its daemon answers a bounded server probe, then falls
back to native PostgreSQL, NATS, Temporal, and Garage processes. Set
`OPENGENI_DEV_BACKEND=docker` or `native` to require one path. The native path
is Linux/WSL2-only (macOS uses Docker), changes a copied Docker sandbox default to the credentials-free
in-process local provider, and preserves explicit remote sandbox providers.
Fresh native storage defaults to Garage, while recorded or legacy MinIO state
retains MinIO. Incompatible provider changes fail before startup; there is no
automatic data migration. `bun run dev:check` checks the selected prerequisites
without starting services. `bun run dev:tools` prints the opt-in, project-local
pinned tool installation plan.

Both infrastructure paths run migrations, import the fingerprinted reviewed
integrations catalog, and start the API, control and turn workers, artifact
materializer, artifact outbox dispatcher, and web. Connected Machines is opt-in
for fresh local configuration; its relay is prepared before application startup
only when `OPENGENI_SANDBOX_SELFHOSTED_ENABLED=true`.
Docker additionally builds the local sandbox image when that sandbox backend is
selected. The two artifact roles receive distinct generated least-privilege
database logins and independently selected health ports (defaults `9465` and
`9466`). Ignored local values, including the resolved infrastructure and
sandbox backends, are written to `.env.runtime`, not `.env`. Set
`OPENGENI_CATALOG_IMPORT_ENABLED=false` to omit the catalog import.

Artifact sidecars parse role-specific settings, not the API/agent runtime's full
configuration. Both retain environment/revision, telemetry and database-schema
settings. The outbox additionally consumes NATS settings (a configured control
user and password must be supplied together); the materializer consumes and
validates object-storage settings. Their dedicated database credentials remain
mandatory and never fall back to the application login. Sharing a ConfigMap that
selects managed access or a remote sandbox does not require sharing API signing,
email or sandbox-provider secrets with either sidecar. API and ordinary worker
authentication and provider validation are unchanged.

Artifact sidecar images use slim Bun runtime stages. Neither ships the
development checkout or npm dependency tree: the outbox needs only its bundled
entrypoint, while the materializer also carries the verified read-only native
runtime and isolated executable. The materializer identity/ABI probe runs in the
final image as the unprivileged runtime user. API/worker image capabilities and
the sidecars' separate database roles, health ports and sandboxing are unchanged.

API and ordinary worker images also use slim final stages. Their builders retain
the full frozen development install; `scripts/assemble-server-runtime.ts` copies
only the process bundle, runtime assets and the exact installed dependency graph
of its external packages (including optional native bindings and required peers).
The worker retains its prebuilt workflows and managed Codemode client; API retains
signed machine installers, the read-only artifact runtime, bundled database
commands with the unchanged SQL ledger, the stock catalog-import command, the
`model-catalog:upsert` command and reviewed catalog/logo assets.
Office/OCR/media, Docker and source-control tools
are unchanged. Temporal retains only its loader-selected native platform binary;
its Rust build tree and foreign binaries are not runtime dependencies. Source
workflow compilation remains available but its compiler is loaded only on demand.
Run the assembled-runtime conformance gate with
`OPENGENI_VERIFY_SERVER_RUNTIME=1 bun test scripts/server-runtime-image.test.ts`
after building/assembling both roles; it executes without monorepo ancestors.

Native dependencies remain running after `Ctrl-C`, matching Compose's warm
restart behavior. `bun run dev:down` stops only the infrastructure recorded for
this worktree. `bun run dev:clean -- --yes` also removes its PostgreSQL/object
storage data and `.env.runtime`. On a mode-0700 sandbox repository mount, the
unprivileged PostgreSQL server stores its exact hashed project cluster under
`/var/tmp/opengeni-native-postgres`; clean removes that directory without
loosening repository permissions.

The script prepares one canonical current-host development artifact bundle only
when its exact source/toolchain fingerprint or native receipt is absent or
stale. On macOS the materializer runs as an explicitly opted-in unsandboxed
development subprocess, restricted to loopback PostgreSQL, object storage, and
HTTP health authority. Its health response advertises
`sandboxEnforced: false`. This mode is rejected under `NODE_ENV=production` and
cannot coexist with `OPENGENI_ARTIFACT_RUNTIME_MANIFEST`. Production artifact
materialization currently requires Linux with enforced `bwrap` + `prlimit`
isolation and fails closed on other hosts. The sandbox starts from an empty
filesystem namespace, mounts only the verified artifact runtime/executable and
system loader libraries, and proves CPU, memory, open-file, process-count, and
per-file-size ceilings before readiness. Helm projects only the selected
`artifactMaterializer` database/object-storage credential keys; it never imports
the shared runtime Secret wholesale.

The API and workers learn that the materializer runs only from
`OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED` (default `false`). Helm sets it from
`artifactMaterializer.enabled` unless `config` already names it, and `bun run dev`
sets it to `true`. While it is false, the `editable_artifact_export` and
`editable_artifact_export_status` tools are removed from the first-party tool
ceiling, Google Drive publication of editable artifacts is unavailable, and
`POST .../editable-artifacts/:artifactId/materializations` returns a
non-retryable 503 instead of queuing a job nothing would drain. The client
configuration reports the same fact as `artifactExport`, and the web console
shows no Download action in an editable artifact when it is `false`.
Collaborative editing is unaffected. A deployment that runs the materializer outside the
chart must set it to `true` explicitly.

PDF export of documents and presentations is a second step on the control
workers: the materializer makes and verifies the DOCX or PPTX, then a control
worker converts that exact file with the LibreOffice already in the worker image.
The API offers `pdf` (in `exportFormats`, the export tool and the REST route) only
when `OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED` is `true` (default `false`).
Helm sets it when both `artifactMaterializer.enabled` and `worker.enabled` are
on, unless `config` already names it, and while it is on gives control workers
the materializer's database credential (`OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_URL`)
for the conversion's own claim and settlement routines. Control workers write
the PDF with the application's object-storage credentials, so those must be able
to write the `editable-artifacts/materializations/` prefix. A control worker
without LibreOffice (a custom `worker.image`), that credential, object storage or
a safe database role logs `artifact_pdf_converter_*` and leaves PDF jobs for
another worker; if no control worker can convert, set the flag to `false`, since
PDF jobs wait until one can. One conversion runs at a time per control worker,
after its memory fits beside the meeting aligner's (the same in-process budget),
in a fresh temporary directory and LibreOffice profile, under `prlimit` (512 MiB
data, 120 s CPU, output size, no core dumps), a 300 s wall timeout, no macros and
no network; sources over 128 MiB, sources referencing anything outside their own
package, and conversions that fail, run out of CPU or time out fail the export at
once. Only infrastructure failures (storage, database, a process killed from
outside) retry, at most ten attempts. The worker image runs `tini` as PID 1 so
LibreOffice's exited helper processes are reaped.

Migration `1858_editable_artifact_pdf_conversion` is `-- deployment-mode:
rolling` (a nullable column, a NOT VALID check validated by `1859`, a guard
trigger, the materializer's claim replaced with one that skips PDF jobs, and a
new conversion claim). Run `db:provision-roles` after it so the materializer
role may call the conversion claim; until then control workers log a failed
claim and PDF jobs wait without using attempts.

For Kubernetes nodes that restrict nested user namespaces or mask `/proc`, the
materializer may require a pod user namespace in addition to its child sandbox:

```yaml
artifactMaterializer:
  hostUsers: false
  securityContext:
    procMount: Unmasked
    appArmorProfile:
      type: Localhost
      localhostProfile: artifact-materializer
```

This is an explicit deployment selection, not a portable default. Verify that
the Kubernetes version, container runtime, node kernel and filesystem support
pod user namespaces. Provision the named enforcing AppArmor profile on every
eligible node before scheduling; it must permit the child sandbox's user,
mount, PID and network namespace setup while preserving sensitive `/proc` and
`/sys` denials. Do not disable AppArmor globally or grant the container host
capabilities. The chart preserves non-root execution, dropped capabilities,
read-only root and `allowPrivilegeEscalation: false`; the overlay above changes
only the listed fields. An unmasked proc mount is rejected unless `hostUsers`
is explicitly `false`. Leaving `hostUsers` null omits the field and retains the
existing cluster default.

User namespaces also separate the pod's host user-ID accounting: the child's
native process limit must not compete with unrelated containers sharing the
same numeric user ID. Treat a successful chart render as configuration proof
only. Before admitting the deployment, run the production launcher probe on
each selected node/runtime combination and prove `sandboxEnforced: true`,
private child networking, read-only child root, writable scratch, unchanged
native limits, and no parent mount authority. Exercise restart and replacement
node scheduling; a missing profile or unsupported user namespace must remain
a startup failure, not trigger an unsandboxed fallback.

When a common host port is already occupied, `bun run dev` auto-selects a nearby
free port and rewrites the in-memory runtime URLs for that run. Set
`OPENGENI_POSTGRES_HOST_PORT`, `OPENGENI_NATS_HOST_PORT`,
`OPENGENI_NATS_MONITOR_HOST_PORT`, `OPENGENI_TEMPORAL_HOST_PORT`,
`OPENGENI_TEMPORAL_UI_HOST_PORT`, `OPENGENI_GARAGE_HOST_PORT`,
`OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT`, or
`OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT` in `.env` if you need fixed local choices.
MinIO uses `OPENGENI_MINIO_HOST_PORT` and
`OPENGENI_MINIO_CONSOLE_HOST_PORT`.

When the turn worker itself runs in a container and controls the host Docker
daemon through its socket, configure
`OPENGENI_DOCKER_WORKSPACE_BASE_DIR` to an absolute host directory and
bind-mount that directory into the worker at the exact same absolute path. The
Agents SDK materializes repositories, resources, and lazy-loaded skills in that
directory before the host daemon bind-mounts each workspace into its sandbox.
Without the shared-path identity, the worker and sandbox see different
filesystems even though Docker accepts the mount.

## Build Images

The production web image serves the built SPA through the repository-owned Bun
server, not Vite's preview server. The build precompresses text assets;
content-hashed `/assets/*` responses are served with immutable one-year caching,
while the HTML shell revalidates. A hashed asset the build lacks is answered
from the previous builds' assets listed in `OPENGENI_WEB_PREVIOUS_ASSET_ROOTS`
(comma-separated, newest first), which the Helm chart fills; see
[Web assets across rollouts](#web-assets-across-rollouts). Every shell response carries
`X-Content-Type-Options: nosniff` and `Referrer-Policy:
strict-origin-when-cross-origin` (the setup-account page keeps its stricter
`no-referrer`).

### Console Content-Security-Policy

Every HTML page the web server serves carries an enforced
`Content-Security-Policy` built in `apps/web/src/csp.ts`. Its fixed part is
`default-src 'self'`; `script-src 'self' 'wasm-unsafe-eval'` plus the sha256
hash of each inline script in the exact bytes served (hashed when the page is
rendered, so they never drift from the build); `object-src 'none'`;
`base-uri 'self'`; `form-action 'self'`; `frame-ancestors 'self'` (Office's
hosts for the Excel add-in pages under `/office/`, which also get
`https://appsforoffice.microsoft.com` and Office's other script hosts);
`img-src`/`media-src 'self' data: blob:`; `font-src 'self' data:`;
`connect-src 'self' blob:` (pdf.js reads downloaded bytes from a blob: URL);
`worker-src`/`child-src 'self' blob:`; and `style-src`/`style-src-elem 'self'`
plus a fresh nonce on every response, with `style-src-attr 'unsafe-inline'`.
Libraries such as the toast, scroll-lock, terminal and diff components create
`<style>` elements at runtime, so a hashed bootstrap script that runs first
reads the response's nonce from a `csp-nonce` meta element and stamps it on
every `<style>` element the page creates. Style attributes (React `style`
props and the attributes the diff and terminal components write into markup)
cannot carry a nonce or hash, so only `style-src-attr` allows them inline;
they cannot load resources or run script. Pages are therefore rendered per
response (the cached page holds a placeholder nonce). No directive ever contains `*` or a bare scheme such as
`https:`. Other responses keep `frame-ancestors 'self'` and
`X-Frame-Options: SAMEORIGIN` (none on `/office/`).

The deployment-specific hosts come from the API's public
`GET /v1/config/content-security`, derived from existing API settings:
the object storage origin of signed URLs, the API origin when it differs from
the console's, the relay and Modal tunnel sockets, Turnstile when the sign-up
challenge is on, PostHog/Reo/GA4 when analytics is configured, Google and
GitHub avatar hosts when those sign-ins are configured, catalog model logo
hosts, `https://github.com` in `form-action` outside platform-managed mode
(the GitHub App manifest form), and the HTML frame host
`https://og.<sites domain>`. The web server reads it from
`OPENGENI_WEB_CONTENT_SECURITY_API_URL` (the Helm chart sets it to the
in-cluster API service when the chart deploys the API), else
`OPENGENI_PUBLIC_BASE_URL`. It waits up to five seconds for the first answer
before serving pages, then refreshes every five minutes; after a failure it
logs one warning, keeps the last policy (or the base policy, which fails
closed) and retries after 1, 2, 4 and then every 10 seconds. No new Helm value
is needed.

Agent-authored HTML (chat visualizations, HTML artifacts and Sites in the
console) does not run under the console policy: it renders in an
opaque-origin sandboxed frame of the HTML frame host page
(`/_og/html-frame`), which the Sites gateway serves on `og.<sites domain>`
(deploy the gateway with or before a web release that uses it) and the web
server serves on the console origin only when there is no Sites domain (its
policy cannot restrict the agent's HTML, so a deployment with a Sites domain
keeps every console page under the strict policy). Both frame hosts may be framed by the console and by Office's
hosts. Images from hosts the policy does not list load through the API's
signed-in image proxy `GET /v1/image-proxy?url=`: public HTTPS images only,
SSRF-checked on every redirect, magic-byte sniffed (SVG is served with
`default-src 'none'; style-src 'unsafe-inline'; sandbox`), size and time
capped, and rate limited. When the API has its own origin the console uses the
absolute proxy URL the API publishes. The Excel add-in signs in with a bearer
token, which an `<img>` cannot send, so it fetches a short-lived signed ticket
from `GET /v1/image-proxy/ticket` and appends it to proxy URLs; tickets are
signed with a key derived from the Better Auth secret (or the delegation or
integration state secret), and without one the ticket route answers 404.
A deployment that allows no requests to hosts it did not configure turns the
proxy off with `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false`; see
[Outbound lookups](#outbound-lookups).

Stock chat visualizations make no third-party browser request: their
stylesheet and helper libraries (Floating UI and Lucide, at versions pinned in
the repository) are inlined into the document the frame host renders, so a
deployment whose users' browsers cannot reach public CDNs still shows tooltips
and icons. HTML an agent writes may itself load a library from a public CDN
(the bundled visualize Skill suggests version-pinned ones and asks the agent to
keep visualizations working without them where practical); where browsers
cannot reach that host, only that resource fails.

The API compresses JSON responses and leaves SSE and other streaming transports
uncompressed.

Set `OPENGENI_WEB_NOINDEX=true` on a deployment search engines should not
index, such as staging: every response the web server sends then carries
`X-Robots-Tag: noindex, nofollow`. It is off by default. Keep `/robots.txt`
crawlable, because a crawler that may not fetch a page never sees its
`noindex` and keeps an already indexed URL. The Helm chart passes the shared
`config` values to the web pod, so `config.OPENGENI_WEB_NOINDEX: "true"` is
enough.

The shell carries a meta description plus Open Graph and Twitter card tags so
shared console links unfurl with the bundled 1200x630 `/og-image.png`. Link
preview crawlers need an absolute image URL, and the static shell cannot know
its own origin, so the web server rewrites root-relative `og:image` and
`twitter:image` URLs against `OPENGENI_WEB_BASE_URL`, or
`OPENGENI_PUBLIC_BASE_URL` when the console and API share an origin. The Helm
chart already hands the web pod the shared config map, so no extra setting is
needed. A split-origin deployment must set `OPENGENI_WEB_BASE_URL` to the
console origin: the `OPENGENI_PUBLIC_BASE_URL` fallback would point the image at
the API host, which does not serve it. Without either value the URL stays
relative: browsers accept it, but
some crawlers then show a preview without an image. The origin is never taken
from request headers. Top-level icon files (`/favicon.ico`, `/favicon.svg`,
`/apple-touch-icon.png`) ship with the shell, and any other missing top-level
file such as `/robots.txt` answers 404 instead of the SPA HTML.

The console's account menu links to product documentation under Help. The API
advertises the link in `/v1/config/client` as `documentationUrl`, defaulting to
the public Opengeni docs at `https://docs.opengeni.ai`. Set
`OPENGENI_DOCUMENTATION_URL` on the API to an absolute http(s) URL for your own
documentation, or to `none` to hide the entry; any other value fails startup.

Web assets, the React demo, and the server bundle compile once on BuildKit's
native build platform. The amd64 and arm64 web images copy those portable
outputs into their respective Bun runtime images without executing target
architecture build steps. Web image publication therefore does not need QEMU.

Build local Opengeni workload images:

```bash
bun run image:build:api
bun run image:build:worker
bun run image:build:web
```

Image builds default to `linux/amd64`, matching the Azure AKS reference node pool. Override with `OPENGENI_IMAGE_PLATFORM` for another target.

Every build of `docker/opengeni.Dockerfile`, `docker/sandbox.Dockerfile` and `docker/desktop.Dockerfile` checks the current state of Debian's archives (and, for the api, worker and artifact-materializer, Docker's), so a build cache never keeps system packages Debian or Docker have since updated. The build daemon itself fetches these files, so it needs HTTPS access to `deb.debian.org` (and `download.docker.com` for the server images), even for a fully cached build; the sandbox and desktop package-plan steps also reach `snapshot.debian.org` (for the pinned Chromium) whenever they re-resolve. A builder without that access (offline, or behind a proxy that only build steps use) can pass `--build-arg OPENGENI_ARCHIVE_STATE=off`; its cached package layers are then reused until something else they depend on changes. Local development and e2e sandbox builds pass it already.

For production Helm releases, pin API, worker, web, and migration images by digest as well as tag. The chart renders images as `repository:tag@sha256:...` when `image.digest` is set, which keeps tags readable while making the deployed artifact immutable.

## Verified public release

Managed production npm packages are reconciled automatically by
`reconcile-production-packages.yml` every five minutes (GitHub scheduling may
delay a run). It reads the healthy production revision and that source's
immutable candidate package list, then dispatches the existing exact-source
`publish-packages.yml` when versions are missing. Publication is independent of
later live acceptance. This is an availability trigger: `/healthz` identifies
the serving API revision, not proof that every rollout replica is ready.
Failed publication retries on subsequent checks;
workflow failures remain visible in Actions. A short deployment-to-publication
gap is intentional; Site builds can fail during that gap. Full official release
publication and acceptance evidence remain separate.

Each `publish-packages.yml` run first admits its source in the read-only "Admit
publication" job (dispatched from `main`, reachable from `production`, no
unconsumed changesets, source CI green, exact package plan for
`expected_packages`), then waits for `package-release` approval. A newer
admitted run whose source contains an older run's source supersedes it
(`scripts/supersede-package-publications.ts`): it cancels older runs whose
publish job is still parked (queued for the lock below or waiting for
approval), and a superseded run that is approved anyway rechecks right before
its first registry write and publishes nothing.

Stable publication never moves npm `latest` back. A source with
`scripts/npm-latest-guard.ts` publishes versions lower than the current
`latest` under the `backfill` dist-tag. Every stable writer
(`publish-packages.yml`, `publish-stable.yml`, `publish-cli.yml`, `release.yml`,
`release-embedded.yml`) holds the shared `npm-stable-latest` concurrency group
(`queue: max`, never cancelling), so reading `latest` and writing tags never
interleave between them, and refuses before publishing an older source without
the guard that would move `latest` back (`publish-cli.yml` refuses a CLI that is
not newer). npm can acknowledge a write minutes before it moves `latest`, so
each writer runs `npm-latest-guard.ts settle` from its own commit, still
holding the group, right before its `latest` check and publishing, and always
after publishing (also when the publish failed part way). It waits while npm
shows a stable version above `latest`, published in the last hour, that no
other dist-tag points at and that was published after the version `backfill`
points at (that backfill's writer held the group and settled first; other tags
such as `canary` vouch for nothing else). After publishing it also waits
for npm to show every version this run may have written; the best-effort CLI
is exempt only when the source recorded that it was never written. It fails
after 10 minutes. npm can keep an accepted write invisible for longer, and it
can still land and move `latest` later, so before approving another stable
publication confirm on npm that the failed run's versions have appeared and
`latest` is right. After
deliberately moving `latest` back within an hour of a publication, tag the
withdrawn version (for example `npm dist-tag add @opengeni/sdk@<version>
withdrawn`), or stable publication waits for it. GitHub
takes the group before environment approval, so a writer
waiting for approval holds back the other stable writers until it is approved
or rejected, or a newer `publish-packages.yml` run supersedes it. Canary
publishing uses its own group. The best-effort unscoped `opengeni` CLI is
published once, before `changeset publish`; an npm E409 for it counts as
published only when npm serves that version with the same tarball integrity.

A re-run keeps its original workflow, and so does a retained controller tag
(`opengeni-release-head-<sha>`). A stable publication run or controller from
before the shared lock neither holds it nor runs the guard: dispatch a new
stable publication instead of re-running one from before it, and do not
approve a release run dispatched from an older controller.

`main` is the daily integration branch and remains GitHub's default branch.

Site authoring installs exact registry versions. Stable builds use their source
SDK/React/Codemode/ogtool manifest versions. Before a canary rollout, publish packages
from the same source using `publish-canary.yml`, then set
`OPENGENI_SITE_PACKAGE_VERSIONS` on the turn workers to the JSON from that run's
`site-package-versions-<sha>` artifact. The publisher runs from protected `main`
and accepts its own commit or a normally merged ancestor with successful exact-source
main CI. For an ancestor, its controller and package source remain separate and
the signed provenance names both; the run's head SHA is not the package source.
Select the source-named artifact from the successful canonical publisher run.
The artifact is uploaded by the run's credential-free `confirm` job once npm serves
every accepted version. npm processes accepted writes asynchronously, sometimes for
close to an hour; if `confirm` fails because a version is still invisible after
its 90-minute window, re-run that failed job. It publishes nothing and completes
the same run.
Environment approval and ordinary image/CI/deployment checks remain mandatory.
Split-source failed receipts use V2 and cannot use the existing V1 receipt-only
reconciliation lane; stop for reviewed recovery rather than relabel or replay them.
The publisher runs its bundled controller on pinned native Node while keeping
package builds on Bun. Retained signed provenance and sanitized diagnostics help
investigate failed writes but are not registry acknowledgements. Never reuse an
unknown version; any explicitly authorized replacement must use a fresh run and
version after diagnosis and review.
See `CONTRIBUTING.md` for the admission and provenance contract. The runtime includes these pins beside
the Sites skill. Never use a mutable dist-tag as the deployment pin. Production
sandbox images do not include Site package archives; the local development
image helper alone enables `OPENGENI_LOCAL_SITE_PACKAGES=true` for unreleased work.

`production` is the official source pointer in this repository; it is not a
live-cluster deploy. Staging is a manual pin of already-baked
`canary-sha-<commit>` images from any `main` SHA
(`.github/workflows/staging-canary-dispatch.yml`). Merging `main` does not
auto-deploy staging. Promote with a GitHub PR base `production` / compare
`main` and **Create a merge commit** (never squash, never GitHub
rebase-and-merge). Hotfix via `hotfix/*` into `production`, then merge
`production` → `main`. Official cuts: dispatch `open-version-pr.yml` on `main`
(or `VERSION_PR_ON_PUSH=true`), merge that Version PR, promote, then
`workflow_dispatch` candidate/acceptance/publication. Official source ancestry
is `origin/production`. The `production` pointer already exists; do not
recreate it and do not force-push.

When first activating workspace default machines and scheduled
`executionTarget: workspace_default`, replace the API and both worker roles
without old/new runtime overlap before accepting those settings. Older binaries
ignore the new placement fields and would use the deployment backend instead.
Migration 0864 itself supports rolling schema compatibility; that does not make
mixed-version placement semantics safe. Existing chats and already accepted
occurrences retain their frozen machine.

Protect `production`: no force-push; merge commits only (disable squash and
rebase-and-merge); required checks `Admit production PR head` and
`Current-base source admission` (skip-success aggregate so promote PRs from
live `main` stay mergeable). Drop `Current-base source admission` from the
`main` ruleset; Version PRs still receive that named check from trusted
`ci.yml` dispatch.

Merging a changesets Version PR only commits package versions and changelogs; it
does not publish packages or release images. It produces the versioned source
required by the manually dispatched `.github/workflows/release-candidate.yml`.
Dispatch it from the retained controller tag (`--ref opengeni-release-head-<controller_sha>`,
created by `retain-release-controller.yml`) and only after the promotion into
`production` has merged. Admission refuses a `lane=release` source that is not
yet in `production` ancestry or still has a pending `.changeset/*.md` within
seconds, using the same rules the candidate job re-checks before it builds, and
its messages name the next step.
Once trusted CI admits the exact Version PR head and its generating `main` base,
later commits on `main` do not invalidate that run. The immutable head, its
single parent, deterministic version tree, automation identity, and retained
controller remain fenced; ordinary protected-branch movement is not a release
freeze. A regenerated Version PR head still supersedes and cancels CI for the
older head.

Ordinary candidate and operator admission bind the **merged associated PR**, not
a later GitHub `APPROVE` or structured PASS body on the exact head:

- the source SHA must be that PR's `merge_commit_sha`;
- reviewed base/head are the provider-retained `pull.base.sha` / `pull.head.sha`;
- GitHub rewrites a merged PR's `pull.base.sha` to the merge-time `main` tip,
  so the reviewed delta starts at the provider compare's merge base (the
  recorded `patchBaseSha`) and must equal the landed delta path for path. When
  that patch base differs from `pull.base.sha`, no exact-head Version CI ran
  against the landed base: admission then also requires a `changeset-release/main`
  PR from the GitHub Actions bot whose head is one commit on the patch base, and
  the landed commit's own complete fully green `push` run, `Full CI` status and
  current-attempt receipts as required for tested descendants below. The
  provider identity fields and review digest still use `pull.base.sha`;
- trees, merge provenance, `opengeni-release-head-<head>` retention, and the
  required main CI jobs remain fail-closed;
- GitHub branch protection may still require a review to merge into `main`;
  that is a merge-time GitHub rule, not a second operator PASS check.

**Tested-descendant candidate admission.** When the merge batcher lands a
Version PR as a singleton true merge and `main` then fast-forwards to a later
fully green tested tip, dispatch `release-candidate.yml` with `source_sha` set
to that released tip and the optional `provenance_sha` set to the exact Version
PR merge. An empty `provenance_sha` (or one equal to `source_sha`) keeps the
exact-source lane above unchanged. The two SHAs stay separate: every Version
proof above (merged associated PR from `changeset-release/main` by the GitHub
Actions bot, reviewed base/head, `merge` or provider-verified moving-main merge
topology, full reviewed delta, release-head retention and exact-head source
admission) runs at `provenance_sha`, while every CI, image and artifact proof
runs at `source_sha` only. `scripts/check-release-pr-automation.mjs` additionally
requires, fail-closed:

- `source_sha` retained by `main` at the initial and terminal reads, with
  `provenance_sha` on its first-parent chain; the controller is either the
  Version PR's reviewed base or a later `main` commit, never `source_sha` itself;
- every intervening first-parent commit is a two-parent merge whose single
  associated PR merged into `main` with `merge_commit_sha` equal to that merge
  and head equal to its second parent; a competing `changeset-release/main` PR,
  a direct commit, a squash or rebase, or a missing association is rejected;
- every merge tree from `provenance_sha` to `source_sha` is recomputed from
  protected `main` history fetched as Git objects only (`git merge-tree
  --write-tree`) and must equal the recorded tree, so conflict resolutions and
  hidden extra deltas are rejected;
- every reviewed Version path keeps its reviewed content at `source_sha`, and no
  pending `.changeset/*.md` exists there;
- the required source CI jobs plus `Verify landed merge content` and
  `Publish fully green main SHA` succeeded in one `push` run on `main` for
  `source_sha`; the newest `Full CI` commit status was created by the GitHub
  Actions bot and targets that run's current attempt; and that run attempt owns
  exactly one unexpired, digest-bearing `full-green-main-<source_sha>` and
  `canary-images-<source_sha>` artifact created after that attempt started.
  Admission downloads each exact artifact ID, verifies its archive digest and
  parses the canonical receipts. Source, workflow, run, attempt, full mode and
  all nine workload image repositories/digests must match; a previous attempt's
  receipt is not accepted even when its run ID or artifact name matches.
  Batch-ready or queue-ready signals are
  not full green, and nothing is borrowed from the Version merge's own CI.

The walk is bounded to 100 intervening merges and 2,000 compared commits. Any
later change to a reviewed Version path fails closed; choose an earlier green
tip. The admission job reports `release_source_sha`, `version_provenance_sha`
and `release_admission_mode`; the candidate receipt schema is unchanged.

A reviewed, green Version PR that lands as a merge commit stays releasable from
its exact head. With an empty `provenance_sha`, `source_sha` may be the bot
Version PR head itself instead of its merge result (`release_admission_mode`
`merge-version-head`). The candidate then builds that head's own tree; the merge
commit is used only to prove how the head landed, never as release content, so
changesets merged to `main` after the Version base cannot reach the candidate.
Admission requires, fail-closed:

- `source_sha` is the second parent of a two-parent merge commit retained by
  `main`, and that merge commit is the `merge_commit_sha` of exactly one merged
  `github-actions[bot]` PR from `changeset-release/main` into `main` whose single
  commit is `source_sha`, directly on its reviewed base; any other PR head,
  including an ordinary feature PR, is rejected;
- the exact-head `Automation PR CI` check on `source_sha` succeeded, and a green
  `workflow_dispatch` CI run on `main` at the Version base binds this PR, head and
  base in its `Report exact-head automation CI` job log, with the admission,
  required source and report jobs green in its latest attempt (the newest bound
  run is recorded; every successful run that binds this head must record a
  successful exact-head completion, and a later failed completion turns the
  exact-head check red and fails admission);
- the source-admission check, retained `opengeni-release-head-<source_sha>`
  evidence and no pending `.changeset/*.md` at `source_sha`.

The controller must descend from `source_sha` on `main`, as on the exact-source
lane. Re-checking this evidence depends on GitHub retaining the job log.

Recover a failed full-main run intended for release with **Re-run all jobs**, not
"Re-run failed jobs": the canary image and full-green receipts must come from the
same selected attempt. A green provider run with stale image receipts is still
ineligible. `latest-green-main.ts` discovers full-CI-green SHAs, not complete
Version-release eligibility; a tip with pending changesets or altered reviewed
Version content is rejected by admission. Prefer the isolated Version merge's own
fully green run or a qualifying descendant, never relax those checks.

Do not recreate admission from a live review list, a review comment, a commit
message, or a local record. The ordinary operator still records identity fields
(`reviewed_base_sha`, `reviewed_head_sha`, PR URL, digest, reviewer login) on
the ledger; those are identity/digest, not a re-fetched GitHub PASS.

GitHub account identity remains authoritative by the provider's positive numeric
account ID plus account type (`User` or `Bot`) wherever merge provenance names
an actor. The provider login is an audit snapshot only; login spelling, case
normalization, or an account rename does not replace that stable identity.

Compute the ledger identity digest with the exact provider-retained PR base SHA
from the pull-request detail (`pull.base.sha`) as `--base`; this is the
reviewed-base identity that the release verifier reconstructs, not the latest
SHA currently at the tip of protected `main`:

```bash
bun scripts/release-review.ts \
  --base <exact-provider-retained-pull.base.sha> \
  --head <exact-reviewed-pr-head-sha> \
  --reviewer <trusted-maintainer-login>

bun scripts/release-review.ts \
  --base <exact-provider-retained-pull.base.sha> \
  --head <exact-reviewed-pr-head-sha> \
  --reviewer <trusted-maintainer-login> \
  --digest
```

Regenerate the digest when the candidate head or its provider-retained
`pull.base.sha` (the verifier's exact accepted reviewed-base identity) changes.
Ordinary protected
`main` movement is not itself a candidate update and must not trigger a source
merge/rebase. Separately, let the merge authority refresh latest-current-main
mergeability and material-compatibility evidence on the same candidate head;
that evidence is not `reviewedBaseSha` and does not require replacing the
identity digest or mutating the candidate. Do not merge or rebase `main` into the source branch solely to refresh
evidence.

GitHub check lookup is ref-sensitive: a checked head can become undiscoverable
after its source branch is deleted or rewritten even though the check itself
ran successfully. Release-capable heads are therefore retained before merge at
the immutable lightweight tag
`opengeni-release-head-<exact-reviewed-head-sha>`. Trusted Version-PR CI creates
that tag before it creates the exact-head check runs. For a non-Version PR that
will be used directly as a release source, dispatch
`.github/workflows/seal-release-head.yml` from exact current `main` with the PR
number and exact base/head SHAs before merging. The base-owned workflow reruns
the complete source-admission verifier, requires the existing successful
exact-head admission check, then creates or verifies the tag idempotently. It
also publishes a prerelease named `Retained Opengeni release head <sha>` for
that exact tag. Repository-level immutable releases must be enabled: the
provider response must identify the GitHub Actions bot as author and report the
published prerelease as `immutable: true`, or sealing fails closed. GitHub then
locks the tag and emits its native release attestation.

If a seal fails before merge or is interrupted and the reviewed PR has since
merged, dispatch the same workflow from current `main` with `merged_source_sha`
set to the exact accepted PR merge source. Before its first mutation, recovery
reconstructs the complete historical base-to-head tree/file admission, proves
the original PR base/head/merge and tree, proves the merged source's ancestry
into current `main`, and reads the retained tag/release as one paired state. It
accepts either an unchanged GitHub Actions-owned immutable pair or a pair that
is still completely absent through the pre-mutation fence. In the absent case,
there must also be no pre-existing retention check; recovery then creates the
exact tag and immutable prerelease before restoring checks. A partial pair,
preclaimed check, non-404 provider read error, identity drift, or evidence
movement fails before mutation. A create conflict or provider error is never
normalized or followed by takeover of the competing state. Recovery pins the
first provider read's PR-author numeric ID/account type and exact head
branch/repository across its pre-mutation and terminal reads; it supports both
Version and explicitly sealed non-Version release PRs without substituting a
hard-coded author or branch. Successful replay reuses the exact immutable pair
and always upserts one deterministic historical source-admission receipt before
restoring retention. Original pull-request workflow checks are historical
evidence only: a normal draft-to-ready lifecycle may leave more than one, while
the deterministic recovery receipt remains unique and authoritative.

Before the first seal, a repository administrator must enable the provider
feature with the API version that introduced its management endpoint:

```bash
gh api \
  --method PUT \
  --header "Accept: application/vnd.github+json" \
  --header "X-GitHub-Api-Version: 2026-03-10" \
  repos/Cloudgeni-ai/opengeni/immutable-releases
gh api \
  --header "Accept: application/vnd.github+json" \
  --header "X-GitHub-Api-Version: 2026-03-10" \
  repos/Cloudgeni-ai/opengeni/immutable-releases \
  --jq '.enabled'
```

The verification command must print `true`. Enablement affects releases created
after it is switched on, so a mutable failed bootstrap release cannot be
promoted into evidence; push and seal a fresh exact head instead. Treat that
first fresh seal as an activation test: use a low-risk documentation-only PR,
then re-read its exact tag, immutable prerelease, native attestation, and
provider-owned retention check before relying on the mechanism for release
source.

Once the complete tag/immutable-release/PR identity has been re-read without
drift, the workflow idempotently publishes a successful
`Release-head retention` check on the exact head with external identity
`opengeni:release-automation:release-head-retention:v2:pr:<number>:head:<sha>:release-sha256:<digest>`.
The digest binds the publicly readable immutable release identity. An
anonymous downstream operator can therefore re-read the exact tag and release,
require `immutable: true`, and reconstruct the check identity without receiving
a cross-repository credential. Consumers may additionally verify GitHub's
cryptographically signed release attestation with `gh release verify`.
Its byte contract is SHA-256 over newline-free UTF-8 `JSON.stringify` of this
object with the top-level keys sorted in ascending ASCII order:

```json
{
  "authorId": 41898282,
  "authorLogin": "github-actions[bot]",
  "authorType": "Bot",
  "draft": false,
  "id": 123,
  "immutable": true,
  "name": "Retained Opengeni release head <sha>",
  "prerelease": true,
  "publishedAt": "2026-07-27T02:00:00.000Z",
  "tagName": "opengeni-release-head-<sha>",
  "url": "https://github.com/Cloudgeni-ai/opengeni/releases/tag/opengeni-release-head-<sha>"
}
```

`id` is the live positive release ID and `publishedAt` is the provider
`published_at` value normalized through `new Date(value).toISOString()`. If an
existing release differs from this identity after a retention check exists,
sealing fails rather than creating a second proof; publish and seal a fresh
exact head. Do not rebase an unchanged candidate solely because `main` moved.
The live immutable-release author is authenticated by numeric account ID and
account type. `authorLogin` remains the canonical contract snapshot shown above
so existing v2 retention-check digests and release manifests remain
byte-compatible when GitHub normalizes or renames the same bot login; no schema
or evidence migration is required. A different author ID or account type still
fails closed.
Trusted Version-PR admission publishes the same check. This gives downstream
release operators a provider-owned proof of immutable source retention without
requiring a credential that crosses repository boundaries. A tag and immutable
prerelease are retention evidence, not a GitHub review PASS. Later source,
candidate, and acceptance gates remain mandatory. A missing, moved,
indirect, mutable, non-provider-authored, or post-hoc substitute outside the
fenced merged-source recovery above fails release provenance. Retained-head
prereleases and their tags intentionally accumulate for the lifetime of their
release evidence; never include them in routine release or tag cleanup.

Release admission derives the merge outcome exclusively from GitHub records; a
workflow caller cannot assert a merge method. The exact current `main` SHA is
fenced before and after admission, must be associated with exactly one merged
PR, and must retain the PR's provider-recorded base, head, merge SHA, actors,
commit count, and exact reviewed-head tree. A matching GitHub `merged` timeline
event must independently bind the source commit, merge actor, and merge time;
association and topology alone do not admit a direct fast-forward push.
Supported provider-derived outcomes are:

- an exact two-parent merge commit with parents `[reviewed base, reviewed head]`;
- an exact one-commit squash on the reviewed base when the PR had multiple
  commits;
- an exact linear multi-commit rebase from the reviewed base with the same
  provider commit count as the PR; and
- a one-commit squash/rebase equivalence class when both the PR and rewritten
  result contain one commit.

GitHub does not retain a distinct manual UI method field for that final
one-commit case. Admission therefore records the truthful equivalence class
rather than guessing from mutable commit text or accepting caller metadata.
Both possible operations have the same admitted security identity: one exact PR,
base, head, reviewed tree, source tree, and provider merge SHA. Any nonlinear or
discontinuous range fails closed.

The exact reviewed head must still resolve directly from its canonical
`opengeni-release-head-<sha>` tag and have one successful GitHub Actions
`Current-base source admission` check. Version PRs receive that named check
from trusted `ci.yml` dispatch. The `source-admission.yml` workflow is
hotfix-into-production only; its required-check name stays on a skip-success
report job so promote PRs from live `main` remain mergeable. GitHub loads a
`pull_request_target` workflow from protected default-branch `main`, even when
the PR base is `production`. That controller therefore validates its real
default-branch workflow identity, reads the production base SHA from the exact
pull-request event, fetches and hash-pins the verifier from that immutable event
base, and invokes it with an explicit base-owned workflow context. The check
admits the immutable provider event head against
the PR's provider merge-base tree; it does not require the event base to equal
continuously moving `main`. The base-owned helper SHA must remain in protected
`production` ancestry for hotfix admission, and the provider base/head/repository,
direct tree manifest, file projection, helper digest, read-only permissions,
and terminal head identity remain fail-closed. The merge authority separately performs the fresh latest-main
conflict, canonical patch-equivalence, protected-path, generated/migration,
identity/manifest, security, and evidence checks immediately before merge.

Land a Version PR with the `queue-ready` label; keep auto-merge off for Version
PRs. First require the exact-head trusted full CI, `PR CI` (which
`open-version-pr.yml` dispatches on the exact head), current-base source
admission and release-head retention evidence described above. Also run the
full relevant VM tests, obtain independent review, and post the genuine exact-head
evidence comment; bot-created PRs have no exemption.
The existing workflows create/update and validate Version PRs, but do not merge
them automatically or fabricate that comment. The batcher tests it in a batch of
its own and lands it as a merge commit; observe the actual landed merge SHA. A
regenerated head invalidates the earlier VM/review evidence and requires a fresh
admission. The batcher rereads the head before landing and checks the landed
tree; a late newer head must never be described as tested. The release consumer
separately verifies full main CI at the released tip, not just the batch result.

The exact source must separately have one successful GitHub Actions result for
each required candidate check:
`Typecheck and unit tests`, `Deployment artifacts`, and `Workload image
builds`. Missing, moved, indirect, duplicated, failed, wrong-head, or
foreign-app evidence is rejected. Check history is read with `filter=all`, and
every accepted record must bind the exact commit and the official GitHub
Actions app identity (`github-actions`, app ID `15368`). This admission
metadata does not alter the reproducible schema-v2 candidate receipt or any
chart, manifest, SBOM, provenance, or workload digest.

That workflow requires the exact current `main` source SHA, an immutable
`opengeni-release-head-<sha>` controller equal to the Version PR's trusted base,
and no pending changesets. Trusted Version CI retains that base before its
candidate checks can succeed. Dispatch the
workflow from that retained controller tag and pass the release source only as
data. The complete job graph, reusable admission gate, and local publication
actions therefore come from reviewed controller bytes. Every job that checks
out or executes candidate source depends on the read-only gate, which
reconstructs the provider-owned merge, merged-source identity, retention, and
required-check evidence. When GitHub squashes the immutable reviewed head after
protected `main` advances, the gate accepts only a single-parent source whose
complete parent-to-source Git-tree delta is byte-for-byte identical to the
reviewed base-to-head delta and whose integration parent retains that reviewed
base as an ancestor. An overlapping, truncated, extra, missing, or otherwise
unproved composition fails before candidate source runs or candidate bytes
exist. Acceptance, embedded
distribution, and final publication all require that same controller SHA and
revalidate its direct tag, immutable provider release, and successful admission
job before trusting the candidate artifact.
It derives every unpublished publishable workspace package directly from the
exact checkout and npm registry, so a caller-maintained list cannot omit a
package. It builds API, worker, web, relay, and stock headless-sandbox images
under fresh run-and-attempt-scoped candidate tags. Migrations explicitly reuse
the API manifest. The official BOM does **not** include `opengeni-desktop`.
Modal Computer/Browser need `docker/desktop.Dockerfile` (Xvfb/XFCE/Chrome/browserd).
Its browser controller must match the server revision, so protected main CI
builds it with the other canary images, pushes
`ghcr.io/cloudgeni-ai/opengeni-desktop:canary-sha-<source-sha>`, verifies the
tag resolves anonymously, and records the digest as `images.desktop` in the
`canary-images-<source-sha>` receipt. A deployment that takes its images from
that receipt should set Helm `desktop.imageRef` to
`ghcr.io/cloudgeni-ai/opengeni-desktop@<images.desktop.digest>` in the same change.
Packaged charts do this themselves: `scripts/package-release-chart.ts` requires
`--desktop-image-ref` and writes it into the packaged `values.yaml` as the default
`desktop.imageRef`. The release candidate builds `docker/desktop.Dockerfile` from
the release source as `opengeni-desktop:<candidate tag>` next to the BOM images,
proves anonymous pull, and fails unless the packaged chart pins exactly that
digest. The canary chart pins the `canary-sha-<source-sha>` desktop image from
main CI and fails when that SHA has none. So a published chart's default desktop
box is always built from the chart's own source.
`.github/workflows/publish-desktop-image.yml` is dispatch-only. It publishes
`opengenipublicneuacr.azurecr.io/opengeni-desktop:preview-<source-sha>` through
the `public-release` OIDC identity, verifies the tag's immutable digest and
source label after registry logout, pulls anonymously, and runs the installed
artifact runtime doctor while rejecting `.unavailable`. Use it to refresh the
source fallback pin below, which only unpackaged checkouts and runs without the
chart use. The workflow retains publication evidence.
Dispatch builds the selected ref's exact SHA; dispatch merged main deliberately.
Publication does not update deployment pins or rotate existing sandboxes. Opengeni defaults to
a public, digest-pinned desktop image in both runtime config and Helm; the
source `values.yaml` pin and `DEFAULT_MODAL_IMAGE_REF` must stay equal. Override
Helm `desktop.imageRef` only with another compatible digest
(`registry/opengeni-desktop@sha256:…`). The chart fails closed when
`OPENGENI_SANDBOX_BACKEND=modal` and `OPENGENI_SANDBOX_DESKTOP_ENABLED=true`
without a valid digest pin. Do not point Modal at official `opengeni-sandbox`.
A pin change applies to **new** sandbox creates;
rotate or reap the warm lease before an existing session can use the new box.
Protected main CI uses the separate `canary-sha-<source>` namespace for its
SHA-configured images and records that tag in the canary receipt. The
release-owned `sha-<source>` namespace therefore remains available for the
accepted product-version manifests even when the two build configurations
produce different digests from the same source tree. Every protected-main
canary and release-candidate workload image carries
`org.opencontainers.image.revision=<exact source SHA>` and the repository's
`org.opencontainers.image.source` label; inspect those labels together with the
immutable digest when diagnosing a deployed image.
Each attempt refuses pre-existing run-scoped tags and builds the complete image
set from scratch, except the images it promotes as described next. A retry
receives a different tag, so an interrupted attempt's
partial registry state can never be mistaken for the next attempt's output.

**Promoted main CI images (lane=release).** With the repository variable
`RELEASE_REUSE_MAIN_CI_IMAGES=true`, a lane=release candidate reuses the
`canary-sha-<source_sha>` digests of the sandbox, relay and desktop images
instead of rebuilding them. The API, worker, web and artifact images bake the
release version and are always rebuilt, as is every image of a hotfix. An image
is reused only when the source's `ci.yml` builds it with the same content
inputs (Dockerfile, context, platforms, build arguments, labels) as the
controller's `release-candidate.yml`, compared when the candidate plans, and
GitHub build provenance signed by `.github/workflows/ci.yml`
for a `push` to `refs/heads/main` at exactly `source_sha`, on a GitHub-hosted
runner, in this repository (pinned by its numeric id), names that image and
digest (`gh attestation verify` plus a re-check of every certificate field), and
the index has the candidate's platforms. Main CI's `Attest reusable canary
images` job creates that provenance; nothing waits on it and its failure never
fails main CI. Any doubt about an image (no canary, no or mismatched provenance,
other platforms, a different build recipe, a lookup error or a failed promotion
attestation) rebuilds that image as before. The candidate
publishes `release-candidate-reuse.json` (`kind: main-ci-promotion`: each
promoted digest with its build recipe and verified provenance bundle) with its
release, attests it from its own run, and still proves anonymous pull of every
digest. One difference from a rebuild: main CI builds read the main-branch
GitHub Actions layer cache, which any workflow running on `main` can write,
while a rebuilt candidate starts from an empty cache. The recipe comparison
catches drift between the two workflows; it is not a security boundary (the
reviewed source controls the Dockerfiles either way). Rollback:
unset `RELEASE_REUSE_MAIN_CI_IMAGES` (or set it to anything but `true`) and every
image is rebuilt; reverting the change that added it does the same. See
`scripts/release/plan-main-image-reuse.ts`.

Before acceptance, the same workflow packages the Helm chart twice through the
deterministic release packager, requires byte-for-byte equality, and freezes the
resulting `.tgz` and SHA-256 in the candidate Actions artifact. It does **not**
occupy the official OCI version yet. The immutable GitHub release tag
`opengeni-candidate-<full-source-sha>` retains `release-candidate.json`, its
SHA-256 sidecar, and the chart assets. Retries that fail before this immutable
boundary rebuild under a fresh attempt tag and regenerate the same deterministic
chart bytes; once the candidate release exists, the workflow refuses to rerun
because its producer run-attempt binding is itself immutable. Release admission
must use the original successful candidate run ID instead of trying to rewrite
that release.

The public OCI location is a release authority, not a hard-coded provider.
`OPENGENI_RELEASE_OCI_PREFIX` is a registry host plus an optional repository
namespace (default `ghcr.io/cloudgeni-ai`). `OPENGENI_RELEASE_REGISTRY_AUTH`
selects either built-in `github` auth for that default host or `azure-oidc` for
an Azure Container Registry. The Azure mode accepts only an `*.azurecr.io`
host, uses the environment-scoped `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, and
`AZURE_SUBSCRIPTION_ID` variables, pins the Azure actions and CLI version, and
mints a short-lived data-plane token; no registry password is stored.
Federated credentials must bind the exact `public-release`,
`embedded-release`, and `production-release` GitHub environments, and the
workload identity must have the narrow push role on the selected registry.

Whichever registry is selected must permit anonymous pulls. Candidate creation
logs out before it writes a receipt and proves all eight image digests through
the unauthenticated path. Embedded and final promotion repeat that proof for
the published image aliases and chart bytes. A private or inconsistently
configured registry therefore fails closed before becoming distribution
authority. The candidate receipt records the full image repository names, and
every later workflow verifies them against the same source-controlled prefix.
Each official workload image is one OCI index containing both `linux/amd64`
and `linux/arm64`; candidate creation builds both variants before freezing the
index digest, so downstream hosts select their native architecture without
building Opengeni locally.

For the default GHCR location, the owning organization must allow public
package creation and each existing `opengeni-*` container package must be made
public once in its package settings. GitHub does not expose package visibility
as a REST mutation, so release workflows must not attempt to change it. The
manual `verify-public-container-packages.yml` audit and the candidate,
embedded, and final anonymous-pull gates verify the resulting configuration.

Self-hosted embedding consumers have a narrower distribution boundary:
`.github/workflows/release-embedded.yml` publishes only an exact versioned
source that already has an immutable candidate receipt from the canonical
candidate workflow. It is dispatched from the same retained controller tag and
executes registry authentication, receipt validation, package closure checks,
manifest reconciliation, and BOM construction from that controller checkout;
the versioned source remains data. Candidate provenance and receipt bytes are
verified before installing that source's dependencies or allowing any source
lifecycle script to run. Its dispatcher supplies the trusted candidate run ID, not a
caller-selected receipt URL or digest. The workflow re-runs the public package
gates, verifies npm `gitHead` and integrity, publishes or reconciles the exact
candidate chart, promotes the receipt's unchanged manifests to version and
full-source-SHA tags, and writes one source-bound package/image/chart BOM. It
also retains the candidate's verified amd64/arm64 native artifact-runtime inputs
as `opengeni-artifact-runtime-<full-source-sha>.tgz` with a portable SHA-256
sidecar. Source builders can therefore reproduce API, worker, materializer, and
sandbox images after the short-lived Actions artifact expires without weakening
the runtime integrity chain or rebuilding foreign-architecture binaries.
It deliberately does not create or update `latest`, and its immutable distribution
receipt makes no hosted Workbench, staging, production, or canary claim.

An application-only embedded release additionally supplies the exact source SHA
and successful run ID of the canonical `publish-packages.yml` workflow whose
owned, unexpired `package-publication-verified-*` artifact defines the package
overlay. Opengeni verifies that run and provider artifact digest, requires the
run to have executed from `main`, retains the exact controller branch and SHA in
the new provenance evidence, and proves that controller SHA remains an ancestor
of current `main` before any release mutation. The package source SHA remains a
separate identity. Opengeni then requires the receipt to cover the exact
publishable package-name closure and re-reads every recorded version from npm to
match its immutable `gitHead` and SHA-512 integrity before using the receipt's
complete BOM. It publishes zero npm packages in this mode. This permits reviewed
application/chart/image bytes to pair with a newer coherent package publication
without floating to registry `latest`, inventing source ownership, or attempting
to publish superseded package versions.

After staging and production have consumed those exact
digests and chart bytes, the protected operator-controlled
`.github/workflows/release-acceptance.yml` workflow produces the sanitized
schema-v2 acceptance bundle. Its `production-acceptance` environment is the
canonical acceptance boundary. Dispatch it from the same retained controller
tag as the candidate: the accepted source is checked out only as data, while
the workflow graph, provenance verifiers, and bundle assembler are executed
from the exact controller bytes. That environment pins the operator repository
and canonical workflow path and holds a narrow artifact-read credential. A
dispatcher supplies only the operator run ID: Opengeni requires a successful
`workflow_dispatch` run from the configured operator `main`, proves that run's
head remains on `main`, resolves exactly one unexpired source-SHA-named artifact
and its provider digest, and accepts only the two expected sanitized files.
Opengeni then replaces all operator-supplied candidate/public-producer authority
with its independently verified candidate and current acceptance-run metadata
before validating every schema-v2 row. A 72-hour production soak row is
optional evidence, not a publish gate; when present it is still bound to the
same source tree, exact chart bytes, and complete API/migration/worker/web/relay/
sandbox digest map as candidate, staging, and production. Acceptance requires
the accepted source to remain an ancestor of current `production`, but does not
require it to remain the current tip: compatible reviewed work can continue to
merge to `main` during an official train without freezing daily integration or
invalidating an otherwise unchanged proven train. No
dispatcher can select an evidence URL, hash, repository, workflow path, or
artifact name.

Cloud-hosted operators must keep the corresponding private release ledger
equally exact: staging and production use the candidate artifacts with
`rebuild:false`; every required role is deployed; stale Helm, hotfix, and source
metadata is truthfully rewritten or cleared; and any rollback target is bound to
its source, tree, chart, and image digests and independently known safe. These
provider inventory details remain in operator-controlled evidence rather than
the sanitized public bundle, but they are mandatory dependencies of acceptance.

Public release is then an explicit dispatch of `.github/workflows/release.yml`
from the same retained controller tag. The accepted source SHA remains an
explicit input and checkout, never workflow authority. Evidence admission accepts the
candidate and acceptance **run IDs**, not caller-controlled URLs, hashes,
workflow paths, or repository identities. The provenance verifier queries the
GitHub API and requires the canonical repository/workflow, a completed
successful `workflow_dispatch` run from the exact retained controller tag,
exact source commit/tree SHA and run attempt, the controller's direct immutable
tag/release, the candidate run's one successful admission job, and one owned unexpired Actions
artifact with its provider digest and expected artifact name. URLs and archive
digests are derived only after those checks. This final read-only admission
requires the accepted source to remain reachable from `main`, but deliberately
does not require it to remain the newest `main` commit after a staging soak.
The
exact package set is carried from the immutable candidate receipt and
re-derived from registry state immediately before publication; the dispatch
caller cannot add or omit packages. An explicit zero-gap confirmation is still required. The product
release identity comes from the exact SemVer `version`/`appVersion` pair
committed in `deploy/helm/opengeni/Chart.yaml`; it is independent of whichever
npm packages changed. The selected dispatch ref and workflow graph must identify
the exact retained controller, while `source_sha`, the source checkout, and a
commit reachable from `main` must identify the same release-data revision.
Candidate admission rejects a product version already occupied by any official
image or chart. A final-release retry permits only aliases that already resolve
to the exact accepted digest.

The dispatch downloads the validated candidate and acceptance artifacts,
verifies their provider ZIP digests and retained sidecars, rejects any changed,
missing, or extra image role, requires migration to equal API, requires the
candidate/staging/production chart version and packaged-byte hash to match, and
validates every machine-readable contract row
before re-running the package typecheck, builds, SDK parity test, and publish
closure guard. Before touching npm it rejects any unlisted unpublished package,
rejects local version drift or an occupied version from another git source, and
retains a pre-publication plan. Afterward it requires every expected registry
entry to bind the accepted source through `gitHead` and a SHA-512 integrity value
before release image aliases can be promoted. That reconciliation also makes an
interrupted post-publication run safely resumable. The final
`verified-release-receipt-<sha>` binds the source, trusted producer provenance,
candidate/acceptance artifact identities, accepted chart bytes, registry identities,
and complete publishable package inventory. The final job is protected by the
`production-release` environment, compares any existing immutable BOM before
mutating version, full-SHA, or `latest` aliases, then verifies every alias and
the anonymous OCI chart pull against the accepted bytes. The final job publishes
or reconciles that exact accepted archive under the official chart version,
records its resulting OCI manifest digest in the BOM, and never rebuilds an
image or repackages the chart after acceptance.

The workflow emits `release-bom-<sha>` containing one deterministic
`release-bom.json`: exact
source SHA, release version, every publishable package version plus npm `gitHead`
and SHA-512 integrity, every release image's immutable SHA-256 digest, and the
official chart reference/version, OCI manifest digest, exact `.tgz` byte hash,
and artifact name. Hosts should consume this BOM as one unit and reject missing,
extra, mutable-tag-only, or version-mismatched components. The same bytes and a
SHA-256 sidecar are published once on the immutable GitHub release tag
`opengeni-release-<full-source-sha>`; a retry compares the existing public assets
byte for byte and fails instead of overwriting them. No moving BOM alias is
created. Ordinary pushes to `main` can open/update the Version PR but cannot
publish.

The stock sandbox remains a separate workload image. The embedded public release
binds its exact native artifact-runtime inputs to the same source SHA. Verify and
extract that release asset so it creates `.release/artifact-runtime`, then build
all source images only with that bundle:

```bash
sha256sum --check "opengeni-artifact-runtime-${SOURCE_SHA}.tgz.sha256"
tar -xzf "opengeni-artifact-runtime-${SOURCE_SHA}.tgz" -C .release

docker build \
  --build-arg OPENGENI_SERVER_VERSION="${SOURCE_SHA:0:12}" \
  -f docker/opengeni.Dockerfile \
  --target api \
  -t opengeni-api:local-"${SOURCE_SHA:0:12}" \
  .

docker build \
  --build-arg OPENGENI_SOURCE_SHA="$SOURCE_SHA" \
  -f docker/sandbox.Dockerfile \
  -t opengeni-sandbox:local-"${SOURCE_SHA:0:12}" \
  .

docker build \
  --build-arg OPENGENI_SOURCE_SHA="$SOURCE_SHA" \
  -f docker/desktop.Dockerfile \
  -t opengeni-desktop:local-"${SOURCE_SHA:0:12}" \
  .
```

A builder without HTTPS access to Debian's archives adds `--build-arg OPENGENI_ARCHIVE_STATE=off` to these builds (see [Build Images](#build-images)).

Set `OPENGENI_SANDBOX_ARTIFACT_RUNTIME_ENABLED=true` only with a digest-pinned
stock image that actually contains `/opt/opengeni/artifact-runtime/installation.json`.
That is `docker/sandbox.Dockerfile` for Docker and `docker/desktop.Dockerfile` for
Modal Computer/Browser. Do not enable the flag on a desktop digest published
before the kernel was installed, and do not point Modal at headless
`opengeni-sandbox` to obtain the kernel.
Production Docker/Modal references must be digest-pinned; sandbox environment, mutable,
self-hosted, and mismatched images fail closed. The worker runs the absolute
runtime doctor inside the actual box before the model starts. `bun run dev`
automatically caches an exact clean-HEAD CI runtime when available, source-tags
the local image, and otherwise leaves only standalone sandbox-local Office file
operations disabled unless `OPENGENI_REQUIRE_SANDBOX_ARTIFACT_RUNTIME=1`
requests a hard failure. Collaborative artifact skills are independent: the
worker admits them from the exact frozen first-party tool catalog.

The Connected Machine stream relay is a separate deployed component built from
the `agent/` Cargo workspace. It is only needed when Connected Machines are
enabled (see [Connected Machines](#connected-machines)):

```bash
docker build -f agent/crates/opengeni-relay/Dockerfile -t opengeni-relay agent
```

For production Helm releases that enable Connected Machines, pin the
`opengeni-relay` image by digest as well as tag, the same way API, worker, web,
and migration images are pinned.

### Verifying release images and the chart

Release images and the official chart carry GitHub artifact attestations:
SLSA build provenance signed keylessly through Sigstore with the release
workflow's short-lived GitHub OIDC identity. No long-lived signing key exists.
Each attestation is bound to an exact digest and is stored both in GitHub's
attestation store and as an OCI referrer next to the artifact in the registry.

Only versions published by `release.yml` or `release-embedded.yml` (those with
a `release-bom.json`) are attested by the release workflows. Canary charts
and `canary-sha-*` images are not, apart from the main CI provenance on the
sandbox, relay and desktop canaries that a release may promote. Releases built before attestation was added carry none, and a hotfix
can still reuse an image built by such an earlier candidate: verify every
digest in the BOM, and treat one without an attestation as unverified.

| Artifact | Digest source | Signing workflow |
| --- | --- | --- |
| The BOM images (`opengeni-api`, `-worker`, `-web`, `-relay`, `-sandbox`, `-artifact-materializer`, `-artifact-outbox-dispatcher`, and `-app-runtime` when the release ships it; migrations reuse the API image) | `images[].digest` in `release-bom.json` | `.github/workflows/release-candidate.yml`, or `.github/workflows/ci.yml` for a promoted main CI image |
| `opengeni-desktop` (the chart's default `desktop.imageRef`) | the digest in the packaged chart's `values.yaml` | `.github/workflows/release-candidate.yml`, or `.github/workflows/ci.yml` when promoted |
| Helm chart `charts/opengeni/opengeni` | `chart.manifestDigest` in `release-bom.json` | `.github/workflows/release.yml` or `.github/workflows/release-embedded.yml` |

Images are attested by the candidate run that built them, before its receipt
exists; release publication promotes those same digests and attests only the
chart, whose OCI manifest is created by the final release job. A hotfix that
reuses an image by digest keeps the attestation of the earlier candidate run
that built it, if that run attested it. A sandbox, relay or desktop image
promoted from main CI (see "Promoted main CI images" above) keeps the
provenance main CI signed: certificate identity
`https://github.com/Cloudgeni-ai/opengeni/.github/workflows/ci.yml@refs/heads/main`,
stored in GitHub's attestation store only (not as an OCI referrer). The
release's `release-candidate-reuse.json`, attested by the candidate run, lists
each promoted digest. Every release signing workflow runs from an
`opengeni-release-head-<40-hex controller SHA>` tag, so the certificate identity
is `https://github.com/Cloudgeni-ai/opengeni/<workflow path>@refs/tags/opengeni-release-head-<sha>`
and the issuer is `https://token.actions.githubusercontent.com`. Attestations
describe how and from which source an artifact was built. They are not
`cosign sign` signatures, so `cosign verify` finds nothing; use the commands
below.

Verify with the GitHub CLI (fetches the attestation from GitHub; needs
`gh auth login`):

```bash
gh attestation verify \
  oci://ghcr.io/cloudgeni-ai/opengeni-api@sha256:<digest> \
  --repo Cloudgeni-ai/opengeni \
  --signer-workflow Cloudgeni-ai/opengeni/.github/workflows/release-candidate.yml

gh attestation verify \
  oci://ghcr.io/cloudgeni-ai/charts/opengeni/opengeni@sha256:<chart.manifestDigest> \
  --repo Cloudgeni-ai/opengeni \
  --cert-identity-regex '^https://github\.com/Cloudgeni-ai/opengeni/\.github/workflows/release(-embedded)?\.yml@refs/tags/opengeni-release-head-[0-9a-f]{40}$'
```

Or with cosign, which reads the attestation from the registry's OCI referrers.
Use cosign 2.6 or later. On 2.6.x add `--new-bundle-format` after
`verify-attestation`; cosign 3.1 and later detect the bundle format
themselves and do not need it:

```bash
cosign verify-attestation \
  --type https://slsa.dev/provenance/v1 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Cloudgeni-ai/opengeni/\.github/workflows/release-candidate\.yml@refs/tags/opengeni-release-head-[0-9a-f]{40}$' \
  ghcr.io/cloudgeni-ai/opengeni-api@sha256:<digest>
```

For the chart, use the chart reference and the `release(-embedded)?\.yml`
identity shown above. A promoted main CI image has no attestation in the
registry, so verify it with
`gh attestation verify ... --signer-workflow Cloudgeni-ai/opengeni/.github/workflows/ci.yml`
instead. Always pin the signer workflow or identity: `--owner`
alone accepts an attestation from any workflow in the organization, including
ones that attest other images.

The commit recorded in the provenance is the controller commit the release
workflow ran from (the `<sha>` in the certificate's
`opengeni-release-head-<sha>` ref), not the source commit that was built. To
tie an image to its source, use the BOM's source SHA and the image's
`org.opencontainers.image.revision` label.

After mirroring into a private registry, such as Azure Container Registry,
verify the mirrored reference by the same digest. Copy with a tool that keeps
the manifest digest (`az acr import`, `oras cp`, `crane copy`, or
`regctl image copy`); `docker pull`/`docker push` of a multi-platform image
pushes a different manifest and the attestation no longer matches.

- `gh attestation verify oci://<registry>.azurecr.io/opengeni-api@sha256:<digest> --repo Cloudgeni-ai/opengeni --signer-workflow Cloudgeni-ai/opengeni/.github/workflows/release-candidate.yml`
  reads the digest from the mirror and the attestation from GitHub, so the
  mirror needs no attestation copy.
- To verify from the mirror alone, copy the referrers too (for example
  `oras cp -r ghcr.io/cloudgeni-ai/opengeni-api@sha256:<digest> <registry>.azurecr.io/opengeni-api:<version>`),
  then run `cosign verify-attestation` against the mirror, or
  `gh attestation verify ... --bundle-from-oci`. Confirm that the attestation
  arrived with `oras discover <registry>.azurecr.io/opengeni-api@sha256:<digest>`.
- Without access to GitHub at verification time, save the bundle beforehand
  with `gh attestation download oci://ghcr.io/cloudgeni-ai/opengeni-api@sha256:<digest> --owner Cloudgeni-ai`
  and the Sigstore root with `gh attestation trusted-root > trusted_root.jsonl`,
  then pass `--bundle <file> --custom-trusted-root trusted_root.jsonl`.

Admission controllers that verify Sigstore keyless attestations can enforce the
same issuer and certificate identity at deploy time.

## Helm

For chart changes that need testing before a stable distribution release, manually
dispatch `publish-canary-chart.yml` from protected `main`, supplying that exact
40-character `source_sha`. It publishes only a run-scoped prerelease chart and
retains the source SHA, archive hash and verified OCI digest in its receipt.
It does not publish packages or images, qualify runtime behavior, deploy a cluster,
or move stable tags. Consumers must separately select and verify immutable runtime
images and package compatibility. Use the returned chart version and digest;
do not infer successful publication from the source merge or a workflow dispatch.

Released Opengeni charts are published as public OCI artifacts. The immutable
release BOM is authoritative for the chart reference and manifest digest. For
release installs, use that `chart.reference` and pin the chart version
explicitly; the release pipeline packages the chart with `appVersion` set to
the same Opengeni version, and the default image tags resolve to that
appVersion:

```bash
OPENGENI_VERSION="<published-version>"
OPENGENI_CHART_OCI="<release-bom chart.reference>"

helm upgrade --install opengeni "$OPENGENI_CHART_OCI" \
  --namespace opengeni \
  --create-namespace \
  --version "$OPENGENI_VERSION" \
  --set secret.existingSecret=opengeni-runtime
```

The packaged chart sets `config.OPENGENI_DEPLOYMENT_REVISION` to the release's
source commit, which its web image bakes in. Leave it as packaged. If the
server reports any other revision, such as the Opengeni version, every open tab
reloads once after each deploy. For images you build yourself, set it to the
value you passed as the web image's `OPENGENI_DEPLOYMENT_REVISION` build
argument.

The database migration Job is a post-install hook: it needs the chart's
ServiceAccount and, with in-cluster dependencies, a running Postgres. A first
install with `--wait` therefore waits for API and worker pods that can't become
ready before the schema exists, and times out. Install the first revision
without the application, then upgrade normally; the pre-upgrade Job migrates
before any application pod starts, and later upgrades can use `--wait`:

```bash
helm upgrade --install opengeni "$OPENGENI_CHART_OCI" \
  --namespace opengeni --create-namespace --version "$OPENGENI_VERSION" \
  --set secret.existingSecret=opengeni-runtime \
  --set api.enabled=false --set worker.enabled=false --set web.enabled=false \
  --set relay.enabled=false --set artifactMaterializer.enabled=false \
  --set artifactOutboxDispatcher.enabled=false --set terraformMcp.enabled=false \
  --set migrations.enabled=false
helm upgrade opengeni "$OPENGENI_CHART_OCI" \
  --namespace opengeni --version "$OPENGENI_VERSION" \
  --set secret.existingSecret=opengeni-runtime --wait --timeout 15m
```

Leaving `--wait` off the first install also works: the Job runs right after
the resources are created, and the pods become ready once it finishes (they
may restart until then). The deployment plans from `bun run deployment:stack`
always bootstrap a new release in these two phases.

Every migration declares `-- deployment-mode: rolling` or
`-- deployment-mode: maintenance`. Rolling migrations apply while the previous
release keeps serving; a maintenance migration needs every API, control and
turn worker database login drained first. Rolling is the default: new
maintenance migrations must state a `-- maintenance-justification:`, and
incompatible changes are split into expand/contract steps across releases
([migrations-expand-contract.md](migrations-expand-contract.md)). Before an upgrade, run the
read-only plan from the new release's API image against the live database to
decide whether the rollout needs a drain:

```bash
bun run db:migrate-plan
# { "pending": [{ "name": "0703_….sql", "deploymentMode": "rolling" }], "requiresDrain": false }
```

It takes no lock and writes nothing. When `requiresDrain` is `false`, let the
normal pre-upgrade migration hook and surge rollout run without scaling the
runtime to zero; drain only when it is `true`.

Use the repo checkout chart path only for development, chart edits, local
rendering, or smoke tests against locally built images. `deploy/helm/opengeni`
keeps the canonical product release identity in the exact SemVer
`version`/`appVersion` pair in `Chart.yaml`; bump both together before producing
a candidate for a new product release, even when no npm package changed. If you
install from a clone instead of the OCI chart, set `api.image.tag`,
`worker.image.tag`, `web.image.tag`, `migrations.image.tag`, and, when enabled,
`relay.image.tag` to the image tag you intend to run.

Render the development chart path with an existing secret:

```bash
helm template opengeni deploy/helm/opengeni \
  --namespace opengeni \
  --set global.imageRegistry=REGISTRY.example.com \
  --set secret.existingSecret=opengeni-runtime
```

For production NATS, use an existing endpoint or the official NATS chart and pass the resulting URL through `nats.url` or `OPENGENI_NATS_URL`. The chart-owned NATS template is only a disposable fixture for local and smoke verification:

```bash
helm template opengeni deploy/helm/opengeni \
  --namespace opengeni \
  --set nats.enabled=true \
  --set secret.existingSecret=opengeni-runtime
```

For a self-contained Kubernetes smoke deployment, enable the optional dependency primitives:

```bash
helm template opengeni deploy/helm/opengeni \
  --namespace opengeni \
  --set postgres.enabled=true \
  --set temporal.enabled=true \
  --set nats.enabled=true \
  --set garage.enabled=true \
  --set secret.existingSecret=opengeni-runtime
```

For local Kubernetes parity testing, build local images and install the same chart into the local cluster:

```bash
docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target api -t opengeni-api:local-k8s .
docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target worker -t opengeni-worker:local-k8s .
docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target web -t opengeni-web:local-k8s .
kind load docker-image opengeni-api:local-k8s opengeni-worker:local-k8s opengeni-web:local-k8s --name "${KIND_CLUSTER_NAME:-opengeni-local}"

export OPENGENI_ACCESS_KEY="${OPENGENI_ACCESS_KEY:?set OPENGENI_ACCESS_KEY for local shared-key auth}"
kubectl create namespace opengeni-local --dry-run=client -o yaml | kubectl apply -f -
kubectl -n opengeni-local create secret generic opengeni-runtime-local-k8s \
  --from-literal=OPENGENI_ACCESS_KEY="$OPENGENI_ACCESS_KEY" \
  --dry-run=client -o yaml | kubectl apply -f -

helm upgrade --install opengeni-local deploy/helm/opengeni \
  --namespace opengeni-local \
  --values deploy/helm/opengeni/values.local-kubernetes.example.yaml
```

Then run conformance through port-forwards:

```bash
kubectl -n opengeni-local port-forward svc/opengeni-local-api 28080:8000
kubectl -n opengeni-local port-forward svc/opengeni-local-garage 29000:3900

OPENGENI_CONFORMANCE_ACCESS_KEY="$OPENGENI_ACCESS_KEY" \
  bun run deployment:conformance -- \
  --base-url http://127.0.0.1:28080 \
  --object-connect-to opengeni-local-garage:3900:127.0.0.1:29000
```

The chart defaults API, web, relay, control-worker and turn-worker deployments to surge rolling updates (`maxSurge: 1`, `maxUnavailable: 0`). API, web and relay pods drain for `preStopDrainSeconds` before SIGTERM; turn pods may take up to their termination grace to finish in-flight turns. One-node smoke clusters without spare capacity can select zero-surge updates (`maxSurge: 0`, `maxUnavailable: 1`), as the local Kubernetes and preview examples do.

Removing a pod from the Service endpoints does not move connections clients already hold in a keep-alive pool, so the API keeps serving them through the preStop sleep and drains them on SIGTERM: it stops listening, closes idle keep-alive connections, marks every later response `Connection: close`, ends live event streams and closes WebSockets with 1001 (their clients resume on another replica), and lets in-flight requests finish. Requests still running when `OPENGENI_API_SHUTDOWN_GRACE_MS` less a 10-second exit margin has passed are closed, and the process then closes its database, NATS and Temporal clients and exits within that grace. The chart renders the variable as `api.terminationGracePeriodSeconds` less `api.preStopDrainSeconds` (20000 by default); without it the API assumes 30000. A deployment outside the chart should set it the same way.

### Web assets across rollouts

The console loads route code and stylesheets lazily from content-hashed
`/assets/*` files, and each web build has its own names. Without help, two
kinds of tab fail to load them during and after a web rollout:

- A tab opened before the rollout keeps asking for the previous build's names
  after every pod runs the new build.
- During the rollout, old and new pods serve behind one Service and
  ingress-nginx balances each request separately, so a page from one build can
  ask a pod of the other build for a name it does not have.

The chart covers both directions. `web.previousAssets` (on by default, at most
`maxImages: 2`) gives each web pod one init container per previous web image.
It runs that image's Bun with a short copy script (old images may have no
shell) and copies its `assets` and `office/assets` directories into a
pod-local emptyDir. The server answers an asset it lacks
from those copies, newest build first, with the usual cache headers. HTML is
never served from them and a missing asset is still a 404. `helm upgrade`
finds the previous images with a `lookup` of the live web Deployment: its
current image followed by the images it already carried, which the chart
records in the Deployment annotation `opengeni.ai/previous-web-images`. The
list is de-duplicated and never contains the image being deployed. A
config-only upgrade keeps the chain, and a `helm upgrade` to an older image
keeps the newer build's assets. `helm rollback` does not render again: it
re-applies the earlier revision's stored manifest, including that revision's
chain, so tabs already on the newer build lose its assets and rely on the
reload described below.

Still roll back with `helm rollback`, not with a `helm upgrade` to the older
tag. The chart's database job is a `post-install,pre-upgrade` hook, so
`helm rollback` doesn't run it, while the upgrade, or a deployment tool that
applies the older tag as one, runs the older release's job against the newer
database. A job that logs `Existing Opengeni permissions were kept` did no harm. Jobs of
releases without that message replace the newer release's permissions with their
own. That can leave both releases failing their startup permission checks, and
gives the application role functions the newer release withholds. Those releases
can't be fixed afterwards; if one of their jobs has run, run the newest
release's upgrade job to restore its permissions. `helm rollback` doesn't undo
database changes either: use it only to return to the release just
before, and only when the notes for the newer release don't rule it out.
Otherwise fix forward or restore the backup from before the upgrade
([self-hosting guide](self-hosting.md#roll-back)).

Offline renders (`helm template`, client dry runs) cannot look up, so they
carry nothing and render the web Deployment exactly as before unless
`web.previousAssets.images` lists the previous image references explicitly; a
non-empty list replaces the lookup. A pipeline that renders and applies can
either render with `helm template --dry-run=server` (Helm 3.13 or later, with
permission to read Deployments in the namespace), so the lookup works, or
build the list from the live Deployment:

```bash
web=$(kubectl -n <namespace> get deployment <release>-web -o json)
previous=$(printf '%s' "$web" | jq -r '[(.spec.template.spec.containers[]
  | select(.name == "web") | .image)] + ((.metadata.annotations["opengeni.ai/previous-web-images"]
  // "") | split(",")) | map(select(. != "")) | join(",")')
helm template ... --set-string "web.previousAssets.images={$previous}"
```

The chart still de-duplicates the list, drops the image being deployed and
caps it at `maxImages`.

Carried images stay in the web Deployment for its lifetime, not only for the
rollout: every new web pod pulls them before it starts, including pods created
by autoscaling, evictions, node drains and node-pool replacement. A carried
image the registry no longer serves leaves those pods in
`Init:ImagePullBackOff`, which can take web down once the running pods are
replaced. Keep at least the last `maxImages` deployed web images in the
registry, or set `maxImages: 0` to turn carrying off. The copy script itself
always exits 0 (a missing dist copies nothing), but a pull failure, an image
without Bun or an init container killed for memory still fails the pod. The
init containers run one after another with the web container's resources and
security context, so a new pod starts later by up to `maxImages` pulls and
copies. They also work with a read-only root filesystem. An optional
`sizeLimit` bounds the emptyDir, which counts toward the node's ephemeral
storage; only the three asset directories are ever copied.

`ingress.webAssetsIngress` (on by default) adds a second Ingress,
`<release>-web-assets`, for the same hashed asset paths. It renders only when
the ingress class (`ingress.className`, or the legacy
`kubernetes.io/ingress.class` annotation) contains `nginx`; set
`requireNginxClassName: false` for an ingress-nginx controller with another
class name. It sets
`nginx.ingress.kubernetes.io/proxy-next-upstream: "error timeout http_404"` and
`proxy-next-upstream-tries` (`nextUpstreamTries`, default 3), so ingress-nginx
retries a 404 on another web pod. The default round-robin balancer can pick the
same pod again for a retry
([ingress-nginx issue 11852](https://github.com/kubernetes/ingress-nginx/issues/11852)),
so the asset Ingress also sets `nginx.ingress.kubernetes.io/load-balance: ewma`,
whose balancer skips endpoints the request already tried until none is left.
ingress-nginx keeps one balancer per Service port for every Ingress that routes
to it, so the asset Ingress routes to its own `<release>-web-assets` Service,
which selects the same web pods; the primary Ingress keeps its balancer. Keep
`nextUpstreamTries` above the most web pods of one build that can serve at once
(replicas, or the autoscaler maximum): a page of the new build may first try
every old pod. An asset that no pod has costs up to `nextUpstreamTries`
upstream requests before the 404. Setting `upstream-hash-by` or a load-balance
annotation in `webAssetsIngress.annotations` replaces this behaviour.

The asset Ingress covers only hosts and asset paths whose longest matching
primary route (`Prefix` or `ImplementationSpecific`) already goes to the web
service; entries for the same host are judged together, as ingress-nginx merges
them. Hosts served only by `ingress.publicIngress`, and regex routes, get no
asset Ingress. It uses the primary class and TLS and copies the primary
annotations as rendered by the chart, including edge auth. It leaves out
cert-manager issuance and external-dns annotations, so that the primary Ingress
alone owns each certificate and DNS name, and `canary*`, `rewrite-target`,
`app-root`, `server-snippet` and `server-alias`, which would change or
duplicate what the asset paths do today. Annotations added to the primary
Ingress after rendering (for example by a post-renderer) are not copied.
`webAssetsIngress.annotations` are applied last. Other paths keep their primary
routing. ingress-nginx metrics and logs label asset requests with the
`<release>-web-assets` Ingress.

The first upgrade that ships this replaces pods without it. The new pods carry
the live pre-upgrade image, so tabs on the old build keep working after the
rollout. A page served by a new pod that asks an old pod for a new asset has
that 404 retried on another pod. The console's one-time automatic reload on a
failed chunk load (`apps/web/src/lib/vite-preload-recovery.ts`) remains the last
resort. For example, it still applies when only one pod is serving, when a
retry lands on the same pod, after a `helm rollback`, or when every carried
build is older than the tab's build.

The in-cluster Postgres, Temporal, NATS, and Garage/MinIO templates are disposable conformance fixtures for local Kubernetes, CI, and smoke verification. They are not lightweight production alternatives or the production distribution of those systems. Production operators should use managed services, existing customer endpoints, or official upstream charts/operators, and provider-native object storage through the runtime secret.

The in-cluster Postgres runs PostgreSQL 18 (`pgvector/pgvector:pg18-bookworm`). An
init container checks the data directory's major version before the server
starts. A directory from an older major (for example one created by an earlier
chart that defaulted to PostgreSQL 17) does not start until you choose:

- keep the old major: set `postgres.image.tag` back to that major's image
  (for example `pg17`), or
- upgrade in place: take a backup, plan a short outage, and set
  `postgres.majorUpgrade.enabled=true` with `postgres.majorUpgrade.fromImage` at
  the old major on the same OS release (the default is
  `pgvector/pgvector:pg17`). The init container runs `pg_upgrade --link`, keeps
  the old directory as `pgdata.pre-upgrade-from-<major>` and then starts
  PostgreSQL 18. Until the new server has started once, rolling back is
  restoring that directory and the old image; after that, restore from backup.
  Before Helm touches the StatefulSet, a pre-upgrade hook Job rehearses the
  upgrade: it copies the running server's schema (no rows) into a scratch
  cluster of the old major and runs PostgreSQL 18's `pg_upgrade --check`
  against it. If the check fails, the release fails while the old server keeps
  serving, and the Job's log names the objects to change. Allow its time in the
  Helm timeout (`postgres.majorUpgrade.preflight.activeDeadlineSeconds`).
  Every extension library the old databases use must exist in the new image
  (drop unused extensions whose library is missing first). Afterwards run
  `vacuumdb --all --analyze-in-stages --missing-stats-only`, then
  `vacuumdb --all --analyze-only`, and `ALTER EXTENSION ... UPDATE` for each
  extension, turn `majorUpgrade.enabled` off again, and delete the retained
  directory once you have verified the new cluster.

Production self-hosted platform dependencies should use mature upstream projects rather than Opengeni-owned replicas of those systems:

- NATS: official NATS Helm chart, or an existing managed/customer NATS endpoint.
- Temporal: Temporal Cloud, an existing customer endpoint, or the official Temporal Helm chart connected to external persistence.
- Postgres: managed cloud Postgres, an existing customer database, or a production PostgreSQL operator such as CloudNativePG.
- Secrets: External Secrets Operator with Azure Key Vault, AWS Secrets Manager, GCP Secret Manager, Vault, or an equivalent store.
- TLS: cert-manager, cloud load balancer certificate integration, or an existing ingress/TLS stack.
- Observability: OpenTelemetry Collector/Operator plus Prometheus Operator-compatible resources, exported to a self-hosted LGTM-compatible stack or a managed cloud backend.

The Opengeni Helm chart owns Opengeni API, web, worker, migrations, optional Terraform Registry MCP docs service, and integration resources such as `ServiceMonitor`, `PrometheusRule`, `ExternalSecret`, and workload NetworkPolicies. It must not become a replacement chart for NATS, Temporal, Postgres, cert-manager, or the observability platform.

The stack wrapper may install upstream charts as a convenience layer. That
keeps lifecycle commands visible and reversible without making those charts
Opengeni chart dependencies.

### Shared Prometheus and Grafana distribution

`deploy/observability` is the optional public observability wrapper. It pins
`kube-prometheus-stack` exactly, provisions persistent Prometheus,
Alertmanager, and Grafana defaults, and renders the canonical dashboard
ConfigMaps directly from `deploy/observability/dashboards`. The dashboard JSON
therefore has one source for self-hosted and managed installations; environment
overlays add ingress, credentials, alert receivers, remote-write targets, and
environment-only rules without copying the canonical boards.

Print the ordered install plan with:

```bash
bun run deployment:observability -- --profile single-node
```

The wrapper plan installs only the monitoring platform; it never reconciles
Opengeni workloads and never runs application hooks. After it is ready, include
`deploy/observability/opengeni.values.example.yaml` in the next ordinary
application release using that release's exact chart version and complete
authoritative values. The application chart deliberately renders
`ServiceMonitor` and `PrometheusRule` only after the Prometheus Operator CRDs
exist. Both the wrapper's Prometheus selectors and the application integration
resources use
`opengeni.ai/monitoring=enabled`; the same label is required on the application
and observability namespaces, limiting cross-namespace discovery. Grafana reads
dashboard ConfigMaps only in the wrapper namespace through
`grafana_dashboard=1` and the `grafana_folder` annotation; its dashboard sidecar
does not watch Secrets or every namespace.

The default profile is a persistent, non-HA single-node stack. The committed
production example increases retention, storage, and resources and requires an
existing Grafana administrator Secret, but it is not a substitute for an
environment-specific storage, backup, HA, ingress, and alert-routing review.
Clusters that already run a compatible monitoring platform can set
`kube-prometheus-stack.enabled=false` and consume only the canonical dashboard
ConfigMaps and application integration labels.

After installation, run the live receipt:

```bash
bun run deployment:observability-verify -- \
  --namespace observability \
  --release opengeni-observability \
  --app-namespace opengeni
```

The receipt binds dashboard bytes to their hashes and source revision, checks
the application monitoring resources, confirms required rules through the live
Prometheus API, requires healthy discovered targets for every Opengeni
`ServiceMonitor`, and verifies Grafana health plus the dashboard provisioner
files. Existing Kubernetes monitoring platforms can pass explicit Prometheus
and Grafana URLs plus the Grafana pod selector, sidecar container, namespace,
and dashboard directory. `--skip-live-apis` is only an object-level diagnostic
and leaves an explicit consumption gap. Full values, security, capacity,
existing-platform, upgrade, and uninstall guidance lives in
`deploy/observability/README.md`.

For managed cloud profiles, the generated stack plan includes:

- upstream NATS from `https://nats-io.github.io/k8s/helm/charts`, release
  `opengeni-nats` in namespace `opengeni-platform`, one server (to run three,
  apply `deploy/stacks/official-nats.ha.values.yaml` yourself, see
  [Clustered NATS](#clustered-nats));
- upstream Temporal from `https://go.temporal.io/helm-charts`, release
  `opengeni-temporal` in namespace `opengeni-platform`;
- `deploy/stacks/opengeni-platform-networkpolicies.yaml`, which keeps those
  ClusterIP services limited to Opengeni API/worker pods when the cluster CNI
  enforces Kubernetes `NetworkPolicy`;
- runtime endpoints wired as `nats://opengeni-nats.opengeni-platform.svc.cluster.local:4222`
  and `opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233`.

Temporal still needs durable persistence. The committed example upstream
Temporal values file at
`deploy/stacks/official-temporal-postgres.values.example.yaml` documents the
shape, but stack runs should generate a private values file under
`.agent/generated/` instead of editing the example:

```bash
TEMPORAL_POSTGRES_HOST="$(terraform -chdir=deploy/terraform/gcp output -raw postgres_host)" \
  bun run deployment:temporal-values -- \
  --out .agent/generated/official-temporal-postgres.values.yaml
```

The generator writes no database password. By default it uses the managed
Postgres admin user `opengeni` and asks the upstream Temporal schema jobs to
create/manage the `temporal` and `temporal_visibility` databases. Create a
Kubernetes Secret named `opengeni-temporal-postgres` in `opengeni-platform`
with that user's password. Keep that database server and secret outside the
Opengeni app chart lifecycle.
Use `TEMPORAL_POSTGRES_CONNECT_ADDR=host:port` instead of
`TEMPORAL_POSTGRES_HOST` when the provider-specific connection endpoint already
includes a port or needs a proxy-local address.

Some managed PostgreSQL services require encrypted connections. For AWS RDS,
the managed stack wrapper downloads the AWS RDS global CA bundle into
`.agent/generated/<profile>/`, creates a private `opengeni-postgres-ca`
ConfigMap in `opengeni-platform`, and generates Temporal SQL TLS settings with:

```bash
TEMPORAL_POSTGRES_TLS_ENABLED=true
TEMPORAL_POSTGRES_TLS_CA_FILE=/etc/opengeni/postgres-ca/ca.pem
TEMPORAL_POSTGRES_TLS_CA_CONFIG_MAP_NAME=opengeni-postgres-ca
```

Use an encrypted Opengeni application database URL for the same service, for
example `OPENGENI_DATABASE_URL=postgres://.../opengeni?sslmode=require` for AWS
RDS. If a different provider or customer database requires a custom CA, mount
that CA through a private ConfigMap/Secret before running
`bun run deployment:temporal-values`. That database-to-Temporal-server TLS is
separate from the Opengeni-to-Temporal client settings below.

Every Opengeni database connection, including the managed sign-in (Better
Auth) pool, reads `sslmode` as libpq does: `require` (and `prefer`) encrypts
without verifying the server certificate, so it works on RDS without a CA;
`verify-full` also verifies the certificate and host name against the
authorities Bun trusts. Use `sslmode=require` with the Helm chart. `verify-full`
against a private authority such as the RDS CA bundle needs that bundle in
`NODE_EXTRA_CA_CERTS` of every pod that connects, and the chart's migration and
catalog-import Jobs take no extra mounts. Do not put `sslrootcert` in the URL:
the application pools would send it to the server as a setting.

Budget PostgreSQL connections across processes, not just current activity:
each API has a runtime pool (`OPENGENI_API_DATABASE_POOL_MAX`, default 32), a
separate managed-auth pool (maximum 10), one readiness connection and up to 5
connections that keep and record GitHub App webhook deliveries in the
background; each worker has a runtime pool (`OPENGENI_WORKER_DATABASE_POOL_MAX`,
default 10) plus one readiness connection. Web and relay do not open SQL pools.
Include each deployment's independent surge, old terminating pods that are
still draining, Temporal's per-service default and visibility pools, one-shot
migration/provisioning jobs, catalog import (default pool 10), and operator
connections. Subtract PostgreSQL's reserved slots from `max_connections`.
With [the unanswered query check](#counting-queries-that-get-no-answer) on, add
one more connection per API and worker process.
Pools are lazy; observed idle/active counts are not the rollout upper bound.
Set server capacity against that budget and measured backend memory rather
than shrinking application pools to fit an accidental server default.

Budget PostgreSQL memory per connection too. Each backend keeps its catalog
cache and the plans of every statement it has prepared until its connection
closes, and an idle connection keeps all of it. Replaying the 908 distinct
statements a staging deployment ran, on the migrated schema as the FORCE-RLS
runtime role, one backend grew from about 2 MB to:

| Statements run                       | Prepared statements off | On (default for direct URLs) |
| ------------------------------------ | ----------------------- | ---------------------------- |
| Each once                            | 45 MB                   | 126 MB                       |
| Each six times (generic plans cached) | 50 MB                   | 223 MB                       |

Prepared statements save a round trip and a re-plan per query, and cost about
80 MB, up to 170 MB, more per backend that has run everything; a superuser
bypasses row-level security and measures far less (72 and 94 MB), so measure
as the runtime role. Most backends run only part of the set. Size the server so
that `max_connections` × per-backend memory fits beside `shared_buffers` and the
operating system: a 32 GiB server with 8 GiB of `shared_buffers` has roughly
20 GiB for backends, about 400 backends at 50 MB but about 90 at 220 MB. To
estimate per-backend memory for your own workload, divide the server's used
memory minus its idle baseline by the connection count.

A turn runs the same statements every time, so a turn worker's backends grow
fast and then level off. How fast depends on the work. In a run of 760 similar
turns on one worker, whose connections were never replaced, the worker prepared
290 different statements in the first 30 turns and four more after that. Its ten
busiest backends grew like this (at 100 turns an hour):

| Connection age                       | 10 min | 30 min | 1 h | 2 h | 4 h | 7 h |
| ------------------------------------ | -----: | -----: | --: | --: | --: | --: |
| Memory per backend, mean MB          |     60 |     78 |  94 | 102 | 106 | 110 |
| Planning per turn, ms of its queries |    480 |    225 | 160 |  95 | 115 |  50 |

A busy deployment with mixed work gets there much sooner: turn worker connections
older than four minutes held 104 to 108 MB on average, and API connections 109 to
116 MB within 90 seconds of a start. Budget at least 140 MB for each connection
that stays open, and use the 223 MB above as the bound.

A rollout needs the most. Old and new pods run side by side until the old turn
workers have finished their turns, so two sets of connections are open at once.
In one rollout of that deployment PostgreSQL's private memory reached 16.6 GB
with 275 connections, and the available memory of the server, which also runs the
pods, fell by about 11 GB. Leave room for that before you raise the lifetime.

The application pools (API runtime, worker, readiness and editable-artifact
service pools) bound how long a backend can accumulate. The API's managed-auth
pool keeps its own fixed settings.

- `OPENGENI_DATABASE_POOL_IDLE_TIMEOUT_SECONDS` (default 30) closes idle
  connections, so the backend count follows actual concurrency. A longer
  timeout saves bursty work a reconnect (tens of milliseconds) but keeps every
  idle backend's memory: at five minutes, staging's backends averaged about
  65 MB and its 32 GiB server ran out of memory at about 340 connections.
- `OPENGENI_DATABASE_POOL_MAX_LIFETIME_SECONDS` (default 600) bounds each
  connection's age in every application pool. Each connection slot draws its
  lifetime once from the top quarter below the bound (450-600 s by default) and
  keeps it for the life of the process, so pools opened together do not
  reconnect together. A pool reuses its most recently idle connection first, so
  a busy one never reaches the idle timeout; the lifetime stops it collecting
  new statements and generic plans. A replacement plans every statement again,
  up to six times each before PostgreSQL keeps the plan. For a turn worker that
  is the larger part of a turn's database time: with four hours (14400) a turn
  reached its first model request in 771 ms instead of 980 at the median, with
  30% less PostgreSQL CPU. Raise it only if the server has the memory above to
  spare during a rollout. An expiring connection finishes its current query or
  transaction first.
- `OPENGENI_WORKER_DATABASE_POOL_MAX` (default 10) is the size of each worker
  process's pool, control and turn. Few connections kept for long cost less
  than many replaced often: each one serves more work, so its plans are made
  once and used more. In a load test of 20 chats on two turn workers, 4
  connections per worker, 8 per API pod, an idle timeout of 600 seconds and a
  lifetime of 3600 used 8% less CPU per model call on the whole host than the
  defaults (10, 32, 30 and 600), and PostgreSQL held 3.2 GB of private memory
  instead of 6.1. Do not go below 4 on turn workers: one turn's claim reads on
  four connections at once, and on up to six when the server is busy. With a
  pool of 4 a claim can therefore wait for one of its own connections; the turn
  still finishes. A pool that is too small makes transactions wait, which
  `opengeni_database_pool_transaction_admission_seconds` shows.
- `0` turns either timer off; use it rather than a very large number. Values
  above 2,147,483 s (about 24.8 days, the longest timer the runtime can arm)
  are rejected.
- `OPENGENI_WORKER_DATABASE_WARM_CONNECTIONS` (default 8 on the turn worker,
  0 on the control worker) keeps at least that many worker connections open
  between turns by pinging idle ones before the idle timeout. It is a floor,
  not extra connections: connections in use count toward it, so each worker
  pool holds max(its peak concurrent use, the floor), never more than
  `OPENGENI_WORKER_DATABASE_POOL_MAX`. With an idle timeout of 0 or 1 second there is nothing to
  ping ahead of, so only the first ping runs. A new backend plans every
  statement against a cold catalog cache, which made a session read about ten
  times slower (61 ms instead of 5 ms locally) and turns usually arrive less
  often than the idle timeout. The lifetime still recycles these connections.
  The default covers one turn's claim with room for turns that start together:
  after the claim commits, its reads start together on four connections. On a
  busy server one claim used up to six at once in our measurements, because its
  session read was still open when the admission reads started. A Codex
  subscription turn's entitlement read adds one more (not measured under load).
  A read that finds no idle connection waits for a new one before its first
  statement (TLS and login, 50 to 100 ms in production). Each turn
  worker therefore holds 8 idle backends between turns; count their memory as
  above. A lower value saves that memory and gives the wait back.
  `opengeni_database_pool_connections_opened_total`,
  `opengeni_database_pool_connection_open_seconds` and
  `opengeni_database_pool_transaction_admission_seconds` show how often the
  worker opens connections and how long a transaction waits to start.
- The API keeps no such floor. Creating a session instead asks its pool, before
  the create runs, to have open the connections the response reads use
  together: up to 12 per create (7 for the compact response), counting the
  ones already open and never past `OPENGENI_API_DATABASE_POOL_MAX`. For the
  widest response they are the connections those reads opened themselves
  before, opened about half a second earlier; a response that reads less
  leaves the difference open. All of them close at the idle timeout like any
  other, so the budget above does not change.
- `OPENGENI_SCHEDULED_TASK_START_SPACING_MS` (default 2000, `0` turns it off)
  and `OPENGENI_SCHEDULED_TASK_START_MAX_DELAY_MS` (default 60000, at most
  120000) pace an organization's clock-scheduled starts so schedules due at
  the same instant do not all open connections at once. Pacing is per
  organization, and rolling back past it is not replay-safe for starts still
  waiting; see "Start pacing" in
  [`scheduled-task-access.md`](scheduled-task-access.md). Set them on the
  control worker.
- If backends still do not fit, add memory, reduce pool sizes or replicas, or
  set `OPENGENI_DATABASE_PREPARED_STATEMENTS=false`. Most of the growth after
  the first pass is generic plans, which the server's default
  `plan_cache_mode=auto` caches once a statement has run five times. A role
  setting of `force_custom_plan` held the replay above at 126 MB, but its warm
  passes ran 25-40% slower, and it also re-plans every statement inside PL/pgSQL
  routines and triggers, so Opengeni keeps `auto`.

Scoped transactions retry transient connection acquisition up to eight times
with exponential equal-jitter backoff (250 ms to 4 s, at most 15.75 s total
sleep, plus driver connection time). This never replays a callback that has
started or a failed savepoint. Running turns whose database connection remains
unavailable, including SQLSTATE 53300, use the existing fenced exact-attempt
recovery lane; ordinary data/authentication failures remain failures.

One refusal does replay a started callback: SQLSTATE 0A000 "cached plan must
not change result type". A rolling migration that adds a column changes the row
that `select *`, `table.*` and `returning *` statements return, and Postgres
refuses to reuse such a statement that a running pod prepared earlier. The
refused statement never ran and its transaction rolled back, so the pool
repeats the whole transaction, at most once per pool connection plus once
(work the callback does outside the database runs again, as on any retry).
It also repeats when a statement in flight beside the refused one failed first
with "current transaction is aborted".
The connection that saw the refusal forgets all of its prepared statements,
so each connection is refused at most once per schema change. Outside a
transaction postgres.js re-prepares and repeats the statement itself; our
patch sends that repeat in one round so statements in flight behind it on the
same connection no longer hang.

### Counting queries that get no answer

When a connection dies without either side noticing, its query waits and its
pool slot stays taken, and the process can't tell that from a slow query. Set
`OPENGENI_DATABASE_UNANSWERED_QUERY_CHECK_ENABLED=true` on the API and workers
(for example through the chart's `extraEnv`) to count such queries. It is off by
default, and off it does nothing. To turn it off again, remove the variable and
restart.

Once a query has had no answer for about 30 seconds, the process asks PostgreSQL
over a separate connection what that backend is doing.
`opengeni_database_unanswered_queries_total{pool,outcome}` counts the reply:

| `outcome`       | Meaning                                                                      |
| --------------- | ---------------------------------------------------------------------------- |
| `still_running` | PostgreSQL is still working on the query, or it waits for a lock.            |
| `gone`          | PostgreSQL runs nothing for it, so no answer will come.                      |
| `unknown`       | PostgreSQL couldn't be asked, or was sending an answer that doesn't arrive.  |

It only counts: it never cancels a query, closes a connection or changes what
the caller gets. A query that keeps waiting is asked about again, and counts at
most once per outcome. A statement that takes over 30 seconds to upload also
counts as `gone`.

- **Connections:** each process opens at most one extra connection, at most every
  30 seconds, and none while no query is overdue. It normally closes at once. If
  PostgreSQL doesn't answer within about 5 seconds, overdue queries count as
  `unknown`, and the process opens no other until that connection has closed.
  Count it in the connection budget.
- **Poolers:** behind PgBouncer or another pooler PostgreSQL's process ids can't
  be trusted, so the check stops and logs `Unanswered database queries are not
  checked` once. It also stops when `OPENGENI_DATABASE_PREPARED_STATEMENTS` is
  `false`. The counters then stay where they are. A pooler can also be too busy
  to answer the check, so nothing counts until one check has reached PostgreSQL
  directly; the log says once that it is `not counted yet`.
- **Load balancers:** a TCP load balancer in front of several PostgreSQL servers
  can send the check to another server than the query's. Leave it off there.
- **Not covered:** readiness and `LISTEN` connections, the API's managed-auth
  pool and the editable-artifact services.

After the upstream Temporal chart is running, the stack wrapper applies
`deploy/stacks/official-temporal-namespace-job.yaml` to register the Temporal
namespace used by Opengeni (`default` by default). The Opengeni worker cannot
poll task queues until that Temporal namespace exists.

Use this boundary when building a production cluster:

| Capability    | Production source                                                                                                                 | Opengeni wiring                                                                                            |
| --- | --- | --- |
| NATS          | Existing endpoint or official NATS chart from `https://nats-io.github.io/k8s/helm/charts/`                                        | `nats.enabled=false` plus `nats.url` or `OPENGENI_NATS_URL`                                                |
| Temporal      | Temporal Cloud, existing endpoint, or official Temporal chart from `https://go.temporal.io/helm-charts` with external persistence | `temporal.enabled=false` plus `OPENGENI_TEMPORAL_HOST`; add `OPENGENI_TEMPORAL_API_KEY` for Temporal Cloud |
| Postgres      | Managed cloud Postgres, existing database, or CloudNativePG from `https://cloudnative-pg.github.io/charts`                        | `postgres.enabled=false` plus `OPENGENI_DATABASE_URL`                                                      |
| Secrets       | External Secrets Operator from `https://charts.external-secrets.io`, Vault, or cloud-native secret delivery                       | `externalSecret.enabled=true` or `secret.existingSecret`                                                   |
| TLS           | cert-manager, cloud load balancer certificates, or an existing ingress/TLS stack                                                  | `ingress.tls` and SSE-safe ingress annotations                                                             |
| Observability | `deploy/observability` pinned Prometheus/Grafana wrapper, an existing compatible platform, or a managed OTLP/Prometheus backend   | `/metrics`, OTLP env, `ServiceMonitor`, `PrometheusRule`, canonical dashboard labels                       |

The runtime secret must provide values such as:

- `OPENGENI_DATABASE_URL`
- `OPENGENI_DATABASE_PREPARED_STATEMENTS=false` when the database URL goes through
  a transaction-pooling proxy on a port other than 6432. Opengeni uses named
  prepared statements on direct connections, which saves a round trip and a
  re-plan per query, and turns them off by itself on port 6432 (PgBouncer,
  including Azure Flexible Server's built-in pooler). A pooler that carries
  prepared statements in transaction mode (PgBouncer 1.21 or newer with
  `max_prepared_statements` above 0) can keep them: set the value to `true`
  explicitly. Statements the pooler's server connections prepared before a
  migration are replaced on first use, so such a pooler needs no `RECONNECT`
  after a migration.
- Optional `OPENGENI_DATABASE_POOLER_URL`: the address (host, port, `sslmode`) of
  a transaction pooler that carries named prepared statements, for the
  application pools only. The chart sets it with `pgbouncer.enabled=true`; see
  [Connection pooler](#connection-pooler).
- `OPENGENI_RUNTIME_DATABASE_ROLE=opengeni_app` for standalone FORCE-RLS deployments (the default)
- Optional `OPENGENI_DATABASE_NOTIFICATION_URL`: a direct or session-pooled connection
  to the **same database and runtime role**, for committed sidebar invalidations.
  Each API process lazily opens one dedicated `LISTEN` connection, shared by its
  open workspace streams. Direct deployments use `OPENGENI_DATABASE_URL` by default.
  Transaction-pooled deployments (port 6432 or prepared statements explicitly
  disabled) must provide this separate URL to enable hints; otherwise clients keep
  their existing polling. Do not point this at a transaction-mode pooler or an
  owner credential. Listener loss restores polling, and reconnect reconciles every
  loaded list before the client resumes hint-driven reads. Rolling migrations
  must run before the new API starts serving, as for the other runtime schema.
- `OPENGENI_TEMPORAL_HOST`
- `OPENGENI_TEMPORAL_API_KEY` for Temporal Cloud; it enables TLS automatically
- `OPENGENI_TEMPORAL_TLS_ENABLED=true` for server-auth TLS without an API key
- optional `OPENGENI_TEMPORAL_TLS_SERVER_NAME`, `OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64`, and the paired `OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64` / `OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64` for custom SNI, CA roots, or mTLS; any of these TLS materials also enables TLS
- `OPENGENI_NATS_URL` when not using in-cluster NATS
- optional `OPENGENI_NATS_CLUSTER_SIZE` (positive integer) on the API and
  workers when NATS runs as a cluster, for example `3` with
  `deploy/stacks/official-nats.ha.values.yaml` (see "Clustered NATS")
- `OPENGENI_STARTUP_DEPENDENCY_RETRY_*` when dependencies need longer startup windows
- optional `OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS` (positive integer milliseconds, default `20000`): how long one HTTP-originated session/workspace mutation may wait to enter the workspace control prefix before the API answers the retryable 503 `WORKSPACE_CONTROL_BUSY`; the API validates it at boot and worker settlement never uses it. `generateRuntimeArtifacts` carries it into `runtime.env` only when set
- `OPENGENI_OPENAI_API_KEY` or Azure OpenAI equivalents
- optional `OPENGENI_OPENROUTER_API_KEY` for the deployment-managed OpenRouter
  rail, which serves only the models you list (alone it offers none, so also
  configure another model provider); keep it in the runtime Secret, never
  catalog JSON
- optional `OPENGENI_OPPER_API_KEY` for the deployment-managed reviewed Opper
  rail (EU-pinned `opper/…` routes billed in Opengeni credits at Opper's
  reported cost plus the configured credit margin; default Claude Opus 5.5 EU); keep it in the runtime Secret,
  never catalog JSON
- optional `OPENGENI_SKILL_IMPORT_GITHUB_TOKEN` for Skill preview/install reads
  from GitHub (API and worker). Without it they share GitHub's anonymous 60
  requests/hour per IP. Use a fine-grained token with public-repository read
  access only; keep it in the runtime Secret. Non-public repositories are refused
  even when the token could read them
- optional `OPENGENI_MODEL_CATALOG_SOURCE=code|database` (default `code`),
  `OPENGENI_MODEL_COST_POLICY_JSON`, and `OPENGENI_MODEL_NOTES_JSON`
- optional `OPENGENI_MANAGED_MODELS_JSON` (code mode only; ignored in database
  mode): replaces the managed Gateway/OpenRouter/Opper model lists without a
  code deploy, using the catalog document's `gatewayModels`/`openrouterModels`/
  `opperModels` entry schemas; see "Code-mode managed model lists" in
  [`model-providers.md`](model-providers.md)
- `OPENGENI_OBJECT_STORAGE_BACKEND=s3-compatible` plus endpoint/access-key settings for local/self-contained modes
- `OPENGENI_OBJECT_STORAGE_BACKEND=azure-blob` plus Azure Blob connection string/account-key settings, or `OPENGENI_OBJECT_STORAGE_AZURE_AUTH=deployment_identity|managed_identity` to sign in without a key (see "Azure Blob without Shared Key" below)
- `OPENGENI_OBJECT_STORAGE_BACKEND=aws-s3` plus `OPENGENI_OBJECT_STORAGE_REGION`; prefer IRSA/EKS Pod Identity over static keys
- `OPENGENI_OBJECT_STORAGE_BACKEND=gcs` plus `OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID`; prefer GKE Workload Identity over service-account JSON
- `OPENGENI_PRODUCT_ACCESS_MODE=local|configured|managed`, independent of cloud/infrastructure profile
- `OPENGENI_BILLING_MODE=disabled|stripe`, `OPENGENI_ENTITLEMENTS_MODE=none|static|managed`, and `OPENGENI_USAGE_LIMITS_MODE=none|static|managed`
- `OPENGENI_BILLING_LEGACY_ACCOUNT_IDS` lists accounts kept on the billing terms
  from before the app/API split (any credit pays any use, no own-key fee); it
  defaults to our internal accounts (CloudGeni's host account and our own
  team's organizations) and `none` lists no account. See
  [billing-origin.md](billing-origin.md#internal-accounts-cloudgeni-and-our-team).
- `OPENGENI_BYOK_PLATFORM_FEE_BPS` (default `500`, 5%) is the platform fee on
  calls served by a person's own API key, charged only with
  `OPENGENI_BILLING_MODE=stripe` and only from paid credit; `0` turns it off.
  Production and staging have it paused at `0` as of November 2, 2026; this
  also disables the paid-credit admission check for own keys.
  Own subscriptions pay no fee; with subscription plans enabled they need a
  paid plan of at least $20/month and are for app-origin work, never customer
  API-origin work. Existing internal legacy billing terms are unchanged. See
  [billing-origin.md](billing-origin.md#platform-fee-on-your-own-keys).
- `OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED` (default `false`): a
  deployment-wide operator opt-in that lets API-origin work (organization
  access keys, embedded products) use the organization's own connected
  subscriptions. Off, API selections of a subscription fail with `403`
  `subscription_api_unavailable` and API model lists and defaults skip them.
  On, every path that refuses API use of a subscription (agent, goal,
  scheduled, stateless, transcription, realtime voice, titles, model lists and
  defaults) treats API work like app work; paid-plan requirements still apply
  where credit billing is active. Set it on both API and worker processes. It
  is meant for a self-hosted operator who owns the subscriptions it connects;
  the operator is responsible for its provider's terms. Hosted multi-tenant
  deployments should leave it off. See
  [billing-origin.md](billing-origin.md#connected-subscriptions-and-api-work).
- `OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING` (default `true`): on turns whose
  model Opengeni pays for while credit billing is active, hosted web search and
  OpenAI hosted image generation cost credit. Billed provider search replaces
  hosted search, or reported hosted searches are charged. The priced Gateway
  image tool replaces OpenAI hosted images, so such turns have no image tool
  without the Gateway image credential or a workspace Gateway key. `false`
  restores free hosted search and images. See
  [web-search.md](web-search.md#hosted-search-on-turns-opengeni-pays-for).
- `OPENGENI_SUBSCRIPTION_PLANS_ENABLED=false` is the default. Enabling it opts into
  subscription API/webhook plan writes (and the separately integrated maintenance
  service); prepaid top-ups remain independent. Configure the operator runtime
  plan catalog's monthly USD Stripe prices first; Enterprise is operator-only.
  Subscription checkout, immediate paid upgrades, period-end changes/cancellation
  and portal access live under `/v1/billing/subscription`; the `plans` GET returns
  runtime prices, credit, seats and self-service availability. All new subscription
  endpoints return 404 while disabled; ordinary top-up webhooks continue to run.
  Disabled subscription deliveries are retained but not marked processed, so they
  can be replayed after activation. Stripe readiness/products/webhook configuration
  are separate operator activation work, not performed by this flag.
- `OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED` is a legacy compatibility flag after migration 0845: new verified first self-service signups always receive a zero-value Free eligibility receipt, never a separate bonus. The flag and historical runtime money switch cannot disable eligibility or restore bonus money. Existing positive trial grants remain untouched; no old user is backfilled. Enabled subscription maintenance issues monthly Free funding under the current plan catalog and free-credit model policy. `OPENGENI_CREDIT_PROMOTION_POLICY_JSON` provides the signup receipt's bootstrap scope until a runtime policy exists; a positive Free grant never silently becomes unrestricted when scope is missing. See [subscription plans](subscription-plans.md) and [scoped promotional credits](scoped-promotional-credits.md). No payment card is required. Completed in-flight usage can create general debt, and future top-ups repay it first; cards are not automatically charged. New work without an explicit model uses the existing funded-model resolution described in [`model-providers.md`](model-providers.md).
- `OPENGENI_SANDBOX_WARM_BILLING_MODE=usage_only|shadow|credits` and `OPENGENI_DOCUMENT_EMBEDDING_BILLING_MODE=usage_only|shadow|credits` are independent of Stripe and default to `usage_only`. `shadow` is operator-only comparison, never a customer debit. Paid sandbox mode additionally needs a reviewed backend warm rate in `OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON`; paid deployment-funded embeddings need `OPENGENI_DOCUMENT_EMBEDDING_RATE_MICROS_PER_MILLION_BYTES` (integer USD micros per million input UTF-8 bytes) and `OPENGENI_DOCUMENT_EMBEDDING_CREDITS_ACTIVATED_AT` (ISO UTC timestamp; earlier queued jobs stay unpriced). This PR leaves commercial rates and production activation unset.
- Viewer-only compute is bounded independently of billing mode. A desktop, terminal or file-editor viewer can start a sandbox and keep it warm with no task running, so `usage_only` alone admits that compute for free. `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE` (default 3, `0` = unbounded) caps how many boxes one workspace keeps warm with only viewers attached; a viewer that would add one more gets HTTP 429, which the web client shows as the viewer cap. `OPENGENI_SANDBOX_MAX_WARM_SECONDS_PER_WORKSPACE` (monthly warm-seconds, default `0` = unbounded) refuses new viewers once exhausted and detaches viewers from boxes with no running task on their next heartbeat, so those boxes drain; a box a turn holds keeps running. Public deployments with open signup should set a monthly allowance.
- Organization-wide sandbox limits by subscription plan come from `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`, a JSON object keyed by plan tier (blank uses the defaults; `{}` disables them). Each tier may set `viewerOnlyBoxesPerOrganization` and `viewerOnlyBoxesPerMember` (boxes kept warm by viewers with no running task, across all of the organization's workspaces, and by one person's viewers) and `runningBoxesPerOrganization` (every running managed box, including those agent turns hold; Connected Machines and sleeping compute sandboxes no turn holds never count). Omitted fields and tiers are unbounded. Tiers are plan keys (a paid plan applies while `active`, `trialing` or `past_due`, otherwise `free`), `none` for an organization with no plan row, `restricted` for a Free or plan-less organization whose promotion decision is `held` or `denied` while promotion enforcement is on ([signup abuse protection](signup-abuse-protection.md)), `new` for any other Free organization created less than the `new` tier's `organizationsYoungerThanMs` ago (omit it or set 0 to turn the tier off), and `embedded` for an organization a host provisioned (its own external source is set and is not a signup or additional-organization one; a workspace's external source, which members can set, never counts). Put any other organization that must not be bounded, such as an embedding product's, on the `enterprise` plan. `embedded` and `enterprise` organizations are also outside `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE` and the reaper's viewer-only drains. Defaults: `free` 2/1/2, `new` 1/1/2 for three days (`organizationsYoungerThanMs` 259200000), `none` 1/1/2, `restricted` 0/0/0, `pro` 10/3/20, `max` 30/5/50; `enterprise` and `embedded` are unbounded. The `none` default applies only with subscription plans on (`OPENGENI_SUBSCRIPTION_PLANS_ENABLED`), where subscription maintenance enrolls every organization in Free and a plan-less one is waiting for that; without subscription plans no organization ever gets a plan row, so `none` is every organization's tier and is unbounded by default and not unpaid (no free compute bounds, fleet limits or unpaid ceilings). Its viewer-only and running-box limits can still be set here. `free`, `new`, `none` and `restricted` also carry the free compute bounds below. Tiers and limits belong to the organization, whatever credential the caller uses (browser session, API key or native token). A viewer or direct operation beyond a limit gets HTTP 429; a turn that needs a new box beyond `runningBoxesPerOrganization` parks and retries every minute without holding a worker ([run lifecycle](run-lifecycle.md)). Organization-wide counts read migration 1475's definer, which 1479 grants to the runtime. After admission the sandbox reaper also drains viewer-only boxes over the workspace or organization limit, and ones left unused for `OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS` ([run lifecycle](run-lifecycle.md), "Boxes held only by viewers").
- **Card verification.** While the card verification gate is on, an unpaid organization without a verified card starts no box (`card_required`, code `sandbox_card_required`) and gets no Free credit, except that its agent turns get the tier's `cardTrialBoxSeconds` of box time first (default 600 for `free`, `new` and `none`, one box at a time); see [card verification](signup-abuse-protection.md#card-verification).
- **Free compute bounds.** Unpaid organizations (tiers `free`, `new`, `none` with subscription plans on, and `restricted`) carry four more plan-limit fields, read by every sandbox admission (agent turn, terminal and commands, background processes, Browser/ComputerSessions and viewers) and by the sandbox reaper; paid plans, `enterprise` and `embedded` set none of them and are unaffected. An unpaid organization that bought credit (any `credit_topup`) or has a Stripe subscription on its plan has paid: it is a paying customer and gets the `pro` tier's viewer-only and running-box limits instead of its own tier's (a table with no `pro` entry leaves it unbounded, as it leaves Pro), never any of the per-person, daily, all-holder idle or card-trial bounds (not even ones an operator sets on `pro`), and its boxes get the standard ceilings. Its plan tier is unchanged. A tier the table leaves unbounded (`none` without subscription plans) stays unbounded. Paid history is read only for `free` and `none` organizations, and cached (a purchase for the process's life, its absence for 60 seconds):
  - `runningBoxesPerOrganization` is one budget for every kind of holder, and 0 closes the tier. `restricted` is 0: a held or denied Free or plan-less organization gets no sandbox at all, a turn that needs one fails with "Sandboxes aren't available for this organization…" instead of waiting (`sandbox_compute_unavailable`, not retried), a box a turn already holds stays usable by that turn's agent, Browser/ComputerSessions and viewers until the turn ends, after which nothing joins or re-arms it, and the reaper drains boxes no turn holds. That drain runs in every sweep's inventory, before the sweep lists boxes to stop, and skips the reconnect grace, so a box of an organization review just held or denied (or an unpaid one whose self-serve owner or a viewer runs such an organization) is stopped in the next sweep (`OPENGENI_SANDBOX_LEASE_REAPER_PERIOD_MS`, 30 seconds) plus its save. An organization that bought credit (any `credit_topup`) or ever had a paid Stripe subscription is never restricted.
  - `runningBoxesPerPerson` (default 2) counts the running boxes of the organization being admitted plus those of every other Free, plan-less or restricted organization the acting person (a signed-in human, or a turn they started) owns. Boxes record no initiating person, so an organization's boxes count toward its owner only, and an invited admin of a busy team is not limited by teammates. A person who owns or administers a held or denied organization that has not paid also restricts every other unpaid organization they own or administer. Work no person acts for (for example an API key's) counts only against its organization.
  - `boxSecondsPerOrganizationPerDay` and `boxSecondsPerPersonPerDay` (default 43200, 12 box-hours) bound metered `sandbox.warm_seconds` since 00:00 UTC, for the organization and across the unpaid organizations the person owns. Past either, no box starts, a box no turn holds takes no new holder (HTTP 429, or a failed turn), an in-flight turn and those working with it finish, and the reaper drains boxes no turn holds.
  - `idleDrainAllHolders` (default true) makes the reaper drain a box no turn holds after `OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS` without activity, whatever holds it. Terminal input, commands and Browser/ComputerSession use count as activity (recorded at most every 30 seconds per holder). A `compute`-backend box keeps its state on its own disk and memory, which a drain does not save, so the reaper drains it only when its tier is closed (never for a spent day or idleness; admission still refuses new holders), and one with running commands is left to its command deadlines.
  A box held only by viewers or requests drains at once; one with background processes or Browser/ComputerSessions gets the orderly provider-deadline stop (commands cancelled with grace, files saved). A refused viewer or request gets HTTP 403 when the tier is closed and 429 otherwise. `opengeni_sandbox_compute_bounds_drains_total{reason,mode}` counts reaper drains (`compute_closed`, `compute_daily_budget`, `compute_card_required`, `compute_idle`, `compute_turnless`). Cross-organization counts are read just before admission, so two simultaneous admissions in two organizations of one person can both pass; the per-organization limits are exact. A failed read of a person's or linked organization's standing falls back to the organization's own tier (fail open) and counts in `opengeni_sandbox_compute_standing_fallbacks_total{part}`; the CPU and memory ceilings never fail open.
  - Unpaid organizations' Modal boxes get `OPENGENI_MODAL_UNPAID_SANDBOX_CPU_LIMIT` / `OPENGENI_MODAL_UNPAID_SANDBOX_MEMORY_LIMIT_MIB` (defaults 2 cores, 4096 MiB) and everyone else's `OPENGENI_MODAL_SANDBOX_CPU_LIMIT` / `OPENGENI_MODAL_SANDBOX_MEMORY_LIMIT_MIB` (16 cores, 32768 MiB, since there is no production peak data for paying workloads). Every new box carries both ceilings; the create boundary refuses a SandboxCreate without them. Reservations default to Modal's own (0.125 cores, 128 MiB), since the SDK needs one with a ceiling.
  - Modal offers only open, blocked or allowlisted (CIDR and domain) egress per box, with no per-port rule, so outbound SMTP cannot be blocked by port. `OPENGENI_MODAL_UNPAID_OUTBOUND_CIDR_ALLOWLIST` / `OPENGENI_MODAL_UNPAID_OUTBOUND_DOMAIN_ALLOWLIST` (unset by default) restrict unpaid boxes to the listed destinations.
  - A Free or plan-less organization with no paid history whose own decision is `denied` is suspended, as is any unpaid organization its owner or admin acts in: sandboxes, Site publishing, invitations, uploads and API keys are refused with HTTP 403 until the decision is reversed or the organization buys credit. Nothing is deleted, no ledger changes and sign-in still works, so the person can buy credit.
  - Creating an additional organization records the signup network and applies its rate limit (HTTP 429) like a first signup (migration 1484), and a person who owns or administers a held or denied organization that has not paid starts the new one held. Each such hold is released on its own.
  - Rollout: an older release rejects unknown plan-limit fields, so set the new fields in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON` only after this release runs everywhere. The defaults are `runningBoxesPerOrganization` 2, `runningBoxesPerPerson` 2, `boxSecondsPerOrganizationPerDay` 43200, `boxSecondsPerPersonPerDay` 43200 `idleDrainAllHolders` true and `cardTrialBoxSeconds` 600 for `free`, `new` and `none` (viewer-only 2/1 for `free`, 1/1 for `new` and `none`), and 0 for every count in `restricted`. `none` is bounded like Free rather than closed because a new self-serve organization has no plan row until subscription maintenance enrolls it.
- `OPENGENI_AUTH_REQUIRED=true` and `OPENGENI_ACCESS_KEY` only when using the optional deployment shared-key boundary
- `OPENGENI_BETTER_AUTH_SECRET`, trusted origins, public base URL, Resend key (or an SMTP relay: `OPENGENI_MANAGED_EMAIL_DELIVERY=smtp`, `OPENGENI_SMTP_HOST`, `OPENGENI_EMAIL_FROM` and, when the relay wants a login, `OPENGENI_SMTP_USERNAME` with the secret `OPENGENI_SMTP_PASSWORD`; see [Email delivery over SMTP](#email-delivery-over-smtp)), and delegation secret when `OPENGENI_PRODUCT_ACCESS_MODE=managed`
- optional paired `OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_ID` / `OPENGENI_MANAGED_AUTH_GOOGLE_CLIENT_SECRET` and `OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_ID` / `OPENGENI_MANAGED_AUTH_GITHUB_CLIENT_SECRET` for managed social sign-in
- optional `OPENGENI_HEEDEO_PUBLISHABLE_KEY` (`pk_...`) and `OPENGENI_HEEDEO_SECRET_KEY` (`sk_...`, a private runtime secret: put it in the runtime Secret like `OPENGENI_SIGNUP_CHALLENGE_SECRET_KEY`, never in Helm values) on the API for Heedeo signup scoring, plus optional `OPENGENI_HEEDEO_API_URL` (default `https://app.heedeo.com`), `OPENGENI_HEEDEO_SCRIPT_URL` (default `https://heedeo.dev/i.js`) and `OPENGENI_HEEDEO_TIMEOUT_MS` (default 1500, clamped to 100–5000). Nothing happens until an operator also sets the mode; see [`signup-abuse-protection.md` § Heedeo shadow scoring](signup-abuse-protection.md#heedeo-shadow-scoring).
- `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` (base64, exactly 32 bytes; generate with `openssl rand -base64 32`) for hosted vault values (and other encrypted connection material); required when `OPENGENI_PRODUCT_ACCESS_MODE=managed` outside local/test, optional otherwise (hosted vault writes and reference resolution fail with `encryption_key_missing` until it is set). See `docs/secrets.md`.
- `OPENGENI_ORG_AGENTS_ACCOUNT_IDS` (comma-separated organization account ids, or `*` for every organization; default empty) turns on Console agents for those organizations (see [`agents.md` § Console agents](agents.md#console-agents)). For every other organization the `/v1/organizations/:id/agents/*` and end-user tool login routes answer 404 and workspaces list no organization agents. Set the same value on API and worker processes. Tool servers' shared keys and end users' stored tool logins are encrypted under `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`; writing one without it fails with `encryption_unavailable` (503).
- Workspace-owned Vercel AI Gateway, OpenRouter, and Opper keys are entered by workspace
  admins and encrypted under `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`; do not put
  those keys in Helm values, catalog JSON, or the deployment runtime Secret.
- `OPENGENI_STRIPE_SECRET_KEY`, publishable key, webhook secret, and model pricing JSON when `OPENGENI_BILLING_MODE=stripe`; model pricing is also required when `OPENGENI_USAGE_LIMITS_MODE=managed` and any credits model lacks a reviewed built-in price
- `OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE` optionally replaces the margin used for every provider-rate credit price (built-in and operator model rates, web search, transcription, and live voice). Set an integer from `0` through `10000`; `0` bills the configured provider API rates without an added margin. Unset preserves current pricing behavior. It does not change provider-cost reporting or direct fixed customer credit prices (such as video-generation tariffs). Set the same value on both API and worker processes. For Helm, configure both:

  ```yaml
  api:
    extraEnv:
      - name: OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE
        value: "0"
  worker:
    extraEnv:
      - name: OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE
        value: "0"
  ```

  This is a code/configuration capability only; deployments should opt in separately.
- Promotional codes are entered and reviewed in the app; paid Stripe top-ups have no promotion-code field.
  Configure `OPENGENI_WEB_BASE_URL` when the browser and API use different
  origins; Checkout and billing-portal return URLs may use that configured web
  origin or `OPENGENI_PUBLIC_BASE_URL`, and the default return uses the web
  origin. Unconfigured external origins remain rejected.
  Opengeni owns the generic redemption and credit-ledger contract. Operators
  manage Stripe products, coupons, promotion codes, customer eligibility,
  redemption limits, and expiry in their own operations workflow; campaign
  creation and account-specific offers are not part of the source package.
  A discount changes the checkout price while Opengeni credits the selected
  package's full face value after the signed completion webhook, including a
  zero-dollar checkout. For coupons restricted to the credits product, configure
  `OPENGENI_STRIPE_CREDITS_PRODUCT_ID` to that Stripe Product ID. Refunds and
  dispute holds on new checkouts remove the corresponding fraction of package
  credits. Existing customer balances are account-wide.
  Customers can also type a code in Opengeni first (signup onboarding, **Add
  credits**, Organization > Billing): `POST /v1/billing/checkout` with
  `promotionCode` looks the code up in Stripe and applies it up front, and a
  fixed USD amount-off code sets the package to that amount, so a $100 code
  grants exactly $100. When the code covers the whole package the total is
  $0, so that checkout skips automatic tax and the billing address and the
  customer only confirms. Checkout opens in a new tab and the page waits on
  `GET /v1/billing/checkout/:checkoutSessionId`, which reports the credits
  once granted and settles a completed session whose webhook is late (same
  ledger idempotency key, so it never grants twice).
- sandbox backend credentials when required

Do not commit real secret values.

When `OPENGENI_BILLING_MODE=stripe`, point the Stripe webhook endpoint at
`/v1/webhooks/stripe` and subscribe it to exactly these events (or `*`):

```text
checkout.session.completed
checkout.session.async_payment_succeeded
checkout.session.async_payment_failed
checkout.session.expired
payment_intent.succeeded
payment_intent.payment_failed
payment_intent.canceled
setup_intent.setup_failed
charge.refunded
refund.created
refund.updated
refund.failed
charge.dispute.created
charge.dispute.funds_withdrawn
charge.dispute.closed
charge.dispute.funds_reinstated
charge.dispute.updated
customer.created
customer.updated
```

With subscription plans enabled, also subscribe to
`customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `invoice.paid`, and `invoice.payment_failed`.
Only a paid subscription invoice grants monthly plan credit; a subscription
update or failed invoice never grants. Paid invoices replace, rather than stack
with, the previous Free/paid period. Downgrades and cancellation are period-end
operations. Configure Stripe's hosted portal accordingly before enabling plan
changes there; the API's `change` endpoint uses a period-end subscription schedule.
Ordinary subscription refunds/disputes remain an operator procedure; the automatic
duplicate-subscription recovery cancels/refunds only the detected duplicate.

Credits are granted only once Stripe reports the Checkout payment `paid`: at
`checkout.session.completed` for immediate payment methods, or at
`checkout.session.async_payment_succeeded` for delayed ones. Checkout Sessions
without Opengeni metadata (another product sharing the Stripe account) and
Opengeni sessions for an account this deployment does not hold (another
Opengeni deployment sharing the account) are acknowledged and ignored.

### Clustered NATS

One NATS server restarts with every drain or upgrade of its node, and every
client waits for it (about a minute). The optional overlay
`deploy/stacks/official-nats.ha.values.yaml` runs three servers with hard
hostname anti-affinity and a PodDisruptionBudget of one, so a drain moves one
server while clients reconnect to the other two. Websocket and auth callout
work unchanged across the servers.

The servers' routes use mutual TLS from a private CA: apply
`deploy/stacks/official-nats.ha.route-tls.yaml` (cert-manager issuer and
certificate for release `opengeni-nats` in `opengeni-platform`) before the
overlay, and wait until the certificate is issued. Without it, anything that
can reach port 6222 could join the cluster as a server. The route rule in
`deploy/stacks/opengeni-platform-networkpolicies.yaml` adds defence in depth
where the CNI enforces NetworkPolicy. When machines connect from outside the
cluster, also set `config.websocket.merge.advertise` to the public websocket
host and port (for example `nats.example.com:443`), so servers don't hand
websocket clients their internal pod addresses.

Core NATS drops the messages that cross a broken route between two servers
without disconnecting anyone. The overlay has servers advertise their peers
(`noAdvertise: false`) with one route connection per peer (`pool_size: -1`),
so each server tells its clients when a route to a peer is lost or restored
(a frozen peer is noticed within about 40 seconds). The API and workers then
catch up from Postgres exactly as after a reconnect: open session and
workspace streams replay what they missed, agent session waits re-check,
machine op streams re-attach and pending control requests are resent. The
catch-up runs one to two seconds after the last change (jittered per process,
backing off while a route keeps flapping), and once more after a reconnect,
when the servers have exchanged subscriptions. Each API process runs at most 8
catch-up reads at once, so the wave leaves database connections for requests.
While the connected server advertises fewer servers than
`OPENGENI_NATS_CLUSTER_SIZE` (or than it has seen it advertise), the process
catches up until they return: every 15 to 30 seconds at first, then less
often, down to every 2 to 4 minutes. Set `OPENGENI_NATS_CLUSTER_SIZE=3` on the
API and workers with the overlay (for example
`config.OPENGENI_NATS_CLUSTER_SIZE: "3"` in the app chart), in an app rollout
before step 1 below: it has no effect on an unclustered server. Without it a
process that starts or reconnects while a route is down doesn't notice, and
servers missing below the most seen are taken as removed after 40 catch-ups
(one to two hours). The overlay has each server advertise one address, its
pod IP, so the count is of servers even on dual-stack nodes.
Leafnode and gateway links are not watched; only routes within one cluster
are.

Two metrics cover it. `opengeni_nats_recoveries_total` counts catch-ups by
`cause` (`reconnect`, `route_change` or `partition`), and
`opengeni_nats_cluster_servers` reports how many servers the connected server
advertises (1 when not clustered). Alert when it stays below 3 for 5 minutes:
a route between servers is down. A shortfall that lasts past a few catch-ups
is also logged as a warning, as is a clustered server that advertises nobody,
because route loss would then go unnoticed.

Run an Opengeni release that includes route-change recovery before applying
the overlay, and return NATS to one server before rolling the app back past
that release: older releases miss what a broken route drops.

Turn the overlay on in two steps, so the first server already listens for
routes when the others start. First wait for the route certificate, because
the server can't start without its secret:

```sh
kubectl -n opengeni-platform wait --for=condition=Ready \
  certificate/opengeni-nats-route-tls --timeout=2m
```

1. Apply the overlay with `--set config.cluster.replicas=1`. The one server
   restarts once and clients reconnect once, as in a node drain today.
2. Apply it again without that override immediately: until then the one
   server can be evicted like any other pod. The second and third servers
   start and join; the first one only reloads its configuration.

Applied in one step, the new servers start before the old one restarts, and
for about a minute clients on either side miss each other's messages and new
machine logins can fail. To turn the overlay off, upgrade with
`--reset-values` and the value files without the overlay (or `helm rollback`
to the revision before step 1); `--reuse-values` would keep the overlay's
values, including its `safe-to-evict: "true"`. That restarts NATS once.

### Sandbox backend and the Modal box image

Two chart defaults name services outside your cluster. Set both deliberately:

- `config.OPENGENI_SANDBOX_BACKEND` defaults to `modal`, a hosted sandbox
  provider. It needs `OPENGENI_MODAL_TOKEN_ID` and
  `OPENGENI_MODAL_TOKEN_SECRET`, and agent sandboxes then run in that Modal
  account, outside the cluster. To keep sandboxes on your own hosts use
  [Opengeni compute](compute-backend.md) (`compute`, hosts need `/dev/kvm`),
  or `selfhosted` when KVM isn't available. `none`
  runs no sandbox (several example values files and deployment profiles use it
  for smoke tests), and `selfhosted` makes
  [Connected Machines](#connected-machines) the compute. On AKS and GKE no
  backend runs isolated sandboxes inside the cluster itself; on AKS see
  [where sandboxes run](aks.md#where-sandboxes-run). On EKS, compute hosts
  can also run on a dedicated nested-virtualization node group,
  [with conditions](../deploy/terraform/aws/README.md#sandbox-hosts-as-an-eks-node-group).
- `desktop.imageRef` defaults to a public, digest-pinned image built from
  `docker/desktop.Dockerfile`, in a registry the Opengeni project runs (the
  chart's `values.yaml` has the exact reference). The chart only copies the
  value into
  `OPENGENI_MODAL_IMAGE_REF`. No pod in the cluster runs or pulls this image.
  Modal pulls it, for every Modal sandbox it creates, whether or not
  `OPENGENI_SANDBOX_DESKTOP_ENABLED` is on. With any other sandbox backend the
  value is unused.

To pull the Modal box from your own registry, copy the image by digest and pin
the copy:

```bash
SOURCE="<desktop.imageRef from the chart's values.yaml>"   # registry/opengeni-desktop@sha256:...
MIRROR="registry.example.com/opengeni-desktop"

skopeo copy --all --preserve-digests "docker://$SOURCE" "docker://$MIRROR:pinned"
skopeo inspect --format '{{.Digest}}' "docker://$MIRROR:pinned"   # the same sha256
```

Any tool that copies by digest works. Then set `desktop.imageRef` to
`registry.example.com/opengeni-desktop@sha256:<digest>`.
For a private registry, also set `OPENGENI_MODAL_IMAGE_REGISTRY_SECRET` to the
name of a Modal Secret holding `REGISTRY_USERNAME` and `REGISTRY_PASSWORD`.
Repeat the copy when you upgrade the chart: each chart version pins the box
built from its own source, and a new pin applies to newly created sandboxes
only.

### OpenSandbox (removed)

The OpenSandbox backend was removed. A deployment that still selects
`OPENGENI_SANDBOX_BACKEND=opensandbox` refuses to start, and the chart refuses
to render, until it selects another backend: `compute` on hosts with
`/dev/kvm`, or `selfhosted` (Connected Machines). On `compute`, chats stored
on OpenSandbox continue from their last saved `/workspace`. On `selfhosted`,
they need a Connected Machine picked for them and work in that machine's own
folder. The release notes list the commands that remove the leftover OpenSandbox
components.

### k3s on a fresh VM

For the custom-Kubernetes portability path, `deploy/stacks/k3s-source.lock`
pins the installer, checksum manifests, and amd64/arm64 binaries for k3s
`v1.36.1+k3s1`. On a fresh Linux VM, copy the repository checkout and run:

```bash
sudo scripts/operator/bootstrap-opensandbox-k3s.sh
```

The script verifies every downloaded byte before installation, disables only
the bundled Traefik component, waits for Kubernetes readiness, and writes a
root-only kubeconfig. `scripts/operator/destroy-k3s.sh` removes the
k3s installation; isolated preview automation should still delete the entire
VM resource group afterward.

### Migration secret and object storage

Keep `OPENGENI_MIGRATIONS_DATABASE_URL` and
`OPENGENI_APP_DATABASE_PASSWORD` out of the runtime Secret. Put them in a
separate migration-only Secret referenced by `migrations.secret.existingSecret`.

Opengeni's storage package intentionally exposes a small provider-neutral boundary instead of calling provider SDKs directly from routes. The current shipped backends are `s3-compatible`, `azure-blob`, `aws-s3`, and `gcs`. Additional providers should be added behind the same boundary, or bridged through a library such as `files-sdk` if that becomes the lowest-maintenance adapter layer.

Attached files reach every sandbox backend, with every storage provider, as short-lived signed downloads materialized under `.opengeni/files/<file-id>/`. They are never storage mounts: a sandbox outlives the turn that created it, later turns resume or restore it, and a live sandbox cannot gain new mounts, so a file attached to a later message would otherwise never appear.

### Azure Blob without Shared Key

`OPENGENI_OBJECT_STORAGE_AZURE_AUTH` chooses how the `azure-blob` backend signs
in. It is explicit: identity variables in the environment never switch a
deployment off its key, and a key never quietly stands in for an identity.

| `OPENGENI_OBJECT_STORAGE_AZURE_AUTH` | Server-side calls | Signed URLs | Needs |
| --- | --- | --- | --- |
| `shared_key` (default) | Account key | Service SAS signed with the account key | `OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING`, or `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME` plus `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY` |
| `deployment_identity` | Microsoft Entra token | User delegation SAS | `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME`, and `AZURE_TENANT_ID` and `AZURE_CLIENT_ID` with `AZURE_FEDERATED_TOKEN_FILE` (AKS workload identity sets all three) or `AZURE_CLIENT_SECRET` (an app registration) |
| `managed_identity` | Microsoft Entra token | User delegation SAS | `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME`; the host's managed identity, or the user-assigned one named by `AZURE_CLIENT_ID` |

`OPENGENI_OBJECT_STORAGE_AZURE_ENDPOINT` stays optional in every mode (a
private endpoint or a sovereign cloud); without it the address is
`https://<account>.blob.core.windows.net`. `AZURE_AUTHORITY_HOST` selects a
sovereign cloud's sign-in host. With an identity mode the API, both workers and
the artifact materializer refuse to start while
`OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING` or
`OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY` is still set, or while the identity
variables or the account name are missing; remove the key from the runtime
Secret when you switch.

Give the identity two roles:

- **Storage Blob Data Contributor** on the container (or the storage account):
  reads, writes and deletes, for every server-side call and for what the signed
  URLs allow. A user delegation SAS grants at most what its identity may do.
- **Storage Blob Delegator** on the storage account: lets the identity request
  the user delegation key that signs URLs. Azure checks that permission at the
  storage account (or resource group or subscription), so a Data Contributor
  assignment on only the container needs it. A Data Contributor assignment on
  the whole account already includes it.

Then turn Shared Key off on the account (`az storage account update
--allow-shared-key-access false`, or `shared_access_key_enabled = false` in
Terraform). Every upload, download, attachment, artifact, site and recording
URL and every sandbox file materialization keeps working, because each is a
user delegation SAS or an Entra-signed call. Role assignments can take a few
minutes to apply.

How it behaves:

- One Entra token for `https://storage.azure.com/.default` is cached per
  identity and refreshed before it expires; a workload identity's projected
  token file is read again for every refresh.
- One user delegation key is cached per process, requested for 24 hours, and
  replaced an hour before it expires. A URL is never signed with a key that
  expires before the URL does; a URL that needs longer gets a longer key, up to
  Azure's 7-day limit, and a URL longer than that is refused. While a key
  refresh fails, a cached key that still covers the URL keeps signing and the
  refresh is retried after 30 seconds.
- Revoking the identity's roles, or calling Azure's Revoke User Delegation
  Keys, invalidates every outstanding URL.
- Pods and the API need outbound HTTPS to the Entra sign-in host
  (`login.microsoftonline.com`, or `AZURE_AUTHORITY_HOST`) or, for
  `managed_identity`, the instance metadata endpoint. Allow it in a restrictive
  `networkPolicy.egress`.

On AKS with workload identity, annotate the chart's ServiceAccount with
`azure.workload.identity/client-id`, label the API, worker and (when enabled)
artifact materializer pods with `azure.workload.identity/use: "true"` through
their `podLabels`, federate the ServiceAccount's subject with the identity,
and set `OPENGENI_OBJECT_STORAGE_AZURE_AUTH` and
`OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME` in `config`
(`deploy/helm/opengeni/values.azure-managed.example.yaml` shows the shape). The
artifact materializer projects only dedicated keys, so it signs in through the
webhook-injected workload identity variables, not an `AZURE_CLIENT_SECRET`.

Workspace backups (`docs/backups.md`) use their own storage credentials and are
not covered by this setting.

## Provider web search

Models without hosted web search (Claude, Gemini, DeepSeek, GLM and other
registry models) get `web_search` / `web_fetch` agent tools only when the
deployment configures a search provider. TinyFish (free) is the default
provider and turns on once its key is set; it needs no migration. The worker
calls the provider; keys never reach a sandbox.

```bash
OPENGENI_WEB_TINYFISH_API_KEY=...            # free key; TinyFish is the default provider
# Optional: OPENGENI_WEB_SEARCH_PROVIDER / OPENGENI_WEB_FETCH_PROVIDER as
# comma-separated failover lists (tinyfish, parallel, perplexity, exa, tavily,
# firecrawl, brave, jina, searxng; or none), OPENGENI_WEB_<PROVIDER>_API_KEY and
# _BASE_URL per provider (searxng needs a base URL), OPENGENI_WEB_SEARCH_PREFER=native|provider,
# OPENGENI_WEB_SEARCH_PRICING_JSON, OPENGENI_WEB_SEARCH_REQUEST_TIMEOUT_MS.
```

Set them on both the API and the worker (the API projects the effective tool
list; the worker runs the tools). With credit billing active, priced calls are
billed at provider cost plus the configured credit margin (zero when
`OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE=0`). [Web search](web-search.md) owns the provider
table, failover, URL rules, prices and the evaluation script.

## Workspace AWS IAM roles (1877)

`1877_workspace_aws_roles.sql` is rolling: it adds the
`workspace_aws_roles` table. Older processes never read it. Roles with an
external ID are off until the deployment opts in (web identity roles, below,
need no opt-in):

```bash
OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true   # on both the API and the worker
```

The worker assumes each workspace's configured role with its own AWS identity,
found through the AWS SDK default credential chain: an EC2 instance profile,
EKS IRSA or Pod Identity, or `AWS_*` environment variables. Give that identity
`sts:AssumeRole` on exactly the customer roles it may assume, and allow HTTPS
egress from the worker to
`sts.<region>.amazonaws.com`. When the worker runs in a container on EC2, set
the instance metadata hop limit to 2 so the container can reach the instance
profile. Sandboxes never use instance metadata; the worker delivers the role's
short-lived keys to agent commands. [Credentials](credentials.md#aws-iam-roles)
owns the workspace setup, the customer trust policy and failure behavior.

## Workspace cloud identities and cloud secret stores (1936, 1937)

`1936_workspace_cloud_identities.sql` is rolling: it adds the
`workspace_cloud_identities` table (Azure and GCP identities), a `federation`
column on `workspace_aws_roles` whose default keeps existing roles on the
external ID, nullable next and previous key columns on
`organization_identity_issuers` for key rotation, and the three cloud secret
store vault sources, with their check constraints added `NOT VALID`.
`1937_validate_cloud_secret_store_vault_sources.sql`
validates those constraints in its own transaction. Deploy in the usual order:
migrations, then workers, then the API, then the web app. Older workers and
APIs ignore the new table and columns: an older worker gives Azure and GCP
identities nothing and, where external IDs are turned on, tries a web
identity AWS role with its external ID, which the role refuses, so the turn
shows a notice and runs without AWS keys. An older API cannot connect the
new sources and skips their connections when listing. An older web app
cannot open the Secrets page once a cloud secret store connection exists, so
deploy the web app in the same rollout as the API (open tabs reload onto the
new build after the deploy, see `OPENGENI_DEPLOYMENT_REVISION`), and connect
cloud secret stores only once it is out. Before rolling the web app or the
API back below this release, disconnect the cloud secret store connections,
which also unlinks their vaults. An older API's `PUT /aws-role` (where external
IDs are turned on) replaces a web identity role's ARN but keeps its mode, so
save web identity AWS roles only once no older API replica serves traffic,
and before rolling the API back, switch them to an external ID or remove them.
Other settings saved meanwhile stay and work again after the next upgrade.

Nothing new is configured: Opengeni signs workspace tokens with the
organization identity issuer key, so `OPENGENI_PUBLIC_BASE_URL` must be set and
its issuer paths (`/v1/organizations/<id>/identity/.well-known/openid-configuration`
and `/jwks.json`) reachable by AWS and Azure. The worker and the API need
HTTPS egress to `login.microsoftonline.com`, `sts.googleapis.com`,
`iamcredentials.googleapis.com`, `sts.<region>.amazonaws.com` and the secret
store endpoints (`secretsmanager.<region>.amazonaws.com`,
`<vault>.vault.azure.net`, `secretmanager.googleapis.com`). Web identity AWS
roles need neither `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED` nor an AWS identity
on the worker. [Credentials](credentials.md#cloud-identities) owns the
customer setup.

An install without a public address sets `OPENGENI_IDENTITY_ISSUER_URL` (API
and worker) to a public bucket's URL and `OPENGENI_IDENTITY_ISSUER_BUCKET`
(API) to that bucket, which Opengeni's file storage identity can write; the
issuer's two documents are then published there and nothing else needs to be
reachable from outside. See
[private installs](credentials.md#private-installs-a-static-issuer).

## Workspace deletion cleanup outbox (1908)

`1908_workspace_deletion_cleanup_outbox.sql` is rolling: it adds the
`workspace_deletion_cleanup_outbox` table and its queue wake trigger. Older
API processes never read it and keep removing a deleted workspace's Site SQL
databases and stored files best effort, as before; new ones record them in
the deletion transaction and retry until they are gone
([Site Data](site-data.md#workspace-deletion)). No configuration is needed.
Workspaces deleted before the upgrade are not backfilled: their rows had
already cascaded, so there is nothing left to record.

Deploy the Site gateway with or before this API release. The API now counts
a Site SQL database of a deleted workspace (and of a closed account or
organization) as removed only when the gateway confirms that no copy of it is
left, which earlier gateway releases do not say; until the gateway is
updated, those records stay and are retried, and nothing is lost.

## Workspace archive retirement (2036)

`2036_sandbox_archive_retirements.sql` is rolling: it adds the private
`opengeni_private.sandbox_archive_retirements` ledger and the definers the
sandbox reaper uses to retire workspace archive tars nothing references any
more. It grants nothing: as with other new definers, the previous release
would reject the grant, so a later release grants them to the runtime. Until
then the sweep reports itself unavailable.

The sweep is off by default. `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT=preview`
records unreferenced archives without deleting anything; `enforce` also
deletes the ones unreferenced for `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS`
(default 7 days, at least 1). `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS`
(default 24 hours, at least 6) keeps fresh objects out. Set them on the control
worker; the deployment tooling passes them through with the other sandbox
lifecycle settings. The object storage backend must support listing
(`s3-compatible`, `aws-s3`, `azure-blob` and `gcs` do). Run preview for at
least the quarantine, check `bun run operator:sandbox-archive-retirement-summary`,
then switch to enforce. See
[workspace archive storage](workspace-archive-storage.md#retiring-unreferenced-archives)
for what counts as referenced and why a deleted archive cannot be needed.

Enable enforce only on a deployment whose `sandbox-archives/v1/` prefix no other
deployment writes. Keys of accounts the database does not have are always left
alone, but a copy of the same database (a staging environment restored from
production, for example) sharing the bucket would see the original's newer
archives as unreferenced.

`2050_sandbox_archive_observation_storage.sql` is rolling: it replaces the
observing definer in place (same signature, still withheld) so that it also
returns the bytes of each class and why nothing names each unreferenced
group. The API image now ships `operator:sandbox-archive-retirement-dry-run`
and `operator:sandbox-archive-retirement-summary` (run them from `/app`), and
each completed listing cycle publishes the
`opengeni_sandbox_archive_storage_*` gauges.

`2081_sandbox_archive_retirement_runtime_grant.sql` is rolling: it grants the
runtime the six retirement definers 2036 created withheld. The sweep then
works in `preview` and `enforce`, and the dry run and summary run as the
runtime from an API pod. It enables nothing by itself: retirement stays off
until `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT` says otherwise.

## Terraform Registry MCP Docs

The Helm chart can deploy an optional, cluster-internal HashiCorp Terraform MCP
server for authoritative Terraform Registry documentation:

```bash
helm upgrade --install opengeni deploy/helm/opengeni \
  --namespace opengeni \
  --set terraformMcp.enabled=true \
  --set secret.existingSecret=opengeni-runtime
```

This renders a `ClusterIP` service at
`http://<fullname>-terraform-mcp:8080/mcp`. For a release named `opengeni`, the
default service name is `opengeni-terraform-mcp`. Register it in
`OPENGENI_MCP_SERVERS`, for example:

```json
[
  {
    "id": "terraform-registry",
    "name": "Terraform Registry Docs",
    "url": "http://opengeni-terraform-mcp:8080/mcp",
    "cacheToolsList": true
  }
]
```

Then select it per session with an explicit tool reference such as
`{"kind":"mcp","id":"terraform-registry"}`. The chart does not wire a Terraform
Enterprise token or other provider credential into this server; it is a
registry-docs endpoint only.

## Document embeddings

Knowledge indexing, semantic Knowledge search and tool-search ranking send text
to one embeddings endpoint. Knowledge-drop curation
(`OPENGENI_DOCUMENT_CURATION_*`) sends the start of a dropped document to a chat
model at the same address with the same credential, unless it has its own.

`OPENGENI_DOCUMENT_EMBEDDING_PROVIDER` defaults to `openai`, which means any
OpenAI-compatible embeddings API. Requests are not sent without a configured
credential, but Opengeni does not verify that a key belongs to the selected
endpoint before sending text. The first matching rule selects both:

1. `OPENGENI_DOCUMENT_EMBEDDING_AUTH=deployment_identity`: the Azure OpenAI
   resource in `OPENGENI_DOCUMENT_EMBEDDING_BASE_URL`, signed in to as the
   deployment's own Microsoft Entra identity. Without that identity or the
   base URL, embeddings are unavailable and no other key is tried.
2. `OPENGENI_DOCUMENT_EMBEDDING_API_KEY` or
   `OPENGENI_DOCUMENT_EMBEDDING_BASE_URL` is set. The key is the embedding key,
   else the OpenAI key (`OPENGENI_OPENAI_API_KEY` or `OPENAI_API_KEY`), else the
   Azure OpenAI key. The address is the embedding base URL, else the OpenAI
   base URL (`OPENGENI_OPENAI_BASE_URL` or `OPENAI_BASE_URL`), else
   `OPENGENI_AZURE_OPENAI_BASE_URL`, else OpenAI's public API.
3. `OPENGENI_OPENAI_PROVIDER=azure`: the Azure OpenAI resource configured for
   chat (`OPENGENI_AZURE_OPENAI_BASE_URL`, or the endpoint and chat deployment),
   with its API key or static token. A keyless chat sign-in
   (`OPENGENI_AZURE_OPENAI_AUTH_MODE` set to `managed_identity`,
   `workload_identity` or `deployment_identity`) does not sign embedding
   requests, so with neither a key nor a static token embeddings are
   unavailable and nothing is sent; use rule 1 to embed as the deployment's
   identity.
4. Otherwise the OpenAI key and base URL; OpenAI's public API when there is no
   base URL.

A key without a base URL means OpenAI's public API
(`https://api.openai.com/v1`). That includes `OPENGENI_DOCUMENT_EMBEDDING_API_KEY`
set on its own beside an Azure OpenAI chat resource configured by endpoint and
deployment. For Azure OpenAI or a gateway, always set
`OPENGENI_DOCUMENT_EMBEDDING_BASE_URL` together with the key. An `OPENAI_API_KEY`
in the API or worker environment counts as an OpenAI credential.

What three common self-hosted setups do:

| Setup | Where text goes | What you see |
| --- | --- | --- |
| No embedding key, no OpenAI key, and Azure OpenAI is not the built-in provider (models come from console connections, subscriptions or another provider) | Nowhere. The request is refused before a client exists. | The control worker logs once after start: `Knowledge indexing is idle: no document embedding credential is configured`, with the settings to set. Index jobs stay queued. Knowledge search answers with `searchMode: "keyword"` and `fallbackReason: "provider_unavailable"`; tool search ranks by keywords. |
| Azure OpenAI is the built-in chat provider (`OPENGENI_OPENAI_PROVIDER=azure`), signed in with a key or static token, and there are no embedding settings | Your Azure OpenAI resource, at the chat address. It can work only when that address is the `/openai/v1` URL and the resource has a deployment named like `OPENGENI_DOCUMENT_EMBEDDING_MODEL`. Otherwise Azure refuses the request, because the chat deployment does not embed. With a keyless chat sign-in (`OPENGENI_AZURE_OPENAI_AUTH_MODE`) nothing is sent, as in the first row. | The control worker logs the endpoint once (`Knowledge text is embedded by a remote provider`). A refusal shows as repeated `knowledge_index_embedding_failed` warnings with the HTTP status, and search falls back to keywords. |
| A private OpenAI-compatible gateway | The gateway, when it is `OPENGENI_DOCUMENT_EMBEDDING_BASE_URL` (with `OPENGENI_DOCUMENT_EMBEDDING_API_KEY`), or when it is the deployment's OpenAI base URL and key. It must serve `POST /embeddings` for the configured model and accept the `dimensions` parameter. | The same endpoint log line. |

The endpoint log line carries the address without credentials or a query
string. Neither state appears in `/readyz` or the console: a deployment without
embeddings is healthy and Knowledge keeps working by keyword.

`OPENGENI_DOCUMENT_EMBEDDING_PROVIDER=deterministic` computes placeholder
vectors in process and sends nothing. It is for tests and offline development
and does not rank by meaning.

### Knowledge indexing throughput

The control worker builds the Knowledge vector index in passes. A pass works in
rounds: each round claims a few jobs, taking turns between organizations, and
sends one embedding request per job. The pass keeps starting rounds until
nothing is due or its time budget is spent, so a large import is worked on
continuously instead of once per 15-second maintenance tick. Only one pass runs
at a time in a deployment, whatever the number of control workers.

| Setting | Default | Range | Meaning |
| --- | --- | --- | --- |
| `OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND` | 4 | 1 to 20 | Jobs claimed per round. One of them is always the job that has been due longest; the other places take turns between the organizations that have due work. |
| `OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST` | 32 | 1 to 64 | Chunks of one entry sent in one embedding request and stored in one transaction. |
| `OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS` | 180000 | 0 to 240000 | How long one pass keeps starting rounds. `0` runs one round per pass (under a cap, each of its requests still waits for its own chunks). The upper bound is half a minute before the pass's hard stop (see "Time bounds of a pass" below); a larger value is rejected at startup. |
| `OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE` | 256 | 0 to 1000000 | Long-run cap on the chunks Knowledge indexing sends to a remote embedding endpoint per minute; any 60 seconds may hold this plus one round (below). Each request waits until the cap allows its own chunks. Raise it up to your provider's embedding quota; `0` removes the cap (unlimited). |

Knowledge uses excerpts of up to 1,200 UTF-16 code units and adds the entry
title to each content excerpt, so one embedding input can be longer than 1,200
code units. `OPENGENI_DOCUMENT_CHUNK_SIZE` does not change this; it applies to
uploaded documents only. Actual token usage depends on the text, so measure
representative inputs when sizing provider headroom; requests are sent one at a
time. The cap is a configured long-run limit, not a promise that embedding
usage stays where it was: indexing now uses the cap whenever work is due. When
you size the provider's headroom, use the burst bound below (the cap plus one
round, 384 chunks in any 60 seconds with the defaults) and leave room for
semantic search and tool search, which use the same endpoint. Operators can
raise the cap up to their provider's embedding quota (the endpoint's token rate
limit); `0` removes it (unlimited). The arithmetic:

- Before this setting existed, a pass embedded at most 2 jobs every 15 seconds,
  each with at most 32 chunks: 256 chunks per minute only when every job was a
  full 32 chunks. A backlog of one-chunk notes went at 8 chunks per minute.
- With the defaults the cap is the long-run limit: 256 chunks per minute, or
  15,360 per hour, whatever the size of the entries. A backlog of short notes
  is therefore indexed far faster than before, and uses the endpoint
  correspondingly more. The work also takes turns between organizations and
  keeps going between maintenance ticks.
- A raised cap is also bounded by the endpoint's latency, because requests are
  sequential: at one second per request of 32 chunks that is about 1,900
  chunks per minute.
- A rate-limited or failing endpoint ends the pass at once, after one attempt.
  The failed job retries on its own backoff (5 seconds doubling to one hour)
  and the next pass starts at the next maintenance tick.

How the cap is kept. The cap allows one chunk at fixed instants of the wall
clock (about every 234 ms at 256 chunks per minute). A pass starts with no
allowance and earns one chunk for each instant that passes while it runs. It
never holds more than one round (jobs per round times chunks per request):
instants that pass while it already holds a round are lost. Each request waits
until the pass holds that request's own chunks, then takes them out at the
moment it is sent; it never takes more than is held. A job waits only after
every database and billing gate has passed (funding, review, usage limits, the
EU route), so a job that will not be sent is deferred at once and never delays
the jobs after it in its round. When a job may be sent but its chunks are not
held yet, its transaction is rolled back, so nothing the gates wrote is kept
(not even the billing mode frozen for the job's generation). It waits outside
the transaction, then takes the usage lock again and runs every gate again in
the transaction that sends the request and stores its result. A
wait holds the round's job leases but no database transaction or usage lock. A
one-chunk note waits for one instant, not for a round. Nothing is stored between passes: because only one pass runs at a time
and a new pass starts with nothing, each instant is counted by one pass only,
whichever control worker runs it and however the previous pass ended.

The bound: in any 60 seconds, Knowledge indexing sends at most the cap plus one
round, 384 chunks with the defaults (256 plus one round of 4 jobs of 32
chunks), whatever delays occur between a claim and its requests. Over longer
periods it averages at most the cap. A request counts at the moment the worker
hands it to the provider client. Semantic search and tool search use the same
endpoint and are not counted.

What follows from the design:

- A pass claims its first round at once. Each request then waits for its own
  chunks: about a quarter of a second for a one-chunk note at the default cap,
  and up to 7.5 seconds for a full request of 32 chunks when the pass holds
  nothing. A request never waits more than a minute, because a request is
  never more than a minute of the cap. A pass that could not send a full
  request before its budget ends claims no further round
  (`ended="rate_limit"`), and the next maintenance tick starts a new one.
- A round never sends more than one minute of the cap. A cap below the
  configured round shrinks the embedding requests and keeps the jobs, because
  each job in a round is an organization's turn: a cap of 32 with the defaults
  sends four requests of 8 chunks per minute. Below one chunk per job, fewer
  jobs are claimed.
- An indexing request is sent once. The provider client's own retries are off
  for indexing, so a rate-limited or failed request is retried only by the
  job's backoff, inside a later pass's allowance. Search requests keep the
  client's retries.
- The bound rests on one pass at a time. The pass runs as one workflow with a
  fixed identifier, which cannot be started while a run is open, and the pass
  ends itself before its activity's timeout (below). Two cases remain where a
  pass that the engine has given up on is still alive. A control worker that is
  frozen, or cut off from the workflow engine but not from the provider, for
  longer than the one-minute heartbeat timeout is not told that its pass was
  timed out until it reaches the engine again; until then it and the next pass
  both send, each inside its own allowance, and a cut-off pass stops at its own
  hard stop at the latest. And a pass blocked inside a database statement past
  the timeout cannot be interrupted there; when it resumes it sends nothing
  more. In both cases the job lease still decides who may write: a job is
  written only by the pass that holds its live lease, so no job is indexed
  twice into the store.
- Control workers are assumed to keep their clocks in step (NTP). A worker
  whose clock is ahead by some seconds can count that many seconds of the cap
  a second time at a hand-over, and a clock that is set forward fills the
  allowance at once, by at most one round. A clock that is set back earns
  nothing for the time it repeats.
- During a rolling upgrade from a release without this setting, a pass that an
  old control worker runs is not paced or counted. Such a pass sends at most 64
  chunks, and at most one starts per 15-second tick.
- The deterministic embedder computes vectors in process and is not paced.

Time bounds of a pass. A pass runs as one activity with a five-minute timeout,
and it ends itself before that timeout so that it is over before the next pass
can start. Three times are counted from the start of the activity, in this
order:

| Time | At | What happens |
| --- | --- | --- |
| Pass budget | `OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS`, at most 4:00 | No further round starts. The pass reads the clock immediately before every claim. A round claimed earlier keeps sending, its requests still waiting for the cap. |
| Hard stop | 4:30, fixed | No further embedding request starts, the request in flight is aborted, and every job the round had claimed but not finished is released (`ended="hard_stop"`). |
| Activity timeout | 5:00, fixed | The workflow engine cancels the activity and may start the next pass. |

The half minute between the largest budget and the hard stop is what a round in
flight gets to finish in; a round claimed late whose requests are still waiting
for the cap at the hard stop releases the jobs it has not sent. The half minute
between the hard stop and the timeout is for the stopped pass to release its
jobs and return. Only the budget is
configurable: the hard stop and the timeout are constants
(`packages/core/src/workflow-activity-options.ts`), startup rejects a budget
above 240000, and the pass clamps one that reaches it any other way. The same
stop happens at once whenever the activity is cancelled (worker shutdown, a
timeout): the pass checks for cancellation and for the hard stop immediately
before every claim and every embedding request.

A released job goes back to the queue due at once, with its lease gone, no
backoff and no failed attempt counted (`outcome="released"`). Releasing uses the
queue's existing "more to do" step, which also clears the attempt count of a
job that had failed earlier, so that job's next failure starts its backoff from
the beginning. An aborted request is not a provider failure: the job is
released like the others and nothing is logged against the provider. Its chunks
were sent, so they stay counted against the cap, and the next pass sends them
again. What happened to the request decides, not the time at which the pass
gets to handle it: a request the provider answered before the stop is stored,
or fails with its backoff and its counted attempt, even when the stop arrives
while that is being written; only a request the pass did not send, or cut short
while it was pending, releases its job. With a provider so slow that rounds reach the hard stop, lower
`OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND` or the budget.

Every gate of a batch is unchanged and still runs per batch: paid-embedding
funding and credit checks, usage allowances, the monthly indexed-chunk limit and
EU residency. A pass also ends when a whole round embedded nothing (every
claimed job was waiting for funding, review, a limit or an EU route), so waiting
jobs are not cycled.

Metrics (control worker, content-free, no organization or workspace labels):
`opengeni_knowledge_index_chunks_embedded_total`,
`opengeni_knowledge_index_jobs_total{outcome}` (`completed`, `advanced`,
`deferred`, `unavailable`, `released`),
`opengeni_knowledge_index_passes_total{ended}` (`drained`, `budget`,
`rate_limit`, `no_progress`, `provider_failure`, `cancelled`, `hard_stop`), the
gauge
`opengeni_knowledge_index_oldest_due_wait_seconds` (how long the oldest due job
had been due at the latest claim; 0 when that claim found nothing) and the gauge
`opengeni_knowledge_index_due` (1 while the 15-second maintenance check sees any
due job). A backlog shows as `ended="budget"` or `ended="rate_limit"` passes
with a growing oldest wait;
`rate(opengeni_knowledge_index_chunks_embedded_total[5m])` is the throughput.
The number of due jobs is not exported: counting them needs a new database
routine for the runtime role, which a rolling release cannot add in one step
(see [expand and contract](migrations-expand-contract.md)). The counters are
process-local: aggregate with `sum` across control workers.

### Azure OpenAI embeddings

Create an embedding deployment (for example `text-embedding-3-large`) on the
Azure OpenAI resource and set, on the API and both workers:

```dotenv
OPENGENI_DOCUMENT_EMBEDDING_BASE_URL=https://RESOURCE.openai.azure.com/openai/v1
OPENGENI_DOCUMENT_EMBEDDING_MODEL=YOUR_EMBEDDING_DEPLOYMENT_NAME
OPENGENI_DOCUMENT_EMBEDDING_DIMENSIONS=3072
```

The model is the Azure **deployment name**. The dimensions must be a size the
deployed model returns (3072 is the default and the size of
`text-embedding-3-large`).

Then choose one sign-in:

- **Key.** Put `OPENGENI_DOCUMENT_EMBEDDING_API_KEY` in the runtime Secret.
- **The deployment's own identity**, for a resource with key sign-in turned
  off. Set `OPENGENI_DOCUMENT_EMBEDDING_AUTH=deployment_identity` and give the
  pods the standard Azure identity variables: `AZURE_TENANT_ID` and
  `AZURE_CLIENT_ID` with `AZURE_FEDERATED_TOKEN_FILE` (AKS workload identity
  sets all three) or `AZURE_CLIENT_SECRET` (an app registration). The identity
  needs the **Cognitive Services OpenAI User** role on the resource. Requests
  carry a cached Entra token and no key. Curation inherits the token only when
  it uses the same base URL. The keyless Azure OpenAI notes in
  [model providers](model-providers.md) cover mounting the projected token. The
  chat provider's `OPENGENI_AZURE_OPENAI_AUTH_MODE` is a separate setting and
  does not sign embedding requests.

## Connected Machines

A Connected Machine is a user-owned computer (a laptop, workstation, or server,
including macOS) enrolled as a first-class primary compute backend
(`OPENGENI_SANDBOX_BACKEND=selfhosted`). When a session turn targets a Connected
Machine, the platform establishes the machine session directly and routes tool
execution to the agent running on that machine over a NATS request/reply control
plane. No cloud sandbox box is created for that turn, no platform-minted GitHub
token is distributed to the machine (it uses its own local git credentials), and
repositories are not cloned onto it by the platform; the working directory is
chosen per session.

This is a separate, optional deployment surface. It is gated OFF by default;
existing deployments are completely unaffected unless an operator enables it.

### Enable flag

The whole feature is gated by `OPENGENI_SANDBOX_SELFHOSTED_ENABLED` (default
`false`). While it is off, the enrollment routes return `404` — the surface does
not exist for the deployment — and the `selfhosted` backend is inert.

### Components to deploy

Enabling Connected Machines adds two net-new deployed components plus their
ingress and secret wiring:

- **Stream relay** (`opengeni-relay` image): a stateless wss byte-pump that
  splices the agent's producer stream and the viewer's consumer stream for a
  channel (pty/desktop). Enable with `relay.enabled=true`; the chart then renders
  the relay Deployment, Service, HPA, PodDisruptionBudget, NetworkPolicy, and,
  when observability is on, a ServiceMonitor. With the default
  `relay.metricsPort` it also renders an internal ClusterIP
  `<release>-relay-metrics` Service for Prometheus. The relay holds no cluster
  state and makes no cluster egress; both the agent and the viewer dial IN
  through the ingress. Route only `/stream` and `/healthz` of the relay host to
  it.
- **NATS with auth-callout**: the machine's agent dials a NATS websocket to reach
  the request/reply control plane, authenticated per workspace by a NATS
  auth-callout responder. Use chart-managed NATS with
  `nats.authCallout.enabled=true` for the single-machine profile and
  preview/smoke stacks, or fold the same `deploy/nats/auth-callout.conf` config
  into an external multi-node NATS deployment (`nats.enabled=false`).

Both the relay and the NATS websocket need public wss ingress hosts (for example
`relay.<domain>` and `nats.<domain>`) with the long-lived-stream ingress
annotations (read/send timeouts of at least `3600` seconds, buffering off). Flip
`selfhosted.enabled=true` together with `relay.enabled=true` and the NATS
callout.

### Multi-replica relay routing

No ingress affinity, cookie stickiness, query hashing, or headless ingress backend
is required. The producer's initial registration selects a relay owner and returns
a signed, channel-bound routing hint. The agent includes that hint in the stream
descriptor; the API carries it in the viewer's public relay URL. A different relay
receiving that dial verifies the ordinary stream token and the hint, then proxies
one WebSocket hop to the owner. Pairing, replay rings, epoch fences and rate
accounting remain in the owner's existing registry. Stream bytes do not traverse
Postgres or the control-plane broker.

The chart automatically advertises each pod's IP with
`OPENGENI_RELAY_ADVERTISE_IP` and allows only same-release relay-to-relay traffic
on the stream port. Other deployments should set that variable to each replica's
private, peer-reachable IP and allow peers to reach its `OPENGENI_RELAY_BIND` port.
IP literals support IPv4 and IPv6; no peer DNS service is needed. Leaving it unset
retains standalone operation. Do not advertise an ingress or load-balancer IP.

A route names a process incarnation as well as an address, so a recycled pod IP
cannot accept the previous owner's channel. Producer reconnects retain a live
owner. If that owner is unavailable, the producer registers a replacement and
updates its stream descriptor; scoped terminal refreshes return the new route
without creating another shell. Viewers rejected by the old route refresh their
existing stream grant. As before, losing a relay owner loses its in-memory replay
tail; this is not durable terminal output storage.

Roll out the matching relay image and server/runtime first, then the agent release
that understands the additive owner-route fields. Older agents remain compatible
with standalone relays but do not supply routes for affinity-free multi-replica
pairing. Existing pre-upgrade producer channels acquire routes when re-registered.
No frontend protocol change or special ingress-controller configuration is needed.

### Viewer input on the relay

The relay enforces each viewer token's `mode` and stream binding. Every token
must name the machine and stream it opens. A `view` token only watches. Typing
into a terminal, ending its shell, and typed desktop input require a `control`
token, and every input or close must name the stream the connection opened. The
API mints terminal tokens with `control` for a viewer holding `terminal:attach`;
desktop tokens stay `view`, and the agent still applies the owner's
screen-control consent. Input from a socket that a reconnect replaced is
dropped. Roll out the API before, or together with, the relay: a relay that
enforces `mode` drops keystrokes from terminal tokens an older API minted as
`view` until the viewer refreshes its token.

### Connection lifetime on the relay

The relay ends a connection when its token expires, unless the token was renewed
on the open connection. This covers every agent, and every viewer whose token says
its client renews. An agent presents each replaced credential, and a current web
client renews about halfway to the expiry through the API, which runs the same
access check as opening a stream. Any rollout order works. An agent without
in-connection renewal is disconnected after expiry and connects again. A machine's
renewal can wait behind output that a slow viewer holds up, so the relay first reads
what the machine sent earlier: it ends the connection once the machine's socket has had
nothing to read for a second, and at the latest five minutes after the expiry. A viewer
whose client or API predates renewal keeps its connection beyond the expiry.
`opengeni_relay_expired_disconnects_total` counts the connections that ended this
way.

### Runtime-secret keys

Set these in the runtime secret (never a committed values file) when enabling
Connected Machines:

- `OPENGENI_STREAM_TOKEN_SECRET` — HMAC the relay verifies the viewer (`ogs_`)
  stream token with.
- `OPENGENI_SELFHOSTED_RELAY_TOKEN_SECRET` — HMAC the relay verifies the agent
  (`ogr_`) producer token with; may be omitted to reuse
  `OPENGENI_STREAM_TOKEN_SECRET` for both planes.
- `OPENGENI_ENROLLMENT_SIGNING_SECRET` — HMAC the control plane signs the
  enrollment bearer with (falls back to `OPENGENI_DELEGATION_SECRET`).
- `OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED`,
  `OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY` and
  `OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD` — the NATS auth-callout account
  seed/public key and the callout responder's login.
- `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED` and
  `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY` — the curve key pair
  nats-server seals authorization requests to (`nk -gen curve -pubout`). Only
  the API needs the seed.
- `OPENGENI_NATS_API_PASSWORD`, `OPENGENI_NATS_WORKER_PASSWORD` and
  `OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD` — each component's own NATS login
  (the user names are `OPENGENI_NATS_API_USER`, `OPENGENI_NATS_WORKER_USER`
  and `OPENGENI_NATS_ARTIFACT_OUTBOX_USER`; the chart sets them).
- `OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY` — the Ed25519 private key (PKCS#8
  PEM, or its base64 body) the API and workers sign control requests to
  machine agents with.

`OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD`, the shared login of earlier
releases, is only read while upgrading (see NATS least privilege below).

### NATS least privilege

Every component signs in to NATS as its own user and may publish and subscribe
only the subjects it uses (`packages/events/src/nats-permissions.ts`; the chart
ships the same lists as `files/nats-permissions.json`):

| User | May use |
| --- | --- |
| `auth` (callout responder) | read `$SYS.REQ.USER.AUTH`, answer each request once |
| `api` | session and workspace live events, the compute agent gateway, Codemode dispatch, Office relay, editable-artifact hints, its reply inboxes |
| `worker` (both tiers) | session and workspace events, Connected Machine control requests and op streams, Codemode dispatch, its reply inboxes |
| `artifact-outbox` | publish editable-artifact hints only |

No user but `auth` may touch `$SYS`, so no component sees the bearers machines
present when they connect, and those authorization requests are sealed to the
API's curve key (`xkey`). A machine agent may use only its own process
subjects and answers each request delivered to it once, through a NATS response
permission; it can neither read nor write any other reply inbox. The API and
workers sign every control request they send to a machine agent; once a
deployment enforces signatures, agents learn the verification key at enrollment
and credential renewal and refuse unsigned requests.

**Upgrading an existing deployment.** Older pods sign in with the shared
`control` login and cannot open sealed requests, so the chart moves in two
`helm upgrade` steps and keeps old and new pods working at every point:

1. Make sure the runtime Secret has the new keys:
   `OPENGENI_NATS_API_PASSWORD`, `OPENGENI_NATS_WORKER_PASSWORD`,
   `OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD`,
   `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED`,
   `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY` and
   `OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY`. With `generatedSecrets.enabled`
   the chart adds them before anything starts. Otherwise an upgrade never
   fails for lack of them, and the `helm upgrade` notes name what is missing:
   without the three passwords every component stays on the shared `control`
   login (now restricted); without the xkey pair the release stops at step 2;
   without the signing key the API and workers send unsigned control
   requests and agents are never told to refuse them, while everything else
   moves on. The next upgrade after you add them moves on. The
   render fails, naming the keys, on a fresh install, when the release already
   uses what a key enables (for the signing key: when its agents already
   refuse unsigned requests), when a setting below is forced on, or when the
   shared `control` login is missing too. Renders without cluster access can't
   see the Secret, so there the keys must exist before the first sync. A
   setting turned off (`xkey: false`, `controlSignatures: false`) needs no key.
   If the artifact outbox dispatcher reads a separate
   `artifactOutboxDispatcher.credentialsSecret`, put
   `OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD` there too, with the same value;
   until it is there, components stay on the shared login. The
   setting `artifactOutboxDispatcher.natsControlPasswordSecretKey` is now
   `natsPasswordSecretKey`; remove the old one from your values.
2. `helm upgrade`. NATS restarts with the component users and keeps the shared
   `control` login, now limited to the components' subjects and without
   `$SYS`. New pods sign in as their own component and sign control requests;
   older pods keep working until they are replaced. `xkey` and signature
   enforcement stay off.
3. When that rollout has finished (`kubectl rollout status` for the API,
   worker, worker-turns and artifact outbox dispatcher Deployments, and no
   older pod still terminating), `helm upgrade` again with the same values.
   The chart sees that every client pod runs this release, drops the shared
   login, turns on `xkey` and, once every pod holds the signing key, tells
   agents to enforce signatures; machines pick up the key at their next
   credential renewal or enrollment. Later upgrades stay in this state.
   Signatures wait for pods that hold the signing key whatever
   `controlSignatures` was: a key added later, or a release that ran with
   `controlSignatures: false`, takes one upgrade to roll out pods that sign
   and the next to enforce. Earlier chart versions marked releases as being
   in this state without the signing key (on NATS you run yourself, or with
   `controlSignatures: false`), so those pods may never have signed; only a
   release whose agents already enforce signatures needs the key to upgrade.
4. Optionally delete `OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD` from the
   runtime Secret.

The chart decides between steps 2 and 3 by looking up the live Deployments,
their pods, the runtime Secret and its own ConfigMap (`nats.authCallout.legacyControlUser`,
`nats.authCallout.xkey` and `selfhosted.controlSignatures`, all `auto`), so
the identity running `helm upgrade` needs to get Secrets, ConfigMaps and
Deployments and list Pods in the namespace. Renders without cluster access
(`helm template`, Argo CD, Flux with offline rendering) look like a fresh
install, so set `legacyControlUser: true`, `xkey: false` and
`controlSignatures: false` for the first sync and, after it has rolled out,
`legacyControlUser: false`, `xkey: true` and `controlSignatures: true`.

Rolling back below this release after step 3 leaves machines holding a
verification key that older senders do not sign for: they refuse control
requests until their next credential renewal. Set
`selfhosted.controlSignatures: false` and let machines renew before rolling
back.

**NATS you run yourself.** Fold the users and permissions from
`deploy/nats/auth-callout.conf` (generated from the same source) into your
server, in the same two steps: first add the component users beside a
`control` user limited to `legacyControl` from `files/nats-permissions.json`
and set `OPENGENI_NATS_API_USER`, `OPENGENI_NATS_WORKER_USER` and
`OPENGENI_NATS_ARTIFACT_OUTBOX_USER` in config; once every pod runs this
release, remove `control`, add `xkey` and set
`OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED=true`. nats-server reads an
empty `allow` list as no limit, so write an empty list as `deny: [">"]`.

The API and the workers read the same runtime Secret; the chart blanks the
other components' NATS secrets in each pod's environment, which keeps them out
of ordinary reach but is not a hard boundary between those two components.

Non-secret wiring goes in config/values: `OPENGENI_SELFHOSTED_NATS_URL` and
`OPENGENI_SELFHOSTED_RELAY_URL` (the public wss URLs the agent dials, matching the
ingress hosts; both are returned to the agent as connect info at enrollment)
plus the callout account/user names. The relay process itself listens on
`OPENGENI_RELAY_BIND`, and serves `GET /metrics` only on
`OPENGENI_RELAY_METRICS_BIND` when that is set (see Service endpoints below).
The relay's non-secret tuning
knobs are `OPENGENI_RELAY_RING_FRAMES`, `OPENGENI_RELAY_RING_BYTES`,
`OPENGENI_RELAY_SPLICE_BUFFER`, `OPENGENI_RELAY_SPLICE_BUFFER_BYTES`,
`OPENGENI_RELAY_STALL_TIMEOUT_SECS`,
`OPENGENI_RELAY_RATE_BURST_BYTES`, `OPENGENI_RELAY_RATE_BYTES_PER_SEC`, and
`OPENGENI_RELAY_PAIR_TIMEOUT_SECS`. The two ring settings bound what each channel
direction keeps for replay after a reconnect: the most recent 1024 frames or
16 MiB of frame data, whichever is reached first. A desktop, browser or computer
view keeps only its newest picture. A terminal that has been both quiet and
unwatched for the pair timeout (120 seconds) is always cut to its last 64 KiB. When
all channels together keep more than 256 MiB, terminals that still print but have
been unwatched for that long are cut the same way, in the workspace that keeps the
most first; at this step a workspace that keeps no more than an equal share gives up
nothing. Above 320 MiB shares no longer count and any terminal nobody is watching
can be cut. Watched terminals and all connections stay as they are.
`opengeni_relay_replay_bytes` reports the total. The two splice settings bound
what waits to be written to one connection (256 messages or 4 MiB). At that bound
a picture stream drops its oldest waiting frames and keeps the newest; terminal
output and all input are never dropped, and the relay stops reading from the
sender until there is room. A connection that takes nothing for the stall timeout
(10 seconds) while terminal data or input waits is disconnected, so its sender
continues, and resumes from the replay buffer when it reconnects. A slow connection
that keeps reading stays connected: the relay sends it regular WebSocket pings, and
each answer counts as taking data. A proxy in front of the relay must pass pings and
their answers through, or answer them itself. A missing token secret makes the relay reject
every connection (fail-closed).

### Agent binary distribution

The machine agent is served from the control plane itself. The API exposes the
install script and the per-deploy agent binary at auth-exempt paths
(`/install.sh`, `/install.ps1`, `/uninstall.sh`, and `/agent/*`), so
`curl -fsSL https://<host>/install.sh | sh` installs the exact agent build that
matches the running control plane (the per-SHA binary baked into the API image),
and the served script defaults enrollment to that same public origin. A configured
`OPENGENI_API_URL` still overrides it, so this works with no dependency on an
external CDN. See [the deployment's own address](#the-deployments-own-address)
for which origin that is. A public release archive is the fallback for other OS/arch assets
and the self-update channel. Route these paths (and an optional `get.<domain>`
host) to the `api` service in the ingress. Without `OPENGENI_PUBLIC_BASE_URL`, a
script fetched from `get.<domain>` also enrolls the machine there, so that host
must route the whole API (enrollment included), not only the install and
`/agent/*` paths; otherwise set `OPENGENI_PUBLIC_BASE_URL` to the API origin
machines can reach.

`/agent/latest/<asset>` is a compatibility route backed by the immutable
versioned release selected by `OPENGENI_AGENT_STABLE_VERSION`. Unset, it is the
agent release of the control plane's own source tree (the `agent/Cargo.toml`
version it was built from), so Windows and macOS installs and the stable update
channel advance with each control-plane deploy, matching the baked Linux agent.
An image built from an agent release commit serves that release once its
release workflow has published it. An API that runs without that file (for
example from the published npm package) and without the setting has no stable
release: `/agent/latest/<asset>` and the stable manifest answer 404 and no
automatic update is requested. `OPENGENI_AGENT_RELEASES_BASE_URL` selects
the archive origin. Pin, promote or roll back the stable channel by setting the
version only after the corresponding `agent-v<version>` release and its signed
assets exist; never move or delete an agent release tag. A baked asset still
takes precedence so a deployed control-plane image serves its release-coherent
binary directly.
The Agent Release workflow publishes that release when a push to `main`
changes `agent/Cargo.toml` to a version without an `agent-v<version>` release,
so raising the agent version is enough. A tag left without a release fails the
run until that tag's workflow is re-run. Its protected environment still
approves each publication, and a pushed tag or a manual dispatch still works.
Explicit `/agent/v<version>/<asset>` binary and signature requests always use
that immutable archive release; a baked canary cannot override a version pin.
Linux canary builds use `scripts/bake-agent.sh`, whose build identity
(`OPENGENI_RUNTIME_BUILD_ID`) is the digest of the agent's own inputs: the
Rust workspace, scripts and pins by content, browserd as Bun bundles it (so a
change to a shared package or dependency counts only when browserd uses it),
the rustc, Cargo and Bun that compile them and any compile-affecting
environment. `scripts/bake-agent.sh inputs --paths` lists the tracked paths
involved, and a bake refuses uncommitted changes to them. When CI has an
earlier bake of the same digest that the release key signed (kept in the
Actions cache), it stages that bake's exact bytes instead of compiling, and the
API image keeps the agents and their checksums in a layer of their own, so a
commit that changes nothing the agent is built from ships the same layer
rather than about 185 MB of new agents. Signatures stay in the closure layer and
are rewritten by every signing step. The release jobs install the build and signing
tools at the exact versions pinned in `scripts/install-agent-build-tools.sh`,
run `scripts/bake-agent.sh build` without the signing key, and give
`OPENGENI_AGENT_MINISIGN_KEY` only to a final `scripts/bake-agent.sh sign`
step, which runs nothing but the pinned signer over the already-built,
checksummed assets. The signed agent embeds matching browserd, the
pinned browser driver, and the native computer helper; adjacent helpers from
another download are not its default runtime. Only the agent is baked, so the
image carries no standalone helper copies. The image gate requires the agent
plus its checksum and signature for each architecture. The API serves a
complete baked target or falls back when that whole target is absent; a partial
baked target returns 503 rather than combining image and archive assets. For a
baked target, standalone helper requests return 404, and `install.sh` then
installs the agent alone, which writes out its embedded helpers on first use.
The same deployment serves signed `/agent/stable/manifest.json` and
`manifest.json.minisig` routes so an enrolled agent updates through a control
plane it already trusts instead of depending on public DNS. Beta is independent
and unavailable unless `OPENGENI_AGENT_BETA_VERSION` points at an existing signed
immutable release.

Live machines that support self-update follow their channel's promoted build
automatically. A Windows agent reporting that its app package manages updates
instead follows the version shipped in the app (see [Connected Machines](connected-machines.md)). An update,
automatic or "Update now", targets only a release whose signed manifest exists
on the release archive: the API checks `manifest.json` on
`OPENGENI_AGENT_RELEASES_BASE_URL` first (HEAD, or a one-byte GET when the host
refuses HEAD). A pinned version is used as set. Unpinned, the source tree's
agent version is raised when an agent change lands, before its release workflow
publishes it, so until it is published updates target the newest published
patch release below it (looking back at most 16 versions; a new minor or major
version has none to fall back to). When the archive cannot be reached, no
update is requested until it can, and the API logs a warning at most every 15
minutes. `/agent/latest/<asset>`, `/agent/stable/manifest.json` and the
Machines page name the same published release. A machine running an older
build is asked to update from its next heartbeat; the agent applies the update
only at an idle point, so accepted work is never interrupted. An older agent
that postpones because it is busy is asked again every 10 minutes, and an
unanswered request is re-sent under the same operation after 10 minutes. Other
retryable failures, such as a failed download, back off: 10 minutes after the
first, doubling after each further failure for the same release, up to 6
hours. A non-retryable failure waits for a newer promotion or an explicit
"Update now".

An agent older than 0.1.58 closes its managed browsers when it updates. The
automatic updater waits for a moment when none of those browsers belongs to a
session with a turn underway or waiting for input within its turn (open but
idle browsers do not hold it, and they close). Once browsers in use have held
the update for a day, they get a closing time 30 minutes later: every browser
observation an agent gets from that machine until then says when its browser
will close, and the update is requested at that time. A busy agent that
refuses it is asked again under the same announcement for 30 minutes. If the
update has not happened by then (the agent stayed busy, or the machine was
away), the announcement ends and the wait starts over, so agents are not told
of a closing that does not come. A non-retryable failure or a success ends the
wait. Only browsers opened in the machine's own workspace are counted and told.
Newer agents keep their browsers across an update. Automatic
updates only move machines forward: rolling the channel back to an older build
leaves newer machines alone until someone requests the older build per machine.
Macs that must first bootstrap through the whole-app installer are never updated
this way. Set `OPENGENI_AGENT_AUTO_UPDATE=false` to update only on request. The
agent fetches the release manifest from `OPENGENI_PUBLIC_BASE_URL`, so automatic
updates also need it set.

### Desktop app distribution

The API also serves the desktop app's downloads at auth-exempt paths under
`/desktop`: `/desktop/install.sh` (the macOS and Linux installer, defaulting to
this deployment's `OPENGENI_PUBLIC_BASE_URL`), `/desktop/latest/<file>` (a 302 to
that file on the current `desktop-v` release, for example
`/desktop/latest/Opengeni-mac.dmg`), and `/desktop/latest` (the release page).
The web app's account menu links to them. The current release is the newest
stable `desktop-v` tag on the `OPENGENI_AGENT_RELEASES_BASE_URL` repository,
listed over Git's smart HTTP protocol (not the rate-limited REST API, which is
only a fallback) and cached for ten minutes; set
`OPENGENI_DESKTOP_STABLE_VERSION` to pin a version, which a release host other
than GitHub requires. The lookup needs outbound HTTPS from the API to
`github.com` (and `api.github.com` for the fallback); a pinned version is
served without it. Route `/desktop` to the `api` service in the ingress.

Set `OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED=false` (default `true`) and the
API never asks the release host which release is newest. With
`OPENGENI_DESKTOP_STABLE_VERSION` set, the routes keep serving that version,
redirecting to `OPENGENI_AGENT_RELEASES_BASE_URL`, which can be a mirror you
host. Without a pin there is no release to serve, so every `/desktop` route,
the installer included, answers 404. `/v1/config/client` then reports
`desktopDownloads: false`, and the web app stops offering the desktop app: the
account menu has no download entries, and connecting a computer uses the
command, as for a server. See [Outbound lookups](#outbound-lookups).

### The deployment's own address

A deployment never hands out an install command, an install script or an
enrollment link that points at the hosted Opengeni service. Which address it
uses instead depends on who builds the command:

- **Install scripts** (`/install.sh`, `/install.ps1`). With
  `OPENGENI_PUBLIC_BASE_URL` set, the served scripts default to it. Without it
  they default to the address the request itself reached: the request's host,
  or `X-Forwarded-Host` and `X-Forwarded-Proto` from a TLS-terminating proxy.
  That address then serves both the agent download and enrollment, so a
  download-only host (one that routes only the install and `/agent/*` paths)
  needs `OPENGENI_PUBLIC_BASE_URL`.
  A script addressed that way is sent with `Cache-Control: no-store`. A host
  that is not a plain `hostname[:port]` is refused with `400` and a message
  naming the setting. Only the copies of the scripts in the repository
  (`agent/install/`), run on their own, default to the hosted service.
- **The console.** The Connected Machine card builds its command from the API
  address the console itself is using.
- **Agent and MCP tools** (`connected_machine_enroll_token`,
  `sandbox_provision` with `kind=selfhosted` outside a chat). Their request
  arrives on a worker or sandbox route, often an in-cluster name, so there is
  no usable address to derive. Without `OPENGENI_PUBLIC_BASE_URL` they refuse
  with a message naming the setting, and no enrollment token is minted.
- **Device-flow start and the machine update action** use the request's origin
  when `OPENGENI_PUBLIC_BASE_URL` is unset. Behind a TLS-terminating proxy that
  origin carries the internal `http` scheme, so set the public base URL there.
  Automatic agent updates stay off without it.

Set `OPENGENI_PUBLIC_BASE_URL` on every deployment that enables Connected
Machines. Managed access mode already requires it at startup.

Assets the image did not bake (macOS and Windows agents, pinned versions and
update manifests) redirect to `OPENGENI_AGENT_RELEASES_BASE_URL`, by default the
project's public GitHub Releases. Point it at a mirror for a deployment that
cannot reach GitHub.

### Enrolling a machine

Enrollment binds a machine to a workspace and requires the enable flag. Two paths
are supported. A signed-in member with `enrollments:read` connects an Only me
machine for themselves; a machine for the whole workspace needs
`enrollments:manage` (see [Connected Machines](connected-machines.md#connect-a-machine)).

- **Device flow**: the agent starts an enrollment
  (`/v1/enrollments/device/start`) and a workspace member approves it at the
  consent page
  (`/v1/workspaces/:workspaceId/enrollments/device/approve`).
- **Zero-click enroll token**: a workspace member mints a short-TTL enroll token
  (`/v1/workspaces/:workspaceId/enrollments/token`) that the agent redeems
  headlessly (`/v1/enrollments/token/exchange`) with no human approval — suited
  to fleet or headless provisioning.

Client SDKs surface the machine dashboard and enrollment flow through the
`@opengeni/react/machines` subpath, and target a session at a specific machine
with `CreateSessionRequest.targetSandboxId` (plus an optional `workingDir`).

## Outbound lookups

Apart from the services you configure (model providers, connectors, the
sandbox backend, object storage, email, billing, analytics), the API and the
workers make these requests to hosts you did not configure by default. Each
has a switch, so a deployment with a closed egress list can turn them off
instead of leaving them to fail:

| Lookup | Host | When | Turn off with |
| --- | --- | --- | --- |
| Public Skill search | `skills.sh` | A person browses or searches Skills in Capabilities, an agent calls `skill_search` with scope `all` or `catalog`, or a client calls `GET /v1/workspaces/:workspaceId/skills/search` | `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` |
| Public Skill preview, import and repository sync | `api.github.com`, `skills.sh` | A person previews or installs a Skill from a URL, a Plugin with a Skill component is previewed or installed, an agent calls `skill_install` with a URL, or an outside agent calls `skills_sync` with `direction: "repository"` | `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` |
| Images for the console | Any public HTTPS host | The console shows an image from outside its allowed origins through `GET /v1/image-proxy` (a picture a chat links to, a model or Plugin logo, a connector's site icon), shows the icon of a link someone added to the sidebar, or stores the icon a custom MCP server advertises when it is connected | `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` |
| Public MCP registry search | `registry.modelcontextprotocol.io` | A person searches Capabilities and chooses "Search the whole public registry", or a client calls `GET /v1/workspaces/:workspaceId/capabilities/discovery/mcp-registry` | `OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false` |
| Newest desktop release | `github.com`, then `api.github.com` (the repository of `OPENGENI_AGENT_RELEASES_BASE_URL`) | A request to `/desktop/latest` or `/desktop/latest/<file>` with no pinned version, at most every ten minutes | `OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED=false`, or pin `OPENGENI_DESKTOP_STABLE_VERSION` |

All four switches default to `true`, are validated at boot, and need no
migration or restart order: set them in the chart's `config:` map (or the deploy
environment, which every generated stack plan passes through: the Terraform
profiles into `runtime.env`, `local-kubernetes` and `single-node-kubernetes` as
Helm `config.` values) and roll the API and the workers. The registry and
desktop switches are read by the API only.

With `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` neither `skills.sh` nor
`api.github.com` is contacted for Skills, by the API or by a worker:

- The search, preview and install routes answer `404` with "Public Skill
  search and import are turned off on this deployment", as does previewing or
  installing a Plugin that has a Skill component.
- `/v1/config/client` reports `publicSkillSources: false`, and the web app
  hides the skills.sh catalog, the "From a URL" import and the Skill choice
  in the import dialog.
- The agent tool `skill_search` still searches installed Skills and says that
  public search is off (with scope `catalog`, which skips installed Skills, it
  says no search ran and points to scope `installed`); `skill_install` refuses a URL and still installs a
  built-in library entry (`library:<id>`); `skills_sync` refuses
  `direction: "repository"` and still uploads and pulls.
- Skills written or uploaded directly, the built-in library, and Skills already
  installed keep working. An installed Skill that came from a public source
  stays installed; updating it from its source is refused, and the web app
  does not offer that update.
- `OPENGENI_SKILL_IMPORT_GITHUB_TOKEN` is then unused.

With `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` the API fetches no image from
another host:

- `GET /v1/image-proxy` answers `404` without fetching, and so does the
  sidebar link icon route. `/v1/config/client` reports `remoteImageFetch:
  false`, and the web app then does not ask for those images at all.
- The console's Content-Security-Policy is unchanged, so the browser does not
  load those images from their own hosts either: nobody contacts the image's
  host. A picture a chat links to shows as its alternative text, a logo falls
  back to the monogram, and a sidebar link keeps its default icon. Images from
  object storage, uploaded files, generated images and the catalog's stored
  logos are served by the deployment itself and are unaffected.
- A console page served without the web server's content-hosting settings
  (the Vite dev server, a static host) has no image proxy and no such policy,
  so the web app enforces it itself: it loads only same-origin, inline
  (`data:`/`blob:`) and API-origin images and shows the same fallbacks for the
  rest.
- A custom MCP server's icon is stored only when the server sent it inline (a
  `data:` URI); an icon it names by URL is not requested.

The proxy exists so the console can keep a strict image policy (exact origins
only) and still show such images: the API fetches them with no cookies or
referrer, refuses private addresses, and serves them inert. Turning it off
removes the images, not the protection.

With `OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false` the registry is never
contacted. The search route keeps its response shape and answers an empty
`items` list, the web app stops offering the registry search, and
`/v1/config/client` reports `mcpRegistryDiscovery: false`. The stored catalog
(curated connections and the imported snapshot, including its Community
entries), custom connections and everything already connected are unaffected.

[Desktop app distribution](#desktop-app-distribution) describes the desktop
switch.

Other requests to fixed public hosts are described where their feature is:
the [breached-password check](#breached-password-check)
(`api.pwnedpasswords.com`, `OPENGENI_MANAGED_AUTH_BREACHED_PASSWORD_CHECK`),
the Connected Machine agent release check on the
`OPENGENI_AGENT_RELEASES_BASE_URL` host (pin `OPENGENI_AGENT_STABLE_VERSION`
to skip it), and the catalog import job's logo downloads (off by default,
`catalogImport.skipLogos`). A Plugin manifest, a custom MCP
server and an API integration are fetched from the address the person enters.

## Security Boundary

Opengeni separates deployment edge access from product access. `OPENGENI_AUTH_REQUIRED=true` is an optional deployment shared-key boundary for smoke tests and simple self-hosting. It is not the tenant model and it does not create users, accounts, workspaces, or billing state. Set `OPENGENI_ACCESS_KEY` through a Kubernetes Secret, ExternalSecret, or provider secret manager; ordinary clients send it as `x-opengeni-access-key`. A valid first-party delegated bearer may enter the `/v1` product API without carrying that static key, but the normal access resolver and attempt fences still enforce its exact embedded authority. Deployment-only surfaces continue to require the static key.

Product access is controlled by `OPENGENI_PRODUCT_ACCESS_MODE`:

- `local` bootstraps a local default account/workspace.
- `configured` supports self-hosted embedded deployments with delegated bearer tokens or the deployment shared-key boundary.
- `managed` uses Better Auth for browser human auth, Opengeni-owned API keys for product/API access, Stripe prepaid credits, usage, limits, and local entitlement mirrors.

Configured deployments using `OPENGENI_AUTH_REQUIRED=true` reuse
`OPENGENI_ACCESS_KEY` to sign internal first-party delegation when
`OPENGENI_DELEGATION_SECRET` is unset. An explicit delegation secret always wins.
`OPENGENI_DEFAULT_FIRST_PARTY_MCP_TOOLS` sets the selection for omitted session
tool policies and `OPENGENI_ALLOWED_FIRST_PARTY_MCP_TOOLS` sets the hard runtime
ceiling; each accepts a JSON array or comma-separated canonical tool names.

Long-lived public deployments should still sit behind a gateway or ingress stack that provides:

- TLS termination with a managed certificate.
- Authentication and authorization for every user-facing route.
- Rate limits and request size limits appropriate for session, file, and SSE traffic.
- Long-lived SSE support with buffering disabled and read/send timeouts of at least `3600` seconds.
- Access logs that include request id, user or tenant id from the gateway, route, status, and duration.
- Explicit deny rules for internal-only surfaces if you expose only the public client API.

When `OPENGENI_AUTH_REQUIRED=true`, `/v1/config/client` remains public but does not expose the access key, `POST /v1/client-errors` remains public so the web app can count failures before sign-in (it accepts only a closed report with scrubbed, bounded error diagnostics from the deployment's own web origins and bounds its own admission; the browser sends it with `credentials: "omit"`, so a host behind edge basic auth must also list `/v1/client-errors` as an `Exact` path on the Helm `publicIngress` to receive it), `POST /v1/analytics-consent` remains public on the same terms so the analytics banner's answer is counted before sign-in (list it as an `Exact` `publicIngress` path too behind edge basic auth), the Connected Machine agent's own `POST /v1/enrollments/token/exchange`, `/v1/enrollments/device/start`, `/v1/enrollments/device/poll`, `/v1/enrollments/renew`, and `/v1/enrollments/remove` remain public because a machine never holds the access key and each route authenticates its own enroll token, device code, or signed install-key proof (device-code lookup and approval stay behind the key), `/healthz` is public by default for Kubernetes probes, and `/metrics` is protected by default unless `OPENGENI_AUTH_ALLOW_METRICS=true` is set for an internal scraper path.

For AKS smoke deployments using `ingress-nginx` behind an Azure LoadBalancer service, configure the ingress controller service health probes explicitly. HTTP/HTTPS probes to `/` can mark ingress-nginx unhealthy when the default backend returns a non-200 response, leaving the public VIP allocated but unrouted. TCP probes are sufficient for the temporary ingress-controller smoke path:

```yaml
controller:
  service:
    annotations:
      service.beta.kubernetes.io/azure-load-balancer-health-probe-protocol: Tcp
      service.beta.kubernetes.io/port_80_health-probe_protocol: Tcp
      service.beta.kubernetes.io/port_443_health-probe_protocol: Tcp
```

### API request source and auth rate limits

Every API rate limit and abuse quota keys on one request source address:
managed sign-in, sign-up, verification, and password-reset limits (Better
Auth), the address recorded on each auth session, MCP OAuth client
registration, Connected Machine enrollment, invited-user account setup, and
browser login transactions. By default it is the transport peer address
reported by Bun, and caller-supplied `X-Forwarded-For` and `X-Real-IP` are
ignored, so a caller cannot choose its own bucket.

Behind a fixed proxy chain, set `OPENGENI_API_TRUSTED_PROXY_HOPS=<count>`
(0-16, default 0). Opengeni then takes the client address from
`X-Forwarded-For`, walking that many entries from the server side, so values a
caller prepends never replace the address the trusted edge observed. Each
trusted proxy must append the address of the peer that connected to it, or
overwrite the header with the original client address. A missing, short, or
malformed chain falls back to the transport peer. Enable it only when firewall
or network-policy rules prevent direct API access; with `networkPolicy.enabled`
the chart's API NetworkPolicy admits only the ingress controller, web,
Opengeni's own worker pods (agent turns call the API's built-in tool server),
the app runtime and collector pods. `OPENGENI_API_TRUSTED_PROXY_CIDRS` (comma-separated CIDRs or
addresses, optional, requires a hop count) additionally honors the forwarded
chain only when the transport peer is inside one of those ranges, for example
the node/pod subnet the ingress controller runs in. Boot fails on a malformed
entry. Without an enforcing NetworkPolicy plugin, any in-cluster pod in a
trusted range can still reach the API directly and set the header, so keep
untrusted workloads out of that range.

For `ingress-nginx` on a cloud LoadBalancer, the default
`externalTrafficPolicy: Cluster` source-NATs every request to a node address,
so all users share a handful of rate-limit buckets. Set
`controller.service.externalTrafficPolicy=Local` so the controller sees the
real client, then set `OPENGENI_API_TRUSTED_PROXY_HOPS=1`: with its default
`use-forwarded-headers: false`, ingress-nginx overwrites `X-Forwarded-For` with
the address it observed. Add one hop for each further trusted proxy (for
example a CDN) in front of the controller. Leaving it at 0 behind
ingress-nginx keys every client on the controller pod address instead.

Setting the hop count before the traffic policy change is safe, but until
`externalTrafficPolicy: Local` is live every limiter keys on the few node
addresses, so each per-address limit acts as a deployment-wide limit. Email
sign-in and sign-up allow at least Better Auth's previous default (3 per 10 s)
per address for this reason, but OAuth callbacks, email verification, and
password-reset completion are tighter than Better Auth's old defaults. Put the
traffic policy change in place before expecting a burst of real users, such as
a launch.

Managed auth applies per-client-address limits to sign-in, sign-up, social
sign-in and callbacks, verification email, email verification, and password
reset, plus per-email limits (shared by every API replica) on email sign-in,
sign-up, password-reset requests, and verification-email requests. The exact
values live in `apps/api/src/auth/managed-auth-rate-limits.ts`. Each per-email
limit has two fixed windows: a tight one per email and client address, and a
looser one per email that only attempts admitted by the first reach. A single
client address therefore exhausts an email's budget only for itself; locking a
person out of email/password sign-in, sign-up, password reset, or verification
mail needs at least five client addresses inside the window, and social
sign-in is never limited per email. The accepted cost is that a distributed
attacker may still spend the looser budget. IPv6 clients key on their /64 in
every limiter. A refused Better Auth request receives HTTP 429 with an
`X-Retry-After` header; the browser session-set sign-in returns 429
`login_transaction_rate_limited` with `Retry-After` and
`details.retryAfterSeconds`. Per-email counters are stored as keyed digests,
never as email or client addresses.

Session reads (`/v1/auth/get-session`) and sign-out are never limited per
client address: they verify no credential, and every page load reads the
session. Other Better Auth endpoints keep Better Auth's default of 100 requests
per 10 seconds per address and path, a counter that resets only after 10
seconds with no admitted request.

Upgrading a managed deployment behind a proxy: earlier releases let Better Auth
read a single-value `X-Forwarded-For` by default. It now ignores forwarding
headers unless `OPENGENI_API_TRUSTED_PROXY_HOPS` is set, so without it every
user shares the proxy's address and its sign-in and sign-up limits. The
MCP-only `OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS` is retired; API startup and
runtime-artifact generation fail when it is still set to anything but `0`.

Secret delivery should use one of these patterns:

- Kubernetes Secret created by an external secret operator from Azure Key Vault, Vault, Doppler, 1Password, or an equivalent system.
- Workload identity plus an application-side secret fetcher, once the application layer owns that integration.
- A short-lived manually created Kubernetes Secret only for smoke tests.

Do not put provider credentials, model keys, storage keys, kubeconfigs, TLS private keys, Terraform state, or generated connection strings in committed values files. Sandbox credentials are opt-in through `OPENGENI_SANDBOX_PREPARATION_PROFILES` and `OPENGENI_SANDBOX_ENV_ALLOWLIST`; keep the default `none` profile unless the run truly needs cloud or GitHub credentials inside the sandbox.

### Sandbox rollout configuration authority

Managed staging and production have one authoritative injection path for the
sandbox rollout controls: set `OPENGENI_SANDBOX_OWNERSHIP_ENABLED`,
`OPENGENI_SANDBOX_LAZY_PROVISION`, and
`OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED` in the environment consumed
by `bun run deployment:runtime-artifacts`, then publish the generated
`opengeni-runtime` Secret through the deployment's configured secret manager.
The artifact generator preserves explicit `true` and `false`; an unset key is
omitted and retains the config package's safe default of `false`.

API, control-worker, and turn-worker Pods load the chart ConfigMap first and the
runtime Secret second, so the Secret wins any duplicate key. Committed example
values may state explicit local/preview defaults, but they are not production
rollout authority and must not be copied into a managed production overlay.
Remove any direct Pod `env`, shell export, or secondary ConfigMap override for
these three keys before rollout.

Each API and worker `/metrics` endpoint exposes
`opengeni_sandbox_rollout_config{feature,state}` with the bounded features
`ownership`, `lazy_provision`, and `rig_verification_lease_ownership` and the
states `configured` and `effective`. The standard `component` and
`deployment_revision` labels identify the workload revision without tenant,
session, credential, or provider identifiers. Lazy provisioning can be
configured while remaining ineffective until ownership is enabled, which is
reported explicitly.

Roll out ownership first. After every reaper/verifier consumer reports the
compatible revision, enable sandbox environment-verification lease ownership separately as
described in [Sandbox Environment operational rollout](rigs.md#operational-rollout). Enable lazy
provisioning only after the credential/resource eager-path canaries for the
target release are green.

## Advisory work-discovery rollout

Related-work discovery and durable typed work claims use additive rolling
migrations and four independent runtime settings. For a conservative rollout,
deploy the schema/application with all four settings explicitly false, enable
claim mutations first to collect evidence, enable discovery for selected
API/MCP consumers after observing its bounded metrics, and enable human
advisories last. The automatic-nudge setting remains false: no automatic nudge
producer is shipped.

Rollback is forward-only and flag-based. Disable human advisories, then
discovery, then claim mutations as needed. Ordinary session browsing remains
available when discovery is off, existing evidence remains durable, and
lifecycle settlement continues when mutation tools are off. Do not delete claim
rows, reverse the migration ledger, or drop the search indexes as a feature
rollback. The exact flags, benchmark commands, metrics, alert guidance, and
authority boundaries are in
[`work-discovery.md`](work-discovery.md).

## Observability

Opengeni emits Prometheus-native metrics. Scrape `/metrics` directly; do not route scraped metrics through OTLP. API and worker processes also emit structured JSON logs and optional OTLP/HTTP JSON traces.

### Out-of-band read-only health audit

Run the frequent deployment audit from an operator host that has read-only
`kubectl` access and can list the Helm release. It does not create Kubernetes
resources, exec into pods, restart workloads, resume sessions, or run synthetic
agent/storage checks. Internal API, worker, and relay endpoints are read through
the Kubernetes Service proxy, so ClusterIP services do not need to be publicly
exposed:

```bash
bun run deployment:health-audit -- \
  --namespace opengeni \
  --release opengeni \
  --expected-revision "$DECLARED_SOURCE_REVISION" \
  --upstream-revision "$OPTIONAL_CURRENT_MAIN"
```

The command always prints one bounded
`opengeni.deployment-health-audit.v1` JSON document and uses stable exit codes:

| Exit | Status        | Meaning                                                                                                                     |
| ---: | --- | --- |
|  `0` | `healthy`     | Every requested read-only check passed.                                                                                     |
|  `1` | `degraded`    | The deployment is serving, but recent restarts or warning events need observation.                                          |
|  `2` | `incident`    | A workload, endpoint, Helm release, PVC, or deployment-revision invariant failed.                                           |
|  `3` | `audit_error` | The audit itself could not establish trustworthy evidence, for example because inventory JSON was unavailable or malformed. |

`--upstream-revision` is context only. A coherent, intentionally pinned
deployment behind upstream is healthy. `--expected-revision` is declarative
authority: a mismatch between that value and the API/workers is an incident.
Raw command stderr is never copied into the JSON result.

Use `--verify-observability` only from the exact deployed Opengeni source tree.
It composes `scripts/verify-observability-stack.ts`, which compares canonical
dashboard bytes and source annotations as well as live Prometheus/Grafana state.

This read-only command is suitable for a frequent systemd timer, CI job, or
external watchdog. Keep `deployment:conformance` on a slower cadence: that
suite intentionally creates and cleans up temporary sessions, scheduled tasks,
and storage objects, so it proves deeper behavior but is not a liveness probe.

Service endpoints:

- API: `GET /healthz` on `OPENGENI_API_PORT` (default `8000`); `GET /traffic-readyz` checks Postgres for traffic routing, while `GET /readyz` reports Postgres, NATS, and Temporal with bounded timeouts. `GET /metrics` is served on `OPENGENI_API_METRICS_PORT` when it is set, and then never on `OPENGENI_API_PORT`, so an ingress that forwards every path to the API cannot publish it. Without it, `/metrics` stays on `OPENGENI_API_PORT` (the local and Docker Compose default). The Helm chart sets it from `api.metricsPort` (default `9464`) behind a separate always-ClusterIP `<release>-api-metrics` Service that the ServiceMonitor, scrape annotations, and bundled collector use; do not route it through an Ingress. The ServiceMonitor relabels those series back to the public API Service's `service`/`job` identity, so alerts keyed on `service="<release>-api"` keep matching; annotation-based scrapers see the new Service name. `api.metricsPort: null` restores the legacy single-port layout.
- Worker: `GET /metrics`, `GET /healthz`, and `GET /readyz` on `OPENGENI_WORKER_HTTP_PORT` (default `8001`); readiness requires lifecycle state `ready` plus healthy Postgres, NATS, and Temporal checks. The NATS check tolerates a reconnect of up to 2 minutes (a broker restart on a drained node takes about one): worker readiness routes no traffic and gates only the worker PodDisruptionBudgets and rollouts, so failing it for every worker at once would stall the drain. The standalone worker reserves a one-connection Postgres probe pool so ordinary activity-pool saturation cannot create false readiness failures. A draining worker stays live but becomes unready before polling stops.
- Relay: `GET /healthz` on `OPENGENI_RELAY_BIND` (the wss port, default `8443`) when the relay is enabled. `GET /metrics` is served on `OPENGENI_RELAY_METRICS_BIND` (a `host:port`) when it is set, and then never on the wss port, so an ingress that forwards every path of the relay host cannot publish it. Without it, `/metrics` stays on the wss port (the local development default, where the relay binds loopback). The relay refuses to start when both binds share a port. The Helm chart sets it from `relay.metricsPort` (default `9464`) behind a separate always-ClusterIP `<release>-relay-metrics` Service that the relay ServiceMonitor and scrape annotations use; do not route it through an Ingress. The ServiceMonitor relabels those series back to the public relay Service's `service`/`job` identity; annotation-based scrapers see the new `<release>-relay-metrics` Service name. The default needs a relay image from the same release or later; `relay.metricsPort: null` restores the legacy single-port layout, including for an older pinned relay image.
- Bundled Temporal (`temporal.enabled`): Temporal's own Prometheus metrics (`service_latency`, `service_errors`, `persistence_latency` and the rest for frontend, history and matching) on `temporal.metrics.port` (default `9090`) of the `<release>-temporal` Service, port name `metrics`. The chart renders a ServiceMonitor for it with `observability.serviceMonitor.enabled`, and `networkPolicy.monitoring` admits the scraper. These tell a slow Temporal server apart from a slow client: a workflow start or signal that is slow at the client but fast in `service_latency` points at the network or client, and a slow `persistence_latency` at the database. `temporal.metrics.port: null` turns the endpoint off.

API and worker health responses include the non-fatal warning
`github_app_bot_identity_unavailable` when that process has partial workspace
GitHub App configuration, cannot derive the App bot identity, and has no
complete `OPENGENI_GIT_AUTHOR_NAME`/`OPENGENI_GIT_AUTHOR_EMAIL` fallback. On the
worker it means App repositories commit without the bot identity. Commit
identity is per repository (each mounted repository's local git config), not
sandbox environment, so the warning no longer affects attach and turn
environment parity. The warning never includes provider credentials and does
not change liveness.

Useful settings:

- `OPENGENI_OBSERVABILITY_STRUCTURED_LOGS=true` for JSON logs.
- `OPENGENI_OBSERVABILITY_METRICS_ENABLED=true` to expose process and domain metrics.
- `OPENGENI_WORKER_HTTP_PORT=8001` for the worker metrics/health listener.
- `OPENGENI_AUTH_ALLOW_HEALTH=true` allows `/healthz`, `/traffic-readyz`, and `/readyz` through the deployment-key gate.
- `OPENGENI_AUTH_ALLOW_METRICS=true` allows API `/metrics` through the deployment-key gate for an internal scraper path.
- `OPENGENI_API_METRICS_PORT=9464` moves API `/metrics` to a dedicated internal listener. That listener serves nothing else and applies the same deployment-key rules.
- `OPENGENI_RELAY_METRICS_BIND=0.0.0.0:9464` moves relay `/metrics` to a dedicated internal listener that serves nothing else.
- `OPENGENI_DISABLE_OPENAI_TRACING=true` disables OpenAI Agents SDK tracing; tracing also defaults off when no OTLP endpoint is configured.
- `OPENGENI_OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318` to export spans to an OpenTelemetry Collector.
- `OPENGENI_OTEL_EXPORTER_OTLP_HEADERS=key=value,...` for exporter headers; put this in a secret when it contains credentials.
- `OPENGENI_OBSERVABILITY_TRUST_INCOMING_TRACE_CONTEXT=true` makes each API request span a child of the caller's W3C `traceparent`, so a calling service sees Opengeni's spans inside its own trace. Leave it off (the default) when untrusted clients can reach the API: the request span then starts its own trace and carries a span link to the caller's context. See `docs/application-observability.md`.
- For a private collector CA alongside compute-control TLS, the Helm chart's
  `computeControl.apiTls.additionalCaConfigMaps` composes explicitly selected
  public CA bundles with compute trust before API/control/turn startup. See the
  [chart trust configuration](../deploy/helm/opengeni/README.md#additional-trust-beside-compute-control-tls).
  CA changes require a normal pod rollout; never disable TLS verification.

The Helm chart has optional Prometheus Operator wiring, off by default:

```bash
helm upgrade --install opengeni deploy/helm/opengeni \
  --namespace opengeni \
  --set observability.serviceMonitor.enabled=true \
  --set observability.prometheusRule.enabled=true \
  --set secret.existingSecret=opengeni-runtime
```

Upgrade note for clusters that enforce NetworkPolicy: with
`networkPolicy.enabled=true`, the API NetworkPolicy admits only the bundled
collector and `networkPolicy.monitoring` to `api.metricsPort`, never the
`networkPolicy.ingressController` peers. Before the dedicated listener, a
Prometheus outside the release could scrape the API on its public port through
the ingress-controller rule, whose default empty selectors admit every pod. If
such a Prometheus (ServiceMonitor or scrape annotations) scrapes the API, set
`networkPolicy.monitoring` to its namespace and pod selectors before upgrading;
otherwise the API target goes down and the `up == 0` availability alert fires.
The relay follows the same rule: with `relay.metricsPort` set, the relay
NetworkPolicy admits only `networkPolicy.monitoring` to that port, and the wss
port admits only the ingress controller. A Prometheus that reached the relay's
wss port through the ingress-controller rule needs `networkPolicy.monitoring`
too. The default `relay.metricsPort` needs a relay image from the same release
or later: an older relay binary ignores `OPENGENI_RELAY_METRICS_BIND` and keeps
`/metrics` on the wss port, so its scrape target goes down. When you pin an older
relay image, set `relay.metricsPort: null` to keep the legacy layout. The managed
example values files carry a commented `monitoring` block.

`ServiceMonitor` and `PrometheusRule` templates render only when `monitoring.coreos.com/v1` CRDs are installed. The canonical rules cover turns without durable progress (`opengeni_turn_oldest_no_progress_age_seconds > 900`), a model-aware automatic context-compaction start that remains durably pending for 15 minutes, traffic-gated sandbox create failure ratio, warming timeouts, orphan sandbox growth, overdue finite-lifetime rotation, checkpoint deletion failures, terminal-owner retained-process backlog (a running session background command is session-owned and excluded; one asked to stop still counts), expired drains, stale/absent inventory projections, scraped target availability, release-owned turn-worker restarts and crash loops, durable worker-death recovery and exhausted recovery, turn-worker memory-guard target/drain/failure signals, Google Drive sync failure ratio, reconnect-required events, and explicit Drive sync limit hits, plus node-relative memory PSI, I/O PSI while the OS/container-runtime disk is busy (a pod saturating only its own attached volume does not page), swap activity, kubelet runtime errors, and NotReady state. Compaction start/completion counters initialize at zero for rate diagnostics; a trigger-maintained exact-attempt pending projection and control-worker freshness gauge preserve alert truth across concurrent activities, terminal skips, and turn-worker restarts without exporting tenant identities. Worker-death recovery outcomes are emitted by the fenced control activity after the durable recovery transaction wins, because the process-local metrics registry of the dead turn worker no longer exists. Drive rules are fenced to the exact namespace, Helm release, configured environment, and `google_drive` provider. Node alerts are joined to `kube_pod_info` so they retain only nodes hosting the current Opengeni Helm release; deployments without node-exporter or kube-state-metrics produce no false series. `observability.prometheusRule.inventoryFreshnessSeconds` defaults to 300 seconds and must cover at least three configured sandbox-reaper periods; Helm rejects an unsafe pairing. Read-only inventory refresh remains active when sandbox ownership mutation is disabled, so an ownership fence does not silently age every inventory projection out. `observability.prometheusRule.rules` appends environment-specific rules; it never replaces the canonical safety catalog. The chart-managed OpenTelemetry Collector remains optional and is for traces/logs forwarding, not scraped metrics.

Every canonical alert also carries plain-language notification annotations for on-call receivers: `headline` (what is affected and what is wrong, no rule name or threshold), an optional `value` (the current measurement rendered from `$value`, omitted when the output sample is a boolean such as `absent()` or `up == 0`), `user_impact`, and `next_step`, beside `summary`, `description`, optional `action`, and `runbook_url` (required on every critical alert). Alertmanager receiver templates are owned by the deployment's ops values; they title a notification from `headline` and `value` and render the impact and next step as its body. Custom rules appended through `observability.prometheusRule.rules` should follow the same keys. `deploy/helm/opengeni/test/alert-notification-annotations.test.ts` pins the contract.

When one Prometheus evaluates several Opengeni releases, all canonical Opengeni
metric selectors and recording-rule consumers select their exact namespace,
Helm release and configured environment, including inventory `absent()` checks.
Rule-group labels identify the output; they do not restrict an expression's
input series. Keep these selectors on both the recording inputs and consumers:
removing them borrows another release's failure or masks missing local inventory.
Scrape-owned `up` selects namespace and release only; exporter default labels such
as environment are not labels on `up`. The chart's `ServiceMonitor` supplies the
namespace/release relabeling; custom or annotation-based scrape jobs must retain
the equivalent target labels. Kubernetes memory/node signals use the
actual Pod instance label to prove release ownership (not a shared name prefix),
and HPA signals select the release's exact worker names. The bundled
kube-state-metrics label allowlist supplies that Pod instance label. Custom rules appended through
`observability.prometheusRule.rules` must fence their own inputs explicitly.

The all-selector regression renders separate namespaces, same-namespace releases
with overlapping names, and every sandbox backend. It requires checksum-verified
Prometheus 3.5.0 for native group-label evaluation, including firing, recovery and
stale/absent-inventory isolation. Expression compatibility is also evaluated on
2.55.1 with group labels materialized on individual fixture rules; this does not
qualify the chart's pre-existing group-label format for that older engine:

```bash
bun test ./deploy/helm/opengeni/test/release-rule-isolation.test.ts
```

The chart regression test renders co-located releases and verifies firing,
recovery and missing-workload isolation using real Prometheus rule evaluation:

```bash
OPENGENI_TEST_PROMTOOL=/path/to/promtool bun test ./deploy/helm/opengeni/test/node-recording-isolation.test.ts
```

The render assertions always run. The evaluation check runs when `promtool` is
on `PATH` or the explicit path is supplied; a skipped evaluation is not proof
that the rules are healthy in a live deployment.

Minimum production dashboards should cover:

- API traffic: request rate, error rate, and p50/p95/p99 latency by `route` and `method`, scoped to one environment/deployment. Request counts carry exact `status`; duration histograms carry bounded `status_class` (`1xx` through `5xx`, or `unknown`) and `component`. A request refused with a 4xx in under a second has `route="rejected"` in the duration histogram only, so a signed-out sweep over every route cannot fill Prometheus with buckets; `opengeni_http_requests_total` and `opengeni_http_request_rejections_total` keep its real route. The API Latency dashboard separates successful latency, request volume, the exact ≤500 ms fraction, and failures; successful history begins at the status-class rollout, while all-status historical queries remain continuous. `route` is a bounded template, never a raw path: an explicit established label, or else the registered path template of the Hono handler that answers the request (for example `/v1/organizations/:organizationId/members`). Better Auth endpoints behind the `/v1/auth/*` registration keep a closed set of labels (`/v1/auth/sign-up/email`, `/v1/auth/callback/google`, and so on). `/v1/unknown` and `/unknown` now mean that no registered handler matched, so a sustained rise indicates 404 probing or a client/server route mismatch rather than unlabeled product traffic.
- Sign-up funnel (managed access mode): `opengeni_auth_events_total{event="sign_up"|"email_verified"|"sign_in",method="email"|"google"|"github"|"other"}`, `opengeni_organization_setup_total{outcome="created"|"failed"|"rate_limited"}` for the self-service post-sign-in organization setup (`rate_limited` is a refusal by the signup network rate limit), and `opengeni_signup_acquisition_total{source="producthunt"|"website"|"direct"|"other"}` for new accounts. Every series initializes at zero. `sign_up` counts Better Auth user creation (a duplicate sign-up for an existing address is not counted); `sign_in` counts non-discarded provider sessions, including the first session of a new social account and, in the default `legacy` session-set mode, the session that the first successful email-verification click creates (a reused link creates none). A new email user's first `sign_in` is therefore normally that click, the session they continue into organization setup with, not a later password sign-in; read the funnel as `sign_up` -> `email_verified` -> `sign_in` -> organization setup `created`. `sign_in` is a session count that includes returning sign-ins, not a unique-user count. A mail link scanner that follows the verification link first takes that automatic sign-in, so the person's later password sign-in is a second `sign_in` and `sign_in` can exceed one per new email user. Invited-user account setup is not a sign-up. The acquisition source is normalized server-side from first-touch `utm_*`/`ref` parameters the web app forwards with the sign-up request or OAuth state (including the session-set social start in `dual`/`broker` mode); no per-user acquisition data is stored. The acquisition counter increments when the account is created, before email verification, so it includes accounts that never verify (and bot sign-ups); `email_verified` carries no source label, so compare the two only in aggregate. A Product Hunt listing adds `?ref=producthunt` to its link, and a `producthunt` `ref` wins over any `utm_source`: point the listing at `https://app.opengeni.ai/?mode=signup&ref=producthunt`, or at the marketing site only while it forwards the inbound `ref` onto its app links, otherwise those visitors count as `website`. An idempotent replay of a committed organization setup request counts `created` again. These counters are process-local; aggregate them with `sum` across API replicas and use `increase()` over the reporting window.
- Product usage (server-side, consent-independent): `opengeni_sessions_created_total{surface,created_by_kind,root}` counts newly created sessions (`surface` is the fixed turn-surface list plus `unknown`; `created_by_kind` is `subject` or `service`; `root` is `true` for a session without a parent and `false` for a child), and `opengeni_user_messages_total{surface}` counts accepted user messages: the initial message of a created session unless its first turn is deferred, every accepted Send/Steer (web, API key, Slack, MCP, embedded), and each accepted scheduled occurrence (`surface="scheduled"`). Idempotent replays are not counted. Both are process-local counters that initialize at zero: aggregate with `sum` across API and control-worker replicas. `opengeni_active_users{window="5m"|"15m"|"1h"|"24h"|"7d"|"30d"}` is the number of distinct managed people active inside the window: a canonical managed browser request that the web console marks with `x-opengeni-user-activity: active`, which it sends only while the tab is visible and the person interacted with it in the last 5 minutes. Idle open tabs, background polling, and event streams never count. API processes record presence throttled to once per person per minute and batched off the request path; API keys, services, agents, embedded-host and local subjects are never counted. Every control worker publishes the same global database value, so aggregate it with `max`, never `sum`. `opengeni_credit_grants_total{grant_class="signup_trial"|"coupon"|"manual"|"other"}` and `opengeni_credit_granted_micros_total{grant_class}` are cumulative totals of positive credit grants observed by a ledger trigger since migration 0565, so they include the verified-signup trial grant (written by a database trigger) and operator grants that no application process writes; they are global gauges, so take `max` across control workers first and then subtract the same expression `offset` by the window. Do not apply `increase()` per pod series: every control-worker restart starts a new series, so a per-pod `increase()` sees only that pod's lifetime and undercounts. `opengeni_credit_micros_total{kind="grant"}` remains the process-local counter for grants written in application code. Per-person history for the same activity is the `user.active`, `credits.granted`, and `connection.revoked` lifecycle facts; see [`embedding.md`](embedding.md#product-lifecycle-facts).
- Analytics consent: `opengeni_analytics_consent_total{decision="granted"|"denied"}` counts answers to the web console's optional-analytics banner, and `opengeni_analytics_consent_reports_rejected_total{reason}` counts refused reports; both initialize at zero. Only a changed answer is counted, so it is a count of decisions, not of people. Use the `denied` share to state how much of the consenting audience PostHog cannot see; people who never answer the banner are not counted at all, so also compare PostHog's consented sign-ins with the server `sign_in` counter. See [`application-observability.md`](application-observability.md#analytics-consent).
- Advisory work discovery: request/outcome rate, p50/p95/p99 duration, result count, response bytes, overlap count, stable match-class distribution, and observer errors from the `opengeni_work_discovery_*` family. Keep only its fixed surface/mode/outcome/scope/match labels; never add workspace, session, query, subject, title, goal, claim, version, or provenance labels. See [`work-discovery.md`](work-discovery.md).
- Knowledge search: search rate by `mode` and `surface`, the share of searches with `results="0"`, the share with a `fallback_reason` other than `none`, and p50/p95 duration from `opengeni_knowledge_searches_total{surface,mode,fallback_reason,results}` and `opengeni_knowledge_search_duration_seconds{surface,mode}`; failures from `opengeni_knowledge_search_failures_total{surface,reason}`; reads from `opengeni_knowledge_reads_total{surface,outcome}`. Every label is a closed list; never add an organization, workspace, entry, title or query label. See [`knowledge.md`](knowledge.md#measuring-search).
- Workspace Insights: `opengeni_workspace_insights_request_duration_seconds{range,provider_filter,model_filter,outcome}` measures the complete route handler, including access resolution, aggregation, contract projection, and response construction. Its exact `le="2"` bucket verifies the default unfiltered weekly view's two-second target. Labels carry only closed range/outcome values and filter-presence flags, never workspace, subject, provider, or model values. If the `usage_bundle` or `model_bundle` phase dominates `opengeni_workspace_insights_phase_duration_seconds`, check the fact authority functions still carry `enable_nestloop=off` (migration 0512): a time window newer than the last `ANALYZE` is estimated at about one row, and a nested-loop plan rescans every workspace session per fact. The route shares one in-flight rollup only between concurrent requests with the same workspace, range, filters, and database RLS actor.
- Worker execution: activity run rate, failure rate, and p50/p95/p99 `runAgentTurn` duration by `activity`, `status`, `environment`, and `component`.
- Turn lifecycle: `opengeni_turns_total{outcome}`, `opengeni_turn_duration_seconds`, `opengeni_turns_inflight`, `opengeni_turn_oldest_inflight_age_seconds`, and `opengeni_turn_oldest_no_progress_age_seconds`. Durable recovery is a separate control-worker projection: `opengeni_session_recovery_backlog{state}` counts recovering sessions with no active attempt (including ones in recorded backoff), `opengeni_session_recovery_scheduled{state}` counts those still inside their recorded Retry-After/connectivity backoff, and `opengeni_session_recovery_oldest_overdue_seconds{state}` drives `OpenGeniSessionRecoveryBacklogStale`; see [`run-lifecycle.md`](run-lifecycle.md). In-flight and progress gauges are worker-local and exact-attempt-qualified: recoverable replacement attempts coexist without overwriting one another, and physical activity finalization always removes its own attempt even when durable outcome classification is unavailable.
- Turn startup: the canonical `Opengeni · Turn Startup` dashboard exposes 7-day and 30-day views of `opengeni_turn_worker_preparation_duration_seconds`, every bounded `opengeni_turn_startup_phase_duration_seconds` phase, and real cumulative `opengeni_turn_startup_milestone_duration_seconds{milestone="queue"|"provider_dispatch"|"first_byte"}` p50/p95/p99. The same dispatch and first-byte milestones are also recorded from the start of the attempt that reached them as `opengeni_turn_startup_since_attempt_start_seconds`, which excludes time behind an earlier turn, capacity waits and recovery gaps; the latency alerts use it, and runnable waiting alerts on `opengeni_turns_queued_oldest_age_seconds{hold="ready"}`. Phase observations can overlap or nest: never sum them as elapsed critical-path time. `runtime_stream_initialization` replaces the misleading phase name `provider_dispatch`; the actual wire-dispatch milestone is unchanged. Nonblocking MCP preparation is recorded separately as `opengeni_tool_background_preparation_duration_seconds`, not as startup, even when it overlaps startup. The production observability example retains 30 days; environment overlays must preserve equivalent local or remote-write retention if they promise the 30-day view.
- Model, MCP, Codex, and sandbox SLIs: `opengeni_model_calls_total{provider,outcome}`, `opengeni_model_call_duration_seconds{provider}`, `opengeni_model_invalid_requests_total{provider,path,code}` (a provider 400 by the request path it names with indices collapsed, such as `input[].tools[].name`; monitoring only, never the message), `opengeni_context_compaction_starts_total{trigger}`, `opengeni_context_compactions_total{trigger}`, `opengeni_context_compaction_pending`, `opengeni_context_compaction_oldest_pending_age_seconds`, `opengeni_context_compaction_monitor_fresh`, `opengeni_mcp_tool_calls_total{outcome,tool,origin}`, `opengeni_mcp_tool_call_duration_seconds{outcome,tool,origin}` (`tool` is a first-party catalog name or `external`; `origin` is `customer` for a server a customer attached, else `platform`), `opengeni_mcp_tool_calls_by_group_total{server_group,chat_group,result}` (fixed hashed groups for the tool failure alerts; see [application-observability.md](application-observability.md#one-looping-chat-or-a-tool-server-outage)), `opengeni_codex_credential_selections_total{strategy,reason}`, `opengeni_subscription_account_changes_total{provider,reason,cache}` (model calls another subscription account served than the previous call; see [context-compaction.md](context-compaction.md)), `opengeni_codex_credential_failures_total{kind,outcome}`, `opengeni_codex_pool_observations_total{depth}`, `opengeni_codex_pool_low_total{depth}`, the shared subscription core shadow (`opengeni_subscription_core_shadow_comparisons_total{provider,parity,placement}`, `..._parity_failures_total{provider,reason}`, `..._violations_total{provider,requirement}`, `..._inputs_total{provider,input}`, `..._skips_total{provider,reason}`, `..._duration_seconds{provider}`; see [subscription-accounts.md](subscription-accounts.md#shadow-comparison)), `opengeni_sandbox_creates_total{backend,image_source,outcome}`, `opengeni_sandbox_create_duration_seconds{backend,image_source}`, logical `opengeni_sandbox_provisions_total{backend,stage,category,outcome,expected}` plus `opengeni_sandbox_provision_duration_seconds` and `opengeni_sandbox_provision_internal_attempts`, internal `opengeni_sandbox_provision_attempts_total{backend,stage,category,outcome}` plus its duration histogram, `opengeni_sandbox_early_start_misses_total{backend,stage,reason}` (a turn's background sandbox start gave it no box while the turn went on; `reason` is the failure category, or `cancelled` when the turn ended first, and a failure also logs "early sandbox start did not complete" with a bounded `failureCode`), `opengeni_sandbox_operations_total{backend,op,outcome}` (`ok`, expected path `not_found`, `rejected` for a request the caller got wrong, see [application-observability.md](application-observability.md), or actual `failed`; the failure-ratio alert counts only `ok` and `failed`), `opengeni_sandbox_operation_duration_seconds{backend,op}`, `opengeni_sandbox_inventory_refresh_timestamp_seconds{domain}`, the chart's freshness-filtered `opengeni:*:fresh_max` inventory recording rules, `opengeni_sandbox_warming_timeouts_total{backend,stage}`, `opengeni_sandbox_orphans_terminated_total`, and the Modal orphan sweep's provider inventory `opengeni_modal_sandbox_inventory{state=running|unleased|lease_missing_instance}` (inventory domain `modal_provider`, published only after a complete app listing). `opengeni_sandbox_leases_interaction_only{idle_bucket}` (inventory domain `interaction_idle`) counts warm leases held only by Browser/Computer sessions by time since their last interaction activity: interaction holders never expire by timestamp; once every Browser/Computer session on a box has been unused for the sandbox idle grace they are saved or released and the box drains (`opengeni_sandbox_idle_interaction_release_total{outcome}`, see [run-lifecycle.md](run-lifecycle.md)). `opengeni_sandbox_compute_bounds_drains_total{reason,mode}` counts boxes of unpaid organizations the reaper drained under the free compute bounds (`compute_closed`, `compute_daily_budget`, `compute_idle`, `compute_turnless`; `mode` `drained` or `stop_requested`). `opengeni_sandbox_viewer_only_drains_total{reason}` counts warm boxes held only by viewers that the reaper drained because nobody used the page for the viewer idle window (`viewer_idle`) or its workspace or organization was over its viewer-only box limit (`viewer_workspace_limit`, `viewer_organization_limit`); see [run-lifecycle.md](run-lifecycle.md). Logical provision metrics deliberately classify expected lifecycle transitions separately from actual failures; correlation/provider/session identities and error text are not labels.
- Product failures users hit (all labels are closed sets; no account, workspace, user, session, provider URL, or tool name is ever a label):
  - `opengeni_http_request_rejections_total{method,route,status,code,reason,component}` counts every API response with status >= 400. `code` is the public `ErrorEnvelope.code`; `reason` is `permission:<catalog permission>` when the refusal names a missing permission, else the typed `details.code`, else `control:<code>` for a Connected Machine control failure, else a route's own UPPER_SNAKE code. A body that names none of these is classified without changing what the client receives: a reason the route declared for that request, else the typed reason of the error it threw or that error's `cause` (a `ClassifiedRefusal`'s `rejectionReason` such as `workspace_grant_missing` or `organization_key_workspace_out_of_scope`, a domain error's own `code` such as `workspace_membership_required`, or for a 4xx the domain error's class name in snake_case), else a code-authored snake_case message our own code threw, else what the status alone says (`method_not_allowed`, `payload_too_large`, `unsupported_media_type`, `rate_limited`), else `unclassified`. A route that rethrows a domain refusal as an `HTTPException` passes it as `cause`. The API `HTTP request completed` log line carries the same `rejectionCode`/`rejectionReason` plus a one-way `rejectionFingerprint` (`m_<10 hex>`) of the message with identifiers, quoted values, and numbers normalized away; `bun run scripts/resolve-rejection-fingerprint.ts m_...` maps it back to the source literal. A refusal with a closed sub-reason also logs `rejectionDetail`: for `site_gateway_signature_invalid` it is the failed gateway check (`missing_headers` means unsigned traffic that did not come through the app gateway; `bad_signature` or `skew` point at a gateway/API secret or clock mismatch). A refused request also names its caller without publishing an identifier or credential: `callerCorrelationId` is, for a signed agent-attempt bearer (also an expired one), the hashed attempt key the worker logs as `correlationId` (`turnExecutionTelemetryKey`, see `docs/run-lifecycle.md`), so a process that outlived its turn leads to that turn; any other bearer gets `callerCredentialKey` (`cred_<32 hex>`, a domain-separated hash that groups requests sent with one credential); `callerAgent` is the first User-Agent product token (`opengeni-agent/1.2.3`). The refused target is logged the same way: `rejectionTargetKey` (`tgt_<32 hex>`) is a domain-separated hash of the request path and `rejectionWorkspaceKey` (`wsk_<32 hex>`) of its workspace id, so many keys from one caller mean a bulk script and one repeated key a retry loop; `bun run scripts/rejection-target-key.ts <path|workspace id>` computes the key for a known target. Message text never reaches logs or metrics.
  - `opengeni_interaction_operations_total{resource,operation,mode,outcome,reason}` covers Browser/Computer control routes (observe, state, DOM read, screenshot, tab list/open/select/close, attach, plus failures of act/create/lifecycle/auth routes); `outcome="denied"` is a 401/403 refusal. Attaching to a live view counts under `mode="human"` for a person and `mode="automated"` for a program (an agent, a service or an API key acting for no person); a refusal because the browser or computer moved to a new controller is `outcome="stale"`. The reason is the controller's operator-only classification, receipt error code or HTTP-derived refusal. Operations refused because the machine is offline are also counted by a hashed group of the machine in `opengeni_interaction_offline_operations_total{resource,operation,machine_group}`, which the failure alert reads instead (see [application-observability.md](application-observability.md#failed-browser-and-computer-operations)). `locator_condition_unmet` means a visible/hidden wait expired with the browser answering. Like other `locator_*` outcomes it remains counted but is excluded from the platform alert. A probe that itself times out, a document that never loads, or an older controller reporting only `timeout` still counts toward the alert.
  - Filter API `HTTP request completed` logs by `op` (for example `browser.act`), `outcome` and `interactionReason`, including on HTTP 200. An exception escaping the error handler logs `Interaction request failed` instead. Group by `interactionWorkspaceKey` and, when known, `interactionTargetKey` (browser or computer session). For signed agent attempts, `callerSessionKey` identifies the calling chat and `callerCorrelationId` joins the worker attempt. Use `bun run scripts/rejection-target-key.ts` with a known workspace id or the session path `/v1/workspaces/<workspace id>/<browser-sessions|computer-sessions|sessions>/<session id>` without the action suffix. Match its `wsk_` or `tgt_` value; these hashes are never metric labels.
  - `opengeni_interaction_interventions_total{kind,outcome}` now includes agent-opened handoffs (`opened`, counted by the turn worker when the interruption settles) and timer expiry (`expired`, counted by the worker expiry activity).
  - `opengeni_connect_attempts_total{provider,state,error}` counts every committed Connect attempt transition (`state="started"` for a new attempt); `provider` is the reviewed Connect catalog or `other`.
  - `opengeni_integration_oauth_callbacks_total{flow,provider,outcome,stage,reason}` classifies every provider redirect back to Opengeni (MCP OAuth, Integration Definition OAuth, Slack bot, Google Drive, Fiken, Atlassian, personal GitHub, social, GitHub App/Lens) from its result marker and status; popup Connect callbacks are `outcome="handoff"`. `opengeni_integration_oauth_starts_total{flow,outcome,stage,reason}` covers MCP OAuth discovery/registration.
  - `opengeni_agent_tool_calls_total{family,outcome}` and `opengeni_agent_tool_call_duration_seconds{family}` count every completed model-dispatched tool call by closed family (`shell`, `browser`, `computer`, `human_handoff`, `integration`, `custom_mcp`, ...) and structural outcome (`ok`, `error`, `rejected`, `cancelled`).
  - `opengeni_machine_connect_total{outcome,reason}` (NATS auth-callout decisions), `opengeni_machine_enrollment_total{flow,outcome}` (device/token/renew decisions that are not HTTP errors), and `opengeni_attached_browser_unavailable_total{reason}`.
  - Alerts: `OpenGeniApiRouteRejectionsAbnormal`, `OpenGeniApiMissingPermissionSpike`, `OpenGeniHandoffAttachRefused`, `OpenGeniHandoffsExpiringUnanswered`, `OpenGeniInteractionOperationFailureRatio`, `OpenGeniConnectFailureRatio`, `OpenGeniIntegrationOAuthCallbackFailures`, `OpenGeniAgentToolErrorRatio`, `OpenGeniMachineConnectRejected`, `OpenGeniAttachedBrowserUnavailable` (see `docs/launch-monitoring.md`).
- Queue, admission, and billing: `opengeni_turns_queued` (every durable queued prompt), `opengeni_turns_queued_by_hold{hold}` and `opengeni_turns_queued_oldest_age_seconds{hold}` (that total split into `ready`, `behind_active_turn`, `paused`, `failed`, `requires_action`, `waiting_capacity` and `cancelled`; only `ready` waits for dispatch, before or after its turn reaches the turn queue; `waiting_capacity` is only further prompts queued behind a parked turn), `opengeni_turns_waiting_capacity{provider}` and `opengeni_turns_waiting_capacity_oldest_age_seconds{provider}` (turns parked right now waiting for subscription capacity that run as soon as it returns, by the provider they wait on, and seconds since the oldest of them parked; waits in paused or stopped chats are not counted; a parked turn is its session's active turn, never a queued prompt, so the queued split does not count it; see "Turns waiting for subscription capacity" in [launch monitoring](launch-monitoring.md)), `opengeni_turn_eligible_backlog`, `opengeni_turn_eligible_backlog_oldest_age_seconds`, `opengeni_turn_slot_saturation_ratio`, `opengeni_credit_balance_micros{account_id}`, `opengeni_credit_micros_total{kind}`, `opengeni_verified_signup_trial_credits_runtime_enabled`, `opengeni_verified_signup_trial_credits_deployment_enabled`, and `opengeni_build_info{version,revision}`.
- Model usage and money (turn worker, process-local counters: aggregate with `sum` and use `increase()`/`rate()`): `opengeni_model_responses_total{provider,model,priced}` counts authoritative model responses that reported usage (`priced="false"` when no provider cost estimate exists); `opengeni_model_tokens_total{provider,model,type}` counts their tokens, where `type` is `input` (every prompt token, including cached and cache-write tokens), `cached_input` and `cache_write` (subsets of `input`), `output`, or `reasoning` (a subset of `output`), so the cache hit rate is `cached_input / input`; `opengeni_model_provider_cost_micros_total{provider,model,payer,pricing_source}` is the estimated upstream provider cost in USD micros at the provider rate of the configured model pricing (`OPENGENI_MODEL_PRICING_JSON`, keyed by catalog product id) or the AI Gateway's reported cost (`pricing_source="gateway_reported"`), where `payer="external"` marks a customer-paid subscription or key whose cost Opengeni does not pay; `opengeni_model_web_search_requests_total{provider,model,payer}` counts provider-run web searches the provider reports billing with a response (Claude's server-side search; each search is billed per request by the provider, separately from tokens); and `opengeni_model_credits_charged_micros_total{provider,model,funding}` is the credit actually debited for model usage, split by `funding="promotional"` (scoped promotional grants: the verified-signup trial and scoped coupon offers) and `funding="general"` (general credit: purchased credit plus any unscoped grant; the ledger does not track which dollar of the general pool was purchased). Usage and cost are recorded behind the same durable usage-event fence as the Insights model-call fact, so a duplicate or late response is not counted; charged credits are recorded once when the debit ledger row is inserted. `model` is the deployment catalog product id, `custom` for a workspace gateway or customer-key model and for any id the deployment catalog does not list, and `other` after 64 distinct values in one process; account, workspace, user and session ids are never labels. Sandbox, voice, web-search and knowledge debits are not split by funding here; `opengeni_credit_micros_total{kind="usage"}` remains the worker's total of model and sandbox debits. Paid credit purchases (Stripe checkout top-ups, API) are `opengeni_credit_purchases_total{mode}`, `opengeni_credit_purchased_micros_total{mode}` (credits added) and `opengeni_credit_purchase_paid_usd_micros_total{mode}` (USD paid after discounts), with `mode` `live` or `test`; each is counted once by the request that inserted the ledger row. A fully discounted coupon checkout is a grant (`grant_class="coupon"`), not a purchase.
- Automations: `opengeni_automation_runs_total{trigger_kind,outcome}` counts the first terminal outcome of each persisted run. Trigger kinds are `clock`, `once`, `event`, `manual`, `initial`, `retry` and `repair`, and `other` for a run whose trigger type is none of these; outcomes are `ok`, `failed` and `skipped`. Multiple events delivered in one run count once. The counter starts at migration, survives API/worker restarts, and is identical on every API replica: use `max` across replicas before taking an increase, never sum their copies. A scrape never waits for the database: it returns the counts the previous scrape read and starts the next read, so values lag by one scrape interval, the first scrape after a start has none, and a failed read keeps the last ones. If a read gets no answer for a minute, the next scrape starts another, up to a third of `OPENGENI_API_DATABASE_POOL_MAX` and at most three at once; if all of them hit connections that stopped answering, the counts stay as they are until one of those connections ends or the pod restarts. `opengeni_automation_runs_refreshed_timestamp_seconds` is when that replica last read them; the chart's recording rules leave out a replica whose counts are more than 10 minutes old, so keep the scrape interval well below that. The critical `OpenGeniApiDatabaseReadsStalled` fires when, for 5 minutes, requests wait for a database connection on every API pod and none gets one within 10 seconds. The chart records `opengeni:automation_runs:increase1h`, `opengeni:automation_runs:increase24h` (both a `delta` of the replica-deduplicated total, so an API rollout is not read as a counter reset) and `opengeni:automation_provider_cost_usd:increase1h` for non-paging run-rate and spend alerts at your own thresholds. The latter uses the additional `source` label on `opengeni_model_provider_cost_micros_total` and `opengeni_model_tokens_total`: `web`, `api`, `slack`, `schedule`, `agent` or `other`, matching Insights. Use `source="schedule",payer="deployment"` for estimated deployment-paid automation spend. No automation, workspace, tenant or chat IDs are added to metric labels; use Organization Insights for individual automations and run counts. `opengeni_automations{trigger_kind,status}` (control worker, refreshed every reaper period) counts the automations that exist right now by trigger kind (`clock`, `event`, `manual`, `once`) and status (`active`, `paused`); deleted automations are not counted. Its database summary (migration 1746) is granted to the runtime one release later, so the gauge appears only from that release; use `max` across control replicas. The chart's non-paging `OpenGeniAutomationRunsRamp` and `OpenGeniAutomationCostRamp` warnings fire when the last hour exceeds `observability.prometheusRule.automationRampRatio` (3) times the respective baseline and meets its floor (`automationRunsRampMinPerHour`, 20 runs, or `automationCostRampMinUsdPerHour`, 5 USD). The run baseline is the deployment's trailing 24h hourly average. The cost baseline is the larger of that hourly average for cost and the cost in the same hour one week ago, summed across all payers. If the week-old sample is missing, the cost alert uses the daily average alone. The Opengeni · Automations dashboard charts all of these. These metrics, recording rules and alerts do not enforce any limits.
  Run writers insert independent receipts in their transaction. Control-worker maintenance compacts them without delaying settlement; scrapes sum both pending and compacted counts, so compaction cannot reset the counter.
- Sandbox rollout state: `opengeni_sandbox_rollout_config{feature,state}` across API, control-worker, and turn-worker revisions; alert on disagreement before advancing a staged rollout.
- Dependency health: Postgres connection health, Temporal worker poll health, NATS connectivity, object-storage write/read conformance, and sandbox backend readiness.
- Runtime health: API/worker restarts, continuous turn-worker host/cgroup utilization and RSS reserve consumption, node memory/I/O PSI, system-disk busy time, swap-out activity, kubelet runtime errors, node readiness, pod pending time, collector scrape/export errors, and OTLP export failures.

Prometheus-style examples:

For the HTTP examples, substitute the namespace, release, and environment of
one exact deployment. Success-only duration queries require the status-class
emitter and do not backfill older samples.

```promql
sum by (route, method) (rate(opengeni_http_requests_total{environment="production",namespace="opengeni-production",release="opengeni",component="api"}[5m]))
```

```promql
sum by (route) (rate(opengeni_http_requests_total{environment="production",namespace="opengeni-production",release="opengeni",component="api",status=~"5.."}[5m]))
/
sum by (route) (rate(opengeni_http_requests_total{environment="production",namespace="opengeni-production",release="opengeni",component="api"}[5m]))
```

```promql
histogram_quantile(
  0.95,
  sum by (le, route, method) (rate(opengeni_http_request_duration_seconds_bucket{environment="production",namespace="opengeni-production",release="opengeni",component="api",status_class="2xx"}[5m]))
)
```

```promql
sum by (activity, status) (rate(opengeni_worker_activity_runs_total{environment="production"}[5m]))
```

```promql
sum by (event, method) (increase(opengeni_auth_events_total{environment="production"}[1d]))
```

```promql
sum by (source) (increase(opengeni_signup_acquisition_total{environment="production"}[1d]))
```

```promql
max by (window) (opengeni_active_users{environment="production"})
```

```promql
max by (grant_class) (opengeni_credit_grants_total{environment="production"})
-
max by (grant_class) (opengeni_credit_grants_total{environment="production"} offset 7d)
```

```promql
sum by (surface) (increase(opengeni_user_messages_total{environment="production"}[1d]))
```

```promql
sum by (provider, model) (increase(opengeni_model_tokens_total{environment="production",type="cached_input"}[1d]))
/
sum by (provider, model) (increase(opengeni_model_tokens_total{environment="production",type="input"}[1d]))
```

```promql
sum by (provider, model) (increase(opengeni_model_credits_charged_micros_total{environment="production"}[1d])) / 1e6
-
sum by (provider, model) (increase(opengeni_model_provider_cost_micros_total{environment="production",payer="deployment"}[1d])) / 1e6
```

```promql
sum(increase(opengeni_analytics_consent_total{environment="production",decision="denied"}[7d]))
/
sum(increase(opengeni_analytics_consent_total{environment="production"}[7d]))
```

```promql
histogram_quantile(
  0.95,
  sum by (le, activity) (rate(opengeni_worker_activity_duration_seconds_bucket{environment="production"}[5m]))
)
```

```promql
max(opengeni_turn_oldest_inflight_age_seconds{environment="production"})
```

Minimum production alerts:

- API/worker availability: `/healthz` or `/readyz` is unavailable from probes for more than 2 minutes.
- API errors: 5xx ratio is above 2% for 10 minutes, or any critical route stays above 5% for 5 minutes.
- API latency: p95 latency is above the product SLO for 10 minutes, tracked separately for `/v1/workspaces/:workspaceId/sessions`, event replay, SSE, scheduled-task trigger, and file routes.
- Turn stuck: a physical worker attempt has made no durable progress for more than 15 minutes for 5 minutes. Overlapping recovery attempts are counted and aged independently.
- Turn admission: Temporal's oldest eligible `runAgentTurn` backlog is above 30 seconds for 5 minutes, or a pod remains above 90% of memory-safe slots while eligible work waits. Durable prompts behind a pause do not count.
- Turn startup SLOs: cumulative queue p95 above 5 seconds, queue-to-provider-dispatch p95 above 20 seconds (warning; a paging critical tier above 60 seconds replaces it), or queue-to-first-byte p95 above 120 seconds for 15 minutes with at least five samples. The Helm values are configurable; use the phase dashboard before assigning the delay to the sandbox or provider.
- Model-request latency split: Opengeni's own per-request pre-dispatch work (`opengeni_model_request_pre_dispatch_seconds`: SDK model entry through admission, durable history/audit checkpoints and credit revalidation to the literal provider dispatch) warns when its p95 exceeds 2 seconds for 10 minutes with at least 20 requests. Provider time-to-first-token (`opengeni_model_provider_ttft_seconds{content="any"}`: literal dispatch to the first streamed reasoning-or-answer delta) never alerts on an absolute number; `OpenGeniModelProviderTtftRegression` warns only when a provider's 30-minute p90 exceeds 2x its own trailing 24-hour p90 (offset by 30 minutes), above a 5-second floor, with at least 30 recent and 200 baseline requests, and not while the pre-dispatch condition holds. Where a provider reports response start (`opengeni_model_request_phase_duration_seconds{phase="headers"}`: response headers, or the first provider event on a persistent socket) in its baseline window, the alert judges that (`signal="headers"`), because context size and reasoning length barely move it; other providers are judged on first streamed content (`signal="first_content"`). A provider that is simply slower - reasoning models, subscription routes - stays quiet; the absolute `opengeni_stream_ttft_seconds` view remains on Streaming Health for investigation. Ratio, floor and sample gates are Helm values; a freshly deployed metric has no baseline and stays quiet until it accrues one.
- Streaming write and delivery latency: durable session-event append p99 above 1 second for 10 minutes (warning) or above 2 seconds over a 15-minute window for 10 minutes (critical, which keeps firing for 10 minutes after it clears, so a p99 hovering at 2 seconds pages once), and live NATS publish p99 above 500 ms for 10 minutes. A burst of a few minutes shows only as the warning. Each needs at least 100 observations in its window (`observability.prometheusRule.sessionEventMinSamples`): below 100, a p99 is just the slowest single observation, so one slow write on a quiet deployment must not page.
- Context compaction: an exact active attempt's latest automatic compaction landmark remains durably `started` for 15 minutes. Terminal skips settle normally, and the control-worker projection survives turn-worker replacement while following each resolved model's actual threshold.
- Sandbox create failures: sandbox create failure ratio is above 20% for 10 minutes.
- Sandbox orphan growth: `increase(opengeni_sandbox_orphans_terminated_total[30m]) > 0`.
- Modal backend only: running Modal boxes without a live lease (`opengeni:modal_sandbox_inventory:fresh_max{state="unleased"} > 0` for 15m), warm leases whose exact Modal box is no longer running (`state="lease_missing_instance"` for 15m; draining leases excluded), and a stale/absent `modal_provider` inventory for 15m.
- Codex credential pool: any zero-eligible observation is critical; repeated one-eligible observations are warning-level reduced redundancy. The default PrometheusRule uses `opengeni_codex_pool_low_total{depth="zero"|"one"}`. The matching "Codex eligible credential pool is low" log line is throttled to the first observation per workspace pool depth and then one line per 10 minutes carrying `suppressedCount` and `reason` (`eligible_pool_zero` or `eligible_pool_one`); alert on the counter, not the log. Connected Machine auth-callout denial warnings use the same per-source throttle (one line per minute per rejected bearer or enrollment, with `reason` `invalid_bearer`, `inactive_enrollment`, or `duplicate_runner`); the denial itself is never throttled.
- Worker failures: `runAgentTurn` failure ratio is above 5% for 10 minutes.
- Worker duration: p95 `runAgentTurn` duration is above the expected model/tool budget for 15 minutes.
- Scheduler health: manual scheduled-task conformance does not dispatch a session through Temporal within the configured timeout.
- Storage health: object-storage conformance cannot create, complete, presign, and read a file.
- Streaming health: SSE replay conformance does not return persisted events after reconnect.
- Collector health: collector pod is not ready or its configured OTLP exporter reports failures.
- Secret/sandbox hygiene: conformance detects unintended sandbox environment variables or sandbox backend startup failures.

Total MCP tool duration and the idle Browser/Computer inventory
(`opengeni:sandbox_leases_interaction_only:fresh_max`) remain diagnostic metrics,
not minimum production alerts: elapsed work or a retained holder alone does not
prove a failure. Investigate actual operation failures, uncertain outcomes,
overdue drains and failed snapshots; do not terminate sessions solely to reduce
an inventory count. See [launch monitoring](launch-monitoring.md#evidence-and-operating-rules).

## Azure Reference

The Azure Terraform root lives at `deploy/terraform/azure`. For where agent
sandboxes run beside AKS and how the release scales, see
[Running on AKS](aks.md).

It supports:

- AKS for Opengeni workloads.
- ACR for images.
- Key Vault for runtime secret storage.
- Managed Azure PostgreSQL when `postgres.mode = "managed"`, with optional
  non-secret policies for capacity and `max_connections`
  (`managed_postgres_capacity`), a high-availability standby, custom
  maintenance window, and server update timeout for standby seeding
  (`managed_postgres_availability`), and CPU/connection
  saturation alerts on the observability action group
  (`managed_postgres_alerts`). See `deploy/terraform/azure/README.md`.
- Existing customer Postgres when `postgres.mode = "external"`.
- Existing Temporal endpoint when `temporal.mode = "external"`.
- Managed Azure Blob storage when `object_storage.mode = "managed"` and `object_storage.api = "azure-blob"`.
- Existing Azure Blob or S3-compatible object storage through runtime secrets.
- Optional private networking (`private_networking`, off by default): a created
  or existing virtual network, AKS nodes in it, a private AKS API server, and
  private endpoints with private DNS zones for managed PostgreSQL, the storage
  account, Key Vault, and the registry.

With `private_networking` on, each service keeps its public endpoint until its
`public_network_access_enabled` is set to `false`. PostgreSQL uses a private
endpoint, not a delegated subnet, so an existing managed server moves to
private access in place. An existing AKS cluster cannot move to another
network or to a private API server without being replaced; add the private
endpoints only (`aks.nodes_in_virtual_network = false`) or migrate to a new
cluster. A public endpoint can only be closed when the cluster reaches the
private endpoints: nodes in the virtual network, or an existing network the
operator confirms with `aks.cluster_reaches_existing_network = true`. With the
nodes in the network it must also resolve the service's private zone: a zone
the module links, or an existing zone the operator confirms with
`private_dns_zones.resolution_confirmed = true`. A link on an existing network
counts only when that network uses Azure-provided DNS and the cluster is new;
with custom DNS servers, or on an existing cluster whose running nodes may
still use earlier DNS settings, the operator confirms resolution the same way
(custom DNS servers must forward each service's public zone, such as
`postgres.database.azure.com`, to an Azure resolver that sees the private
zone).
Closing the storage public endpoint breaks every client of signed Blob URLs
outside the network: browsers, Modal and other remote sandbox backends that
download file resources and workspace archives, and Connected Machines. It is
safe only with a sandbox backend inside the network. Egress still leaves through the cluster's public load
balancer; routing it through Azure Firewall is not modelled. The mode is
tested against a mocked provider and has not been applied to a real
subscription from this repository. See
"Private networking" in `deploy/terraform/azure/README.md`.

Set `object_storage.cors_allowed_origins` to `["*"]` so browser SDK hosts can
upload files to signed Blob URLs without per-application registration.

Pod stdout/stderr lives only as long as each pod. To retain it, enable the
optional `aks_container_insights` object together with `observability.enabled`.
It installs the AKS monitoring addon with managed-identity ingestion, one data
collection rule scoped to the listed namespaces (`ContainerLogV2`, Kubernetes
events, and pod inventory by default), and a mandatory daily ingestion cap on
the observability Log Analytics workspace, whose retention stays 30 days.
The cap is shared with Application Insights data in that workspace, so size it
well above normal ingestion; reaching it pauses ingestion until the daily reset.
Two log search alerts notify the observability action group when the cap is
reached or when collection stops. An optional `container_log_transform_kql`
redacts container log content, such as ingress query strings, before it is
retained.
The addon adds a DaemonSet with CPU and memory requests on every node, so check
node headroom first. See `deploy/terraform/azure/README.md`.

Before applying anything in Azure:

1. Keep provider resource names and cleanup notes in private operator-controlled storage outside the repository.
2. Keep secrets in local env files, Key Vault, or Terraform variables that are not committed.
3. Run:

```bash
terraform -chdir=deploy/terraform/azure init
terraform -chdir=deploy/terraform/azure validate
terraform -chdir=deploy/terraform/azure plan
```

After apply, save exact resource names and cleanup commands outside the repository.

## AWS Reference

The AWS Terraform root lives at `deploy/terraform/aws`.

It supports EKS, ECR, S3, AWS Secrets Manager, optional RDS PostgreSQL, and existing Postgres/Temporal endpoints. Use `deploy/helm/opengeni/values.aws-managed.example.yaml` as the non-secret Helm values shape.

With `postgres.mode = "managed"`, the RDS security group admits PostgreSQL from the created VPC CIDR, or from the EKS cluster security group when the root runs in an existing VPC (`network.create_vpc = false`). Declare any other client, including pods on Karpenter or self-managed nodes and Security Groups for Pods, with `postgres.allowed_client_cidrs` and/or `postgres.allowed_security_group_ids`. Existing-VPC deployments upgrading from the old `10.0.0.0/8` rule should read the upgrade note in `deploy/terraform/aws/README.md` first.

Connect to RDS with `?sslmode=require` on `OPENGENI_DATABASE_URL` and
`OPENGENI_MIGRATIONS_DATABASE_URL`. Every Opengeni pool, managed sign-in
included, then encrypts without needing the RDS CA bundle (see the managed
PostgreSQL TLS notes above).

Set `object_storage.cors_allowed_origins` to `["*"]` so browser SDK hosts can
upload files to signed S3 URLs without per-application registration.

Before applying anything in AWS:

1. Keep provider resource names and cleanup notes in private operator-controlled storage outside the repository.
2. Keep secrets in local env files, AWS Secrets Manager, or uncommitted Terraform variables.
3. Run:

```bash
terraform -chdir=deploy/terraform/aws init -backend=false
terraform -chdir=deploy/terraform/aws validate
terraform -chdir=deploy/terraform/aws plan
```

After apply, save exact resource names and cleanup commands outside the repository.

## GCP Reference

The GCP Terraform root lives at `deploy/terraform/gcp`.

It supports GKE, Artifact Registry, GCS, Secret Manager, workload identity, optional Cloud SQL PostgreSQL, and existing Postgres/Temporal endpoints. Use `deploy/helm/opengeni/values.gcp-managed.example.yaml` as the non-secret Helm values shape. The runtime service account's Secret Manager access is scoped to the created runtime secret (plus any IDs listed in `runtime_readable_secret_ids`), not the project; see the upgrade note in `deploy/terraform/gcp/README.md`.

Set `object_storage.cors_allowed_origins` to `["*"]` so browser SDK hosts can
upload files to signed GCS URLs without per-application registration.

Before applying anything in GCP:

1. Keep provider resource names and cleanup notes in private operator-controlled storage outside the repository.
2. Keep secrets in local env files, Secret Manager, or uncommitted Terraform variables.
3. Run:

```bash
terraform -chdir=deploy/terraform/gcp init -backend=false
terraform -chdir=deploy/terraform/gcp validate
terraform -chdir=deploy/terraform/gcp plan
```

After apply, save exact resource names and cleanup commands outside the repository.

## Previews

The public repository does not include a pull-request workflow that deploys to
maintainer-owned infrastructure. The `preview-pr` and `preview-branch` profiles
are reusable stack-contract shapes for operator-owned automation. If an operator
wants preview deployments, they should run `bun run deployment:stack` in their
own CI/CD environment with their own cluster, registry, secrets, and teardown
policy.

Preview profiles are managed-product previews, not fake demos. They use
disposable in-cluster Postgres, Temporal, NATS, and MinIO fixtures so state can
be torn down safely, but they still run the real API, web app, worker, model
provider, and configured sandbox backend. The checked-in
`values.preview-managed.example.yaml` file keeps replicas small and enables the
fixture data plane; generated private runtime artifacts must still provide
managed auth, Resend, Stripe test mode, GitHub App, model-provider, Modal, and
image digest values. Do not use `OPENGENI_SANDBOX_BACKEND=none` for previews
that are meant to validate product behavior.

Preview deployments should be private or maintainer-gated even when signup is
enabled. The source repo may contain the contract, Helm values shape, and
conformance scripts, but not provider secrets, kubeconfigs, Terraform state,
preview tenant data, or unsanitized evidence.

## Cold lost-provider blocker reconciliation

`scripts/operator/reconcile-cold-lost-sandbox-blockers.ts` is the only
supported exceptional repair for blocker rows left by an older provider-loss
transition after the exact lease is already cold. It is not a provider repair,
archive restore, workspace writer, or general-purpose lease editor. Normal
provider-loss handling remains the automatic path described in
[`run-lifecycle.md`](run-lifecycle.md).

Always run the helper from the exact source deployed to the affected control
plane. Its database connection must be the restricted `opengeni_app` role with
row security enabled; preview additionally opens one `REPEATABLE READ, READ
ONLY` transaction and verifies `FORCE ROW LEVEL SECURITY` on every table it
reads. Preview has no provider dependency and makes no provider or apply call.
The operator must obtain the provider observation separately and supply it as
input. An observation is accepted only when its backend/object identity matches
the selected archive reference, its timestamp is canonical UTC, and it is no
more than five minutes old or 60 seconds ahead of the database snapshot.
Missing, `unknown`, stale, future, malformed, or mismatched observations block.

Build one private reviewed input packet containing every variable below. Use
the exact literal `null` for supplied nullable values; omission means “not
supplied” and blocks. Hashes are 64 lowercase hexadecimal characters and times
are canonical ISO-8601 UTC strings.

| Fence                | Environment variables                                                                                                                                                                                                                                |
| --- | --- |
| Locator              | `OPENGENI_RECOVERY_ACCOUNT_ID`, `OPENGENI_RECOVERY_WORKSPACE_ID`, `OPENGENI_RECOVERY_SESSION_ID`, `OPENGENI_RECOVERY_SANDBOX_GROUP_ID`                                                                                                               |
| Lease/loss           | `OPENGENI_RECOVERY_LEASE_ID`, `OPENGENI_RECOVERY_BACKEND`, `OPENGENI_RECOVERY_CURRENT_EPOCH`, `OPENGENI_RECOVERY_LOST_EPOCH`, `OPENGENI_RECOVERY_LOST_INSTANCE_ID`, `OPENGENI_RECOVERY_REFCOUNT`, `OPENGENI_RECOVERY_PROVIDER_BACKEND`               |
| Route                | `OPENGENI_RECOVERY_ROUTE_KIND`, `OPENGENI_RECOVERY_ROUTE_TARGET_ID`, `OPENGENI_RECOVERY_ROUTE_EPOCH`                                                                                                                                                 |
| Workspace/restore    | `OPENGENI_RECOVERY_WORKSPACE_GENERATION`, `OPENGENI_RECOVERY_WORKSPACE_STATUS`, `OPENGENI_RECOVERY_RESTORE_STATUS`, `OPENGENI_RECOVERY_RESTORE_FAILURE_CODE`                                                                                         |
| Archive generation   | `OPENGENI_RECOVERY_ARCHIVE_GENERATION`, `OPENGENI_RECOVERY_ARCHIVE_COMPLETE`                                                                                                                                                                         |
| Descriptor/object    | `OPENGENI_RECOVERY_ARCHIVE_DESCRIPTOR_VERSION`, `OPENGENI_RECOVERY_ARCHIVE_REVISION`, `OPENGENI_RECOVERY_ARCHIVE_OBJECT_KIND`, `OPENGENI_RECOVERY_ARCHIVE_OBJECT_ID`                                                                                 |
| Reference integrity  | `OPENGENI_RECOVERY_ARCHIVE_DESCRIPTOR_REFERENCE_BYTES`, `OPENGENI_RECOVERY_ARCHIVE_DESCRIPTOR_REFERENCE_SHA256`, `OPENGENI_RECOVERY_ARCHIVE_REFERENCE_BYTES`, `OPENGENI_RECOVERY_ARCHIVE_REFERENCE_SHA256`                                           |
| Workspace tree       | `OPENGENI_RECOVERY_ARCHIVE_TREE_FINGERPRINT_ALGORITHM`, `OPENGENI_RECOVERY_ARCHIVE_TREE_FINGERPRINT_SHA256`, `OPENGENI_RECOVERY_ARCHIVE_TREE_ENTRY_COUNT`, `OPENGENI_RECOVERY_ARCHIVE_TREE_FILE_COUNT`, `OPENGENI_RECOVERY_ARCHIVE_TOTAL_FILE_BYTES` |
| Capture/verification | `OPENGENI_RECOVERY_ARCHIVE_CAPTURED_AT`, `OPENGENI_RECOVERY_ARCHIVE_VERIFICATION_STATE`, `OPENGENI_RECOVERY_ARCHIVE_VERIFIED_REVISION`, `OPENGENI_RECOVERY_ARCHIVE_VERIFIED_AT`                                                                      |
| External observation | `OPENGENI_RECOVERY_PROVIDER_OBJECT_KIND`, `OPENGENI_RECOVERY_PROVIDER_OBJECT_ID`, `OPENGENI_RECOVERY_PROVIDER_OBJECT_STATUS`, `OPENGENI_RECOVERY_PROVIDER_OBJECT_OBSERVED_AT`                                                                        |

The descriptor's `archiveBytes`/`archiveSha256` describe the opaque provider
reference payload. Preview independently decodes `workspaceArchive` and
recomputes that payload's bytes/SHA. `workspace.totalFileBytes` is the sum of
file contents, while `workspace.sha256` is the deterministic GNU-tar full-tree
fingerprint covering names, kinds, modes, symlink targets, and file bytes. They
are distinct facts. `capturedAt` is never used as verification time;
`verifiedAt` is authoritative only when workspace status is `ready`, the
verified revision matches the selected descriptor, and the timestamp is valid.

Run preview:

```bash
OPENGENI_COLD_LOST_LEASE_RECONCILE=preview \
  bun scripts/operator/reconcile-cold-lost-sandbox-blockers.ts
```

The command emits one
`OPENGENI_COLD_LOST_LEASE_RECONCILE_PREVIEW=<json>` receipt. Exit `0` means
`eligible`; exit `2` means blocked. Keep the receipt as private operator
evidence. It binds the complete expected and observed tuple, provider
observation, and every process/admission/PTY/holder/interruption identity and
linkage in a deterministic `clrp1:<sha256>` ID. A missing lease explicitly sets
`inventoryComplete:false` and blocks rather than reporting an authoritative
empty inventory.

Only after independent review of that exact eligible receipt may an authorized
operator rerun the **same input packet** with its preview ID:

```bash
OPENGENI_COLD_LOST_LEASE_RECONCILE=apply \
OPENGENI_RECOVERY_PREVIEW_ID='clrp1:<reviewed-sha256>' \
  bun scripts/operator/reconcile-cold-lost-sandbox-blockers.ts
```

Apply re-previews before locking, locks the exact blocker rows and lease,
re-reads the complete receipt under those locks, and returns `stale` or
`blocked` on any drift. A successful apply only marks exact active retained
processes lost, rejects their exact unsettled admissions, closes exact open
PTYs, deletes the matching process holders, and recomputes lease counters. It
does not advance the epoch, modify archive/workspace generations or recovery
truth, invoke a provider, terminate/create a sandbox, restore an archive, write
the workspace, alter session control/queue/goal state, or replay an operation.

## Conformance

A deployment is not acceptable until it proves:

- API health works.
- Migrations run safely.
- Postgres and pgvector are available.
- Temporal is reachable and workers can poll the task queue.
- NATS pub/sub works.
- SSE reconnect replays from Postgres.
- Object storage can write/read.
- Sandbox backend can start and does not receive unintended credentials.
- A scripted session can create, stream, replay, run, and complete.
- A scheduled task can be created, manually triggered through Temporal, dispatch a session, and be cleaned up.
- Logs, metrics, and traces carry enough correlation data for production debugging.

Use `bun run deployment:stack`, `bun run deployment:preflight`, provider
Terraform validation, Helm rendering, and this conformance suite as the merge
and release gate for deployment changes.


### Background-command launch authority (0419)

Migration `0419_background_command_launch_authority.sql` is rolling: nullable
launch turn/attempt/generation columns and an immutable identity fence let older
adoption writers remain compatible. New writers stamp the existing accepted
attempt; terminal commands use that receipt without creating a personal grant.
Historical managed rows may derive it from their exact retained process, while
unattributed Connected Machine rows remain service-owned. Deploy the new API and
worker together to enable command and wait-timeout causal admission.

### Connection access policies (migration 0424)

Drain every API, control worker, and turn worker before applying
`0424_model_connection_access.sql`. Restart only the policy-aware binary; older
workers do not enforce per-connection model restrictions and must not be used as
rollback images once restrictions are configured. Existing connections retain
unrestricted models and their prior workspace reach. See
[model connection access](model-connection-access.md).

## Feedback storage activation

Migration `0425_feedback_submissions.sql` extends the exact runtime table/privilege
contract. Stop old API and both worker types, migrate, run `db:provision-roles`,
and start the feedback-aware binary. Do not restart an older binary afterward.
See [Feedback](feedback.md) for API, privacy, and retention behavior.

## Message-point fork activation

Migration `0429_message_boundary_session_forks.sql` adds the exact runtime
routine for message-boundary forks. Stop API, control-worker, and turn-worker
processes before migrating, run `db:provision-roles`, and start only the new
binary afterward. Do not use an older binary as the rollback image after this
routine contract changes. Whole-session forks retain their existing signature.
See [Forking at a message](organization-tenancy.md#forking-at-a-message) for
boundary validation and compacted-history limitations.

### Restricting native human accounts

Set `OPENGENI_ALLOWED_USER_EMAILS` to a comma-separated list of exact email
addresses to restrict native human signup, sign-in and existing browser sessions.
Addresses are case-insensitive; email verification follows the
[password sign-up setting](#password-sign-up-email-verification). Unset keeps
open registration; an explicitly empty or invalid list fails startup. Apply the
same value to all API replicas and restart them when changing the list.

`OPENGENI_FIRST_ACCOUNT_SETUP_CODE` (at least 16 characters) protects a new
deployment's first account: while no account exists, email sign-up needs this
code, and the client config reports `setupCodeRequired` so the sign-up form
asks for it. Once any account exists the code is neither asked for nor
accepted. Microsoft, Google, GitHub and Apple sign-up prove the address and
need no code. The Helm self-host profile generates it in the runtime Secret.

`OPENGENI_ALLOWED_USER_EMAIL_DOMAINS` (comma-separated, such as `example.com`)
also admits addresses at those domains, an exact match (`example.com` does not
admit `team.example.com`). A domain match needs proof that the person owns the
address: Microsoft or Google sign-up with a verified email, or email sign-up
with email verification on. Microsoft must be a work or school account whose
tenant verified the domain, and Google a Workspace account (`hd`). Personal
Microsoft accounts, consumer Google accounts, GitHub, Apple and
passkey sign-up never admit a domain match, since an address verified there
stays verified after its owner leaves the company; where Microsoft is
configured, a refused domain sign-up
answers `SIGNUP_MICROSOFT_ONLY` so the person is told to use it. While no
account exists, only email sign-up with the setup code creates the first one.
With domains set,
`OPENGENI_ALLOWED_USER_EMAILS` may be empty.

`OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY=true` creates new accounts only with
Microsoft sign-in (it needs Microsoft sign-in configured, and the client config
reports `signUpMicrosoftOnly`). Other sign-up methods answer `403
SIGNUP_MICROSOFT_ONLY`, and OAuth callbacks redirect with
`error=signup_microsoft_only`. The first account, made with the setup code, and
invited-user account setup are unaffected, and existing accounts sign in as
before.

This is deployment admission, not an organization membership grant. It does not
change organization API keys, external-user authentication, sandbox credentials,
webhook signatures or signed storage URLs. Review existing issued credentials
separately when restricting an already-running deployment: removing an email does
not revoke its previously issued API keys or cancel already accepted work.

### One organization for everyone who signs in

A self-hosted deployment for one company can put everyone who signs in into one
organization instead of having each person create their own. Set
`OPENGENI_DEFAULT_ORGANIZATION_ID` to that organization's id (create it first,
by signing in and setting it up as its owner; the id is in the organization's
settings and its URLs). It needs `OPENGENI_PRODUCT_ACCESS_MODE=managed` and has
no plan requirement. Unset, sign-in and organization onboarding are unchanged.

Every sign-in with a verified email by someone who isn't in the organization
joins it as a member and skips organization onboarding:

- A pending invitation to the organization wins, including one sent to the
  email before the person had an account: they accept it with the role an admin
  chose. A pending invitation as a member is accepted for them at sign-in.
- Someone suspended or removed (or who left) is not added back, also not
  through another account of the same mailbox while their account exists
  (case and a `+tag` in the address are ignored, so `alice+1@` counts as
  `alice@`). An admin can invite them again. Deleting an account erases its
  email, so a person who deletes theirs is not recognised afterwards: to keep
  someone out for good, remove them from your identity provider or the
  domain's mailboxes, or use `OPENGENI_ALLOWED_USER_EMAILS`.
- People already in the organization, and people who already set up their own
  organization before the setting was turned on, keep their memberships; the
  latter also join the default organization at their next sign-in.
- The join is an invitation from an owner or admin of the organization,
  accepted by the person, so it is in the organization's audit trail like any
  invitation. The organization needs at least one active owner or admin.

This adds everyone who can make an account with a verified email, by any sign-in
method. A Google OAuth client of type Internal or a Microsoft tenant limits only
that sign-in method: email and password sign-up stays open (unless
`OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED=false`), and so may GitHub or passkey
sign-up. So limit who joins with one of:

- `OPENGENI_DEFAULT_ORGANIZATION_EMAIL_DOMAINS` (recommended), a
  comma-separated list of email domains (`example.com,example.org`, exact
  domains, not subdomains): only verified emails in those domains join, and
  everyone else goes through ordinary organization onboarding.
- [`OPENGENI_ALLOWED_USER_EMAILS` or
  `OPENGENI_ALLOWED_USER_EMAIL_DOMAINS`](#restricting-native-human-accounts),
  which limit who can sign in at all.

The domain list is only as strong as email verification: keep
`OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION` on. Passkey-only accounts
have no email and never join. With neither list set and sign-ups open, the API
logs a warning at startup.

A malformed id or domain list fails startup. An organization that doesn't exist
(or has no active owner or admin) logs a warning at startup, and
`Could not add a person to the default organization` with a `reason`
(`missing_organization`, `no_admin` or `command_failed`) at most once a minute
per API replica while people sign in or open onboarding. It joins nobody and
leaves sign-in working as if the setting were unset. Apply the same values to
every API replica.
[Entra SSO](entra-sso.md) joining is unchanged and uses the same join.

Every managed account creation logs one info line, `Managed account created`,
with `managedAuthUserId`, `placementOrganizationId` (the organization it landed
in, or `none` while it goes through onboarding) and `placementVia`
(`default_organization`, `invitation` or `onboarding`). Joining an organization
afterwards logs `Managed account joined an organization` with `placementVia`
`default_organization`, `invitation`, `entra_sso` (any Entra SSO sign-in that
adds the person) or `self_created` (the person set up their own in
onboarding). Lines carry ids only, never
emails or names; the attributes appear with
`OPENGENI_OBSERVABILITY_STRUCTURED_LOGS=true` (the Helm chart's default). The
counter `opengeni_managed_account_placements_total{event,via}` counts the same.

### Individual Claude subscription account activation

Migration 0598 is a maintenance cutover. Stop every old API, control worker and
turn worker, including idle database connections. Supply the exact runtime login
list through OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES and the existing
OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY to the normal TypeScript migrator. Plain
SQL cannot perform the encrypted credential conversion. An installation with no
legacy Claude credentials needs no encryption key for this migration.

The non-superuser schema owner performs one atomic conversion. It preserves
credential IDs, logical generations, tokens, model/workspace access and valid
usage readings, imports the prior primary with rotation disabled, and retires
native single-connection subscription writes. Accepted turns, child results and
scheduled inputs retain their producer scope and exact history. The migration
restores original FORCE-RLS and trigger modes on success; any failure rolls back
DDL, converted credentials and the activation receipt together. Never restart
a pre-cutover image after commit. Restart sign-in attempts that were pending
during the cutover. Anthropic API-key connections are unchanged.

### Codex on the shared subscription core (0689)

Migration `0689_subscription_core_codex_cutover.sql` is a one-way maintenance
cutover. It moves every organization's Codex (ChatGPT subscription) state onto
the shared subscription core and enables the Codex cutover for every
organization in the same transaction. Design record:
[subscription core, PR 3](design/subscription-core-2026-10-07.md#pr-3-the-drained-codex-cutover).
The dormant core Codex writers (rolling migration 0688, after 0679 credit consent) ship before it, so
connect, disconnect and redemption keep working on the core once 0689
enables the cutover.

M3 PR 4 is a **runtime-only deletion**, not a cutover operation. Merging its
source does not activate it. Start that binary only after the drained,
codec-aware 0689 transaction has committed its receipt and the matching runtime
readiness check succeeds. A missing or disabled Codex cutover row now means
fail-closed maintenance; it must never consult the scrubbed legacy decision
tables. Do not restart an older binary after scrub, remove a gate to recover,
or bypass the receipt. Fix forward. Schema/columns, historical SQL, the codec
stage, migration dispatch, seeding and readiness remain intact.

Migrated logins without a verified signed-in upstream person remain separate;
reconnect returns `identity_unverified` (409) rather than guessing which person
owns them. An authorized administrator can disconnect the old login and then
connect anew. Live chat/operation leases or unresolved provider-started
redemptions still refuse disconnect; expired leases are retired under the
connection lock. A personal legacy alias can be disconnected only by its owner
from their own Personal workspace. Disconnect-all followed by reconnect starts
a higher personal-authority generation, so old frozen work does not regain it.
Scheduled-task renames and pause/resume preserve execution digests both before
and after authority backfill; firings consume the accepted revision's frozen
authority, with no personal entry for a missing human authorizer.

Rolling 0688 keeps owner-only writer implementations outside the previous
binary's runtime capability inventory, in `opengeni_subscription_internal`.
Never grant that schema or its functions to runtime roles to repair readiness.
Old and new binaries remain compatible before 0689; after 0689, only matching
cutover binaries may start.

Duplicate personal and shared connection ceilings, and local assignment policies,
merge the model policies of **enabled** rows only; a paused unrestricted row cannot
widen an enabled restricted one. If every source is paused, its model union stays
paused. This includes Personal-workspace rows with NULL stored account IDs and
verified user-authority rows identifying the same upstream person/account. SQL
parity independently checks the connection ceiling (`connection_model_policies`)
as well as the local assignment union; a mismatch rolls back before activation.
The repair preserves legitimate enabled unions and canonical credentials/aliases;
it does not reject representable duplicates. Extra-credit opt-in carries forward only when all merged rows
opted in, retaining the maximum consent version. A mixed opt-in is disabled and
reported as `extra_credit_consent_conflict_disabled`; an administrator may make
a fresh explicit decision after cutover. Live/Apps retain their existing source
policy; automatic chat catalogs consider both eligible shared pools. Personal
funding outside a Personal workspace requires the exact durable accepted turn,
not a viewer's live membership. Prompt admission checks this frozen context
inside its transaction; generic shared-workspace catalogs remain personal-free.

**1. Inventory (before the window).** Record the source counts the migration
will compare, by organization and legacy source, as the schema owner:

```sql
SELECT account_id, authority_scope, count(*) FROM codex_subscription_credentials GROUP BY 1, 2;
SELECT account_id, count(*) FROM codex_capacity_waiters WHERE status = 'waiting' GROUP BY 1;
SELECT account_id, count(*) FROM codex_credential_leases WHERE leased_until > now() GROUP BY 1;
SELECT account_id, count(*) FROM codex_apps_settings WHERE credential_id IS NOT NULL GROUP BY 1;
SELECT account_id, count(*) FROM sessions
  WHERE codex_pinned_credential_id IS NOT NULL OR codex_last_credential_id IS NOT NULL GROUP BY 1;
```

The migrator runs the same queries inside its owner window; these are for
your change record.

**2. Stop and drain.** Stop every API, control worker and turn worker of the
old and the new release, including idle pooled connections. Drain processes,
not work: queued, waiting, checkpointed and scheduled work stays in the
database and is moved by the migration. Do not cancel turns.

**3. Back up.** Take a consistent database backup (or snapshot) after the drain
and before migrating. It is the only recovery point before the one-way commit.

**4. Migrate.** Run the normal TypeScript migrator (plain `psql` cannot run the
codec stage and is refused) as the schema owner with:

- `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`: the complete list of old and
  new runtime logins (for example `["opengeni_app"]`). Any live session for a
  listed login aborts with SQLSTATE `55000` before anything changes;
- `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`: the existing key. Each credential is
  decrypted and re-encrypted through the environment codec and read back
  before the legacy copy is retired. An installation without legacy Codex
  credentials needs no key.

The migration aborts and rolls back everything (`55000`) on: a drained-check
failure; an undecodable credential (fixed message, no material); identity or
ownership ambiguity (the message lists content-free classes such as
`provider_identity_mismatch`, `personal_workspace_owner_ambiguous`,
`personal_owner_missing`, `fedramp_mismatch`, `unrepresentable_status`,
`session_owner_ambiguous`); pre-existing core Codex state; or any parity
mismatch (`0689 parity mismatch (<metrics>)`). A database error while writing
the core surfaces only as `could not write the shared core (SQLSTATE <code>,
<constraint>)`: no statement parameter, credential, label or email leaves the
migration. Fix the named legacy rows (for example disconnect a duplicate
account whose `id_token` names another ChatGPT account) and run the migrator
again; nothing was committed.

**5. Provision roles and start.** Run `db:provision-roles`, then start only
binaries of this release. Runtime readiness refuses a database without the 0689
receipt (`opengeni_private.subscription_codex_cutover_v1_active()`), so a new
binary cannot run before the migration, and an older binary must never be
restarted after it.

**6. Validate after start.**

- Runtime posture is ready on every API and worker.
- The parity report has no mismatch:
  `SELECT metric, account_id, legacy_count, core_count FROM
  opengeni_private.subscription_codex_cutover_report WHERE legacy_count <>
  core_count AND metric NOT LIKE 'disposition:%';` returns no rows. Rows named
  `disposition:*` record accepted non-parity outcomes (for example a Personal
  workspace's Apps designation, which cannot point at a personal connection;
  dropped Personal-pool rotation rows; expired leases; pins the session owner
  may not use; organization accounts whose reach over later workspaces is kept
  by auto-assignment, `organization_reach_auto_assigned`; logins whose ChatGPT
  person is unknown or contradictory kept as separate connections,
  `person_identity_*_kept_separate`; two logins of one person in one pool
  merged, `duplicate_pool_policy_merged`).
- Every organization has `subscription_provider_cutovers (provider = 'codex',
  enabled = true)`.
- Spot-check a workspace's Codex accounts, source and rotation in the web UI or
  `GET /v1/workspaces/:id/codex/status`; legacy account ids still resolve
  through aliases.
- Waiting Codex turns resume on their own when capacity returns (their waiter
  ids and wake revisions were preserved); no workflow reset is needed.

**Release notes (behaviour users can see).**

- Different people's logins of one ChatGPT Team/Business/Enterprise workspace
  are separate accounts on the core (legacy kept one per pool and replaced the
  older login on reconnect). Signing in again replaces only your own login.
- A workspace in `automatic` mode with its own accounts now also admits the
  organization's accounts (the core treats both shared pools as eligible), and
  accounts connected in a Personal workspace become their owner's personal
  connections, used only for the owner's own work and as Personal-workspace
  fallback where allowed (D-18).

**Containment.** An organization administrator (or an operator acting for one)
may set that organization's Codex cutover row `enabled = false`. That is
fail-closed maintenance: Codex routes answer `503 subscription_core_cutover_disabled`,
Codex turns fail with typed copy or stay parked, and nothing reads a legacy
Codex table. The row cannot be deleted by the application role nor moved to
another provider or organization, and every new organization is seeded
enabled.

**Fix forward.** After commit there is no down migration and no rollback image.
Restoring the pre-migration backup discards every change made since; use it
only if the migration itself is wrong and no traffic has been served. Otherwise
ship a fix-forward binary and, if data needs repair, a narrowly scoped forward
migration that is idempotent, alias-aware and parity-checked. Keep affected
organizations switched off meanwhile. Never copy rows back to the legacy
tables, drop aliases, reset refresh generations or clear waiters.

### Shared subscription core generic precursor (0712)

Migration `0712_subscription_core_generic_precursor.sql` is **rolling**: deploy
it like any release, without draining. Design record:
[subscription core, PR 0a](design/subscription-core-2026-10-07.md#pr-0a-receipts-restrictions-and-personal-helpers).
It requires 0689 and acts on deploy. Like 0706, it grants to the configured
application roles: a deployment whose runtime role is not `opengeni_app`
(dedicated schema or custom role) must pass them through
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (the Helm chart's migration
secret already does), or `migrate` stops before applying anything.

- Provider cutover receipts. Codex has one; SuperGrok (`xai`) and Claude get
  theirs only from their own drained cutovers. A binary of this release
  refuses to start against a database without the Codex receipt.
- No runtime or migration-owner role can insert or enable a
  `subscription_provider_cutovers` row, or insert a `subscription_connections`
  row, for `xai` or `claude` before their receipts, and none can delete a
  cutover row (superusers bypass row security). No cutover row or connection
  can change its organization or provider, whoever updates it. Disabling a row
  (Codex containment) still works.
- A settings primary that pointed at another provider's connection is cleared.
- Codex connects emit the `model.connected` lifecycle fact again.

Codex chat, connect, refresh and containment behave as before. SuperGrok and
Claude keep running on their legacy path.

Codex connections created between 0689 and 0712 have no `model.connected`
fact; the operator-run lifecycle backfill does not read core connections.

**Readiness report and inventory.** As the migration owner:

```sql
SELECT provider, metric, account_id, legacy_count, core_count
FROM opengeni_private.subscription_cutover_report
WHERE metric LIKE 'readiness:%' OR metric LIKE 'inventory:%'
  OR metric = 'disposition:primary_of_other_provider_cleared'
ORDER BY provider, metric, account_id NULLS LAST;
```

`inventory:switch_rows_without_receipt` and
`inventory:connections_without_receipt` count, per provider and organization,
the `xai` and `claude` rows that existed at 0712. They were never usable and
grant nothing, but the SuperGrok and Claude cutovers abort on them, so they
must be removed before those cutovers. Row security hides them from the
migration owner; inspect and remove them as a superuser (or another role with
`BYPASSRLS`), after checking each connection is not in use:

```sql
-- Only providers without a receipt: never run this for a provider whose
-- cutover has committed (its rows are live).
SELECT account_id, provider, enabled
FROM subscription_provider_cutovers cutover
WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.subscription_provider_cutover_receipts receipt
  WHERE receipt.provider = cutover.provider);
SELECT account_id, provider, id, ownership, status
FROM subscription_connections connection
WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.subscription_provider_cutover_receipts receipt
  WHERE receipt.provider = connection.provider);
DELETE FROM subscription_provider_cutovers cutover
WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.subscription_provider_cutover_receipts receipt
  WHERE receipt.provider = cutover.provider);
DELETE FROM subscription_connections connection
WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.subscription_provider_cutover_receipts receipt
  WHERE receipt.provider = connection.provider);
```

`readiness:owners_with_multiple_current_personal_generations` counts Codex
owners whose active personal connections carry more than one current
authority generation (`core_count`; the row with a NULL `account_id` is the
total). New work those owners accept gets no personal Codex access. If the
total is not zero, raise it with the product owner; the repair is a separate
decision and is not part of this migration.

### Provider-keyed reach (0713)

Migration `0713_subscription_core_provider_keyed_reach.sql` is **rolling**:
deploy it like any release, without draining. Design record:
[subscription core, PR 0c](design/subscription-core-2026-10-07.md#pr-0c-provider-keyed-cutover-planner-and-organization-reach).
It requires 0689 and acts on deploy. Like 0712, it grants its three new
runtime routines to the configured application roles: a deployment whose
runtime role is not `opengeni_app` must pass them through
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (the Helm chart's migration
secret already does).

- The reach rows that assign an organization connection to workspaces created
  later (`opengeni_private.subscription_codex_auto_assignments`) gain a
  `provider` column; every existing row is a Codex row and is kept exactly.
  The new routines read them through the owner-only view
  `opengeni_private.subscription_core_auto_assignments`; the table keeps its
  name, and the column its `codex` default for older binaries' reach writes,
  until the retirement migration (0751, "Subscription legacy retirement"
  below), which renames the table to the view's name.
- Applying reach on workspace and Personal-workspace creation, reading and
  setting reach, plan-change history and the organization workspace inventory
  take the provider as data, so a later SuperGrok or Claude cutover adds rows,
  not routines.
- Codex behaves as before, and older binaries keep working: every Codex-named
  routine keeps its name, signature and grants and acts on the same rows.

**Locks.** 0713 locks owner data only, first and in this order: the reach
table `ACCESS EXCLUSIVE`, then the provider registry `SHARE ROW EXCLUSIVE`,
which no runtime lock conflicts with. It locks no workspace, membership,
connection or assignment table, so it cannot deadlock with runtime work.
While it runs, workspace and Personal-workspace creation, access-editor
reach changes and deleting a subscription connection or an organization
(their cascades reach the reach table) wait for it briefly. If a transaction
already using the reach table keeps it past the runner's 5-second
`lock_timeout`, the Job fails without recording 0713 and changes nothing;
retry the Job.

Nothing else needs an operator.

### Workspace-managed accounts as organization accounts (0714)

Migration `0714_subscription_workspace_managed_organization_accounts.sql` is
**rolling**. It changes no row: since 0689 an account connected in a shared
workspace is already a shared connection of the organization, scoped to that
workspace and managed by it. The migration only lets the organization access
editor's reach setters (`set_subscription_core_reach` and its Codex wrapper
`set_subscription_codex_reach`, from 0713) accept such a connection when its
manager is a shared workspace of the organization, so an organization
administrator can give it to the whole
organization, chosen workspaces or chosen people without reconnecting. Design
record: [workspace-managed connections as organization accounts](design/subscription-core-2026-10-07.md#54-workspace-managed-connections-as-organization-accounts).
It also adds one routine, `opengeni_private.set_subscription_core_reach_allocator`
(organization administrators only, granted to the application roles like the
setters): the organization's rotation switch sets the reach row's switch
without copying the connection's model list, which the managing workspace's
administrators also write. The organization's choices for other workspaces
live on its organization-pool rows and that reach row, so a managing
workspace can narrow other workspaces' use but never widen it; giving such an
account to every workspace stores every workspace's row plus the reach
instead of organization scope. Each route's rotation switch shows and flips
its own side's copies; a request is unchanged only when every copy it writes
already has the value. 0714 also makes the reach reader
(`opengeni_private.subscription_core_reach`) report the reach row's switch and
model list, additive keys older binaries ignore.
It needs no drain or window (but see the Rollout rule and Rollback below for
sharing and people choices): older binaries never call the helper for a
managed connection and read the same rows with the same meaning. This
release's API calls the new routine on every organization rotation switch and
access save, so apply 0714 before rolling out the API (the normal order). It can ship
alone or in the same release as the SuperGrok and Claude cutovers. It must
run after 0713 (ordinal order guarantees it).

**Parity check.** Run this read-only inventory before and after the release
as a superuser or another role with `BYPASSRLS` (row security hides these
tables from the migration owner, so as that role every count reads 0). The
migration writes no row, so run it immediately before and after applying
0714: the counts must be identical. Later comparisons can differ only by
accounts connected or disconnected in between (check those against the
connect and disconnect audit events). In every run
`personal_managed` must be 0 (a shared connection managed by a
Personal workspace is not an organization account; investigate before any
repair). On a database without 0713 yet, the reach table is still named
`opengeni_private.subscription_codex_auto_assignments`:

```sql
SELECT connection.account_id, connection.provider,
  count(*) AS managed,
  count(*) FILTER (WHERE connection.scope_kind = 'workspaces') AS workspaces_scope,
  count(*) FILTER (WHERE membership.id IS NOT NULL) AS personal_managed,
  count(policy.connection_id) AS local_policies,
  count(auto.connection_id) AS reach_rows
FROM subscription_connections connection
LEFT JOIN organization_memberships membership
  ON membership.account_id = connection.account_id
  AND membership.personal_workspace_id = connection.managed_by_workspace_id
LEFT JOIN subscription_connection_assignment_policies policy
  ON policy.connection_id = connection.id
  AND policy.workspace_id = connection.managed_by_workspace_id
  AND policy.inference_pool = 'workspace'
LEFT JOIN opengeni_private.subscription_core_auto_assignments auto
  ON auto.connection_id = connection.id
WHERE connection.ownership = 'shared' AND connection.disconnected_at IS NULL
  AND connection.managed_by_workspace_id IS NOT NULL
GROUP BY connection.account_id, connection.provider
ORDER BY connection.account_id, connection.provider;
```

The inventory compares counts. To compare every subscription row, rehearse
on a restored copy of the production backup (live traffic changes leases and
waits, so a live before/after digest differs for unrelated reasons): run this
block as a superuser before and after applying 0714 there; every digest must
match. Run it with the application data schema first on the `search_path`
(the block reads `current_schema()`).

```sql
DO $$
DECLARE source record; digest text;
BEGIN
  FOR source IN SELECT table_schema, table_name FROM information_schema.columns
    WHERE column_name = 'account_id' AND table_name LIKE 'subscription%'
      AND table_schema IN (current_schema(), 'opengeni_private')
    ORDER BY 1, 2
  LOOP
    EXECUTE format('SELECT md5(coalesce(string_agg(to_jsonb(r)::text, %L ORDER BY to_jsonb(r)::text), %L)) FROM %I.%I r',
      ',', '', source.table_schema, source.table_name) INTO digest;
    RAISE NOTICE '%.%: %', source.table_schema, source.table_name, digest;
  END LOOP;
END $$;
```

**Rollout rule.** Do not share a workspace-managed account with other
workspaces until every API pod runs this release: an older pod still lets
another workspace's route switch only the connection, and the managing
workspace's next "on" would then undo the organization's "off" for every other
workspace. A managing workspace's "on" that lands on an older pod after the
organization switched the account on is answered "unchanged" and lost; it takes
effect when retried on this release. Do not limit any account to chosen people
(`allowedPeople`) until every API pod runs this release. An older pod reads a
people-scoped account as "no workspaces", and a save there would switch it back
to workspace scope (leaving its people rows behind). Workspace-managed accounts
can't be limited to people at all (`peopleSupported: false`, refused with 422)
so their workspace's administrators keep managing them. Organizations with more
than 1000 memberships (revoked ones count) are not offered people: the member
list refuses them, so the editor reads `peopleSupported: false`. An account
that already has people there can still have them kept or removed and its
models edited; adding someone is refused with 422.

**Rollback.** The same rules hold before an older API image runs again. Older
organization routes refuse workspace-managed accounts, so a shared one can't
be narrowed after the rollback. Before rolling back, run this read-only check
as a superuser or `BYPASSRLS` role (like the parity check). Row security hides
these tables from any other role, including the migration owner, where an
empty result proves nothing, so under one the block stops with an error; run
it again as a superuser or `BYPASSRLS` role. Run it in `psql` from a file or
standard input (`psql -X -f check.sql`, or `psql -X -f - < check.sql`), or
paste it; never with `psql -c`, which runs only the first `\set` and checks
nothing. The two `\set` lines make the guard's error abort the transaction,
so both queries fail even when `~/.psqlrc` sets `ON_ERROR_ROLLBACK`, which
would otherwise undo the error and print the passing empty results. Keep the
`\\` that ends the second line: it ends the `\set` when a terminal pastes the
block as one line. From a file or standard input, psql stops at the guard and
exits with status 3. Pasted, or read with `\i`, the queries fail or are
skipped. If the prompt then shows `!` (`=!>`), the session is still in an
aborted transaction: send `ROLLBACK` before anything else. That happens after
`\i`, or after a one-line paste when `ON_ERROR_STOP` was already on (as it is
after an earlier run of this block in the same session). Both queries must
return no rows:

```sql
\set ON_ERROR_ROLLBACK off
\set ON_ERROR_STOP on \\
BEGIN TRANSACTION READ ONLY;
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles
      WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'run the 0714 rollback check as a superuser or BYPASSRLS role';
  END IF;
END $$;
SELECT connection.account_id, connection.provider, connection.id,
  connection.managed_by_workspace_id,
  coalesce(to_jsonb(connection.allowed_model_ids), 'null'::jsonb)
    AS allowed_models
FROM subscription_connections connection
WHERE connection.ownership = 'shared' AND connection.disconnected_at IS NULL
  AND connection.managed_by_workspace_id IS NOT NULL
  AND (EXISTS (SELECT 1 FROM subscription_connection_assignment_policies policy
      WHERE policy.connection_id = connection.id
        AND policy.inference_pool = 'organization')
    OR EXISTS (SELECT 1 FROM subscription_connection_workspaces assignment
      WHERE assignment.connection_id = connection.id
        AND assignment.workspace_id <> connection.managed_by_workspace_id)
    OR EXISTS (SELECT 1 FROM opengeni_private.subscription_core_auto_assignments auto
      WHERE auto.connection_id = connection.id))
ORDER BY connection.account_id, connection.provider, connection.id;
SELECT connection.account_id, connection.provider, connection.id,
  connection.managed_by_workspace_id
FROM subscription_connections connection
JOIN subscription_connection_assignment_policies own
  ON own.connection_id = connection.id AND own.inference_pool = 'workspace'
  AND own.workspace_id = connection.managed_by_workspace_id
WHERE connection.ownership = 'shared' AND connection.disconnected_at IS NULL
  AND connection.allocator_enabled AND NOT own.allocator_enabled;
COMMIT;
```

Clear the rows in this order:

1. For each row of the first query, that organization's administrator narrows
   the account back to its workspace with both `allowedWorkspaces: []` and
   `allowPersonalWorkspaces: false` (an account given to the whole organization
   otherwise stays in every Personal workspace), and with `allowedModels` set
   to the row's `allowed_models`: `null` when it prints `null` (every model),
   otherwise the printed list, including `[]` when the managing workspace chose
   no models. Never turn a `null` into `[]`, which admits none, or a printed
   `[]` into `null`, which admits every model. That is the managing workspace's
   current list; the editor shows the organization's list, and saving it would
   widen a list the workspace narrowed.
2. Run the check again. The second query lists workspace-managed accounts the
   organization switched on after their workspace switched them off (for a
   shared account, do this after narrowing: before it, the managing workspace
   can be served through the organization's copy, and then its page reads the
   organization's "on"): an older image's workspace route reads only the
   connection's switch, so its "on" there answers "unchanged" and the
   workspace stays off. For each such row, either that workspace switches the
   account on on its page, or the organization's administrator switches it off
   on the organization route; either way the older image can switch it again
   once that workspace's page lists it. A workspace whose page doesn't list the
   account after narrowing (one set to use only the organization's accounts,
   or with Codex switched off) answers `not_found`: use the organization's
   "off" for it.
3. Run the check again until both queries return no rows; otherwise fix
   forward instead of rolling back.
4. Run it once more when every pod runs the older image: an account shared
   while pods were still being replaced can't be narrowed then, so any row of
   the first query means rolling forward again; for a row of the second, the
   workspace's administrator sends "off" and then "on" through the API. If
   that workspace's page doesn't list the account (it uses only the
   organization's accounts, or Codex is off there), both routes answer
   `not_found` on the older image, and the account is served nowhere until
   that workspace uses its own accounts again; its administrator then sends
   "off" and then "on" (or roll forward and use the organization's "off").

Before rolling back, shared accounts limited to people (`ownership = 'shared'
AND scope_kind = 'people'`) are read as "no workspaces" by an older image, and
a save there replaces the people: move them back to workspaces first, or accept
that. Run right after the rollout, the first query also shows whether anything
was shared while older pods still served; for each such row, confirm with that
organization's administrator that the account's workspaces and rotation switch
are what they meant, since an "off" sent from another workspace's page on an
older pod switched only the connection, which the managing workspace's next
"on" undid.

**Validation.** Once every API pod runs this release, use an operator-owned
test organization (never a customer account: the `PUT` below widens a real
account). As its administrator, call
`GET /v1/organizations/<organization id>/model-connections/codex/<connection id>/access`
for a workspace-managed account: it returns its workspace's own copy in
`localWorkspaceIds`, its manager in `managedByWorkspaceId`,
`allowedWorkspaces: []` and `peopleSupported: false`. Before this release the
same call is refused. A `PUT` to the same path with the returned `version`
and `allowedWorkspaces` naming another shared workspace makes the account
available there; it changes only scope, assignments, organization-pool rows
and the reach row (and copies the account's model list onto its workspace's
own row). Credentials, refresh generations, quota, bindings, leases
and waiters are untouched, and the account-wide wake follows every save. A
`PUT` with `allowedPeople` for that account returns 422. Until the owner
approves the Accounts page change, the page still lists these accounts under
their workspace.

In the same test organization, switch the account's rotation off on the
organization route and on again on its workspace's route: the workspace's
own copy serves again (under the workspace's own source) and other workspaces
and a workspace created afterwards stay off until the organization turns it on
on its route. Then the other order:
switch it off on the workspace's route, off on the organization route (it
answers `changed: true`), and on again on the workspace's route: other
workspaces and a workspace created afterwards stay off.
Switching it on another workspace's route returns 404: a workspace-managed
account switches only on the organization route and its managing workspace's.
Narrowing it back to its workspace alone (`allowedWorkspaces: []`) removes the
organization's copies, so an organization "off" is not kept: the account page
then shows the connection's switch, which a later share copies.

**Accounts page change (separate release, after owner approval).** The
organization Accounts page then lists a workspace-connected account once, as
an organization account whose access the editor changes. Validate:
`GET /v1/organizations/<organization id>/codex/accounts` returns each such
account with `ownInWorkspaceIds` naming its workspace, and that workspace's
`GET /v1/workspaces/<workspace id>/codex/accounts` returns
`source.workspaceSetAside` and `source.organizationCount` (how many
organization accounts other than its own reach it; after sharing only its own
account it is 0, while `organizationAvailable` reads true). A browser tab
still running the previous page lists the account twice (once as "<workspace>
only") and offers "Make primary" for it, which the server refuses as not
found, until it reloads. API
and SDK callers of the organization account list now also receive
workspace-connected accounts, each with `ownInWorkspaceIds`, and the
workspace account list's `source` gains the two optional fields above; nothing
else changes.

**Fix forward.** The previous setter definitions are in 0713. If they
misbehave, ship a forward migration restoring those definitions and keeping
`set_subscription_core_reach_allocator` (this release's API calls it on every
organization rotation switch and access save; dropping it makes those fail).
Organization access saves on managed accounts then fail (the setter's "not
found" surfaces as a server error while this release's API is deployed) and
write nothing; rotation switches keep working on both routes; nothing else
changes. That includes narrowing: an account already given to more
workspaces stays that way. Narrow such accounts back to their workspace
as in Rollback (the check there lists them, with the model list to keep)
before restoring the setters, or restore only if a defect requires it.

### Accepted authority compatibility (0716)

Migration `0716_subscription_authority_compat.sql` is **rolling** and inert on
deploy. Design record:
[subscription core, PR 0b](design/subscription-core-2026-10-07.md#pr-0b-authority-compatibility-and-fences).
It requires 0712 and, like 0712, grants to the configured application roles
(`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`).

- It adds the server-owned `authority_inserted_at` column (constant default,
  no table rewrite) and two triggers to `sessions`, `session_turns`,
  `scheduled_tasks`, `scheduled_task_revision_authorities`,
  `session_system_updates` and `session_system_update_outbox`, plus a
  deferred check trigger on each.
- Locks: it first takes ACCESS EXCLUSIVE on those six tables together, in
  the order above starting with `sessions` and `session_turns`, waiting at
  most 100 ms per lock and releasing everything and retrying after a short
  pause when it cannot take them all. It never holds a carrier lock for more
  than about 600 ms while it waits, so no cycle between it and one live
  transaction can form as long as `deadlock_timeout` keeps its default of
  one second or more. A cycle through a third transaction can still abort a
  live one with a deadlock error (one that had already waited about a second
  behind other live work); this is rare and reported as retryable, and the
  migration is never the victim. While it retries, session and scheduled
  reads and writes stall up to 100 ms at a time. Once it holds the set the
  migration runs in well under a second; session and scheduled work waits
  for it meanwhile. If it cannot take the whole set within 30 seconds the Job
  fails with `55P03`, the migration rolls back entirely, and it is safe to
  retry. Before retrying, look for what held a carrier table: a running
  vacuum (`pg_stat_progress_vacuum`; the short waits never cancel
  autovacuum) or a long-open transaction (`pg_stat_activity`).
- The compatibility relation stays empty, and the copy routine, the
  deferred check and the personal helpers' record branch do nothing, until
  SuperGrok's or Claude's own drained cutover records its receipt. Codex and
  every other provider behave as before.
- The scheduled-task execution digest ignores the new column, so existing run
  receipts stay valid.

### Subscription authority fences (0717)

Migration `0717_subscription_authority_fences.sql` is **rolling**, requires
0716 and grants nothing. Design record:
[subscription core, PR 0b](design/subscription-core-2026-10-07.md#pr-0b-authority-compatibility-and-fences).
Unlike 0716, part of it acts on deploy:

- Codex (already cut over): an internal turn delivered into a receiving
  context must carry the v2 accepted authority it copies (the context's, or
  for a pure goal continuation the goal's causal turn's), a delivered causal
  update frozen with another value is refused, and a scheduled occurrence
  must carry its firing's value. Writers already copy these values, so only
  drifted rows are refused; nothing else changes for Codex.
- Claude: admission, occurrences, the generated session and the scheduled
  turn compare the accepted Claude snapshot and causal subject as they do
  for SuperGrok. A live run whose accepted `user` Claude authority was
  revoked fails with `scheduled_claude_authority_changed` at claim, and the
  host MCP, external link and MCP operation guards refuse it.
- Personal (`user`) SuperGrok and Claude accounts: under a migration owner
  without `BYPASSRLS` (the documented posture), disconnecting one deleted the
  credential but left its authority active, and connecting a personal Claude
  account failed with `42501`. 0717 adds the missing owner policies and
  revokes every active personal SuperGrok or Claude authority whose
  credential is gone: those earlier disconnects left active, and those whose
  credential went with a deleted workspace (the credential's workspace
  foreign key cascades, the authority's only loses its origin workspace). A
  live run accepted for such an account then fails with
  `scheduled_xai_authority_changed` or `scheduled_claude_authority_changed`;
  connected accounts are unaffected. 0717 fixes the disconnect path only, so
  after it an authority whose credential went with a deleted workspace stays
  active (and without a credential grants nothing) until a later fix; the
  inventory below lists both kinds.
- The receipt switch and the effective-authority comparisons stay inert
  until SuperGrok's or Claude's own cutover records its receipt.
- It recreates the `scheduled_turn_execution_immutable` trigger on
  `session_turns`, adds policies on `organization_memberships` and
  `organization_user_resource_authorities`, and briefly relaxes FORCE row
  security for the owner on that table and both personal credential tables
  for the repair.
- Locks: it first takes ACCESS EXCLUSIVE on `organization_memberships`, both
  personal credential tables, `organization_user_resource_authorities` and
  `session_turns` together, waiting at most 100 ms per lock and releasing
  everything and retrying after a short pause when it cannot take them all,
  so no cycle between it and one live transaction can form (with
  `deadlock_timeout` at its default of one second or more). A cycle through
  a third transaction can still abort a live one with a deadlock error (one
  that had already waited about a second behind other live work); this is
  rare and reported as retryable, and the migration is never the victim.
  While it retries, reads of these tables stall up to 100 ms at a time.
  While it holds them, for well under a second, private-session reads, turn
  writes and personal connects and disconnects wait for it. If it cannot
  take the whole set within 30 seconds the Job fails with `55P03`, the
  migration rolls back entirely, and it is safe to retry. Before retrying,
  look for what held one of these tables: a running vacuum
  (`pg_stat_progress_vacuum`; the short waits never cancel autovacuum) or a
  long-open transaction (`pg_stat_activity`).

**Before deploying**, run this read-only inventory as a role that bypasses
row security. Each row is one finding. Resolve the scheduled findings first
(pause or edit the task, or let the run finish): after 0717, their tasks
cannot be admitted, their occurrences or reusable sessions are refused, or
the run fails at claim. Record the counts of the two `inbox_` findings
(history the fences never check again) and of
`disconnected_personal_authority` (the authorities 0717 revokes: credentials
removed by a disconnect or with a deleted workspace).

```sql
WITH live_run AS (
  SELECT run.id, run.account_id, run.workspace_id, run.task_id, run.session_id,
    run.task_authority_revision, run.accepted_execution_snapshot AS accepted,
    coalesce(run.accepted_execution_snapshot -> 'claudeProviderAccountAuthoritySnapshot',
      '{"version":1,"scope":"workspace"}'::jsonb) AS accepted_claude,
    task.owner_subject_id AS task_owner, task.deleted_at AS task_deleted_at,
    task.authority_revision AS task_revision,
    task.claude_provider_account_authority_snapshot AS task_claude,
    task.reusable_session_id
  FROM scheduled_task_runs run
  JOIN scheduled_tasks task ON task.id = run.task_id
    AND task.account_id = run.account_id AND task.workspace_id = run.workspace_id
  WHERE run.action_kind = 'agent_turn' AND run.status IN ('queued', 'dispatched')
    AND run.accepted_execution_snapshot IS NOT NULL
), occurrence AS (
  SELECT update_row.id, update_row.account_id, update_row.workspace_id,
    update_row.lineage, update_row.subscription_authority,
    update_row.claude_provider_account_authority_snapshot AS claude,
    run.accepted, run.accepted_claude, run.task_owner, run.task_deleted_at,
    run.task_id, run.task_authority_revision
  FROM session_system_updates update_row
  JOIN live_run run ON run.id = update_row.scheduled_task_run_id
    AND run.account_id = update_row.account_id AND run.workspace_id = update_row.workspace_id
)
SELECT 'scheduled_task_claude_subject' AS finding, task.account_id, task.workspace_id,
  task.id AS row_id
FROM scheduled_tasks task
WHERE task.status = 'active' AND task.deleted_at IS NULL
  AND task.action ->> 'kind' = 'agent_turn'
  AND task.claude_provider_account_authority_snapshot ->> 'scope' = 'user'
  AND (task.owner_subject_id IS NULL
    OR (task.xai_provider_account_authority_snapshot ->> 'scope' = 'user'
      AND task.created_by_subject_id IS DISTINCT FROM task.owner_subject_id))
UNION ALL
SELECT 'scheduled_run_claude_accepted', run.account_id, run.workspace_id, run.id
FROM live_run run
WHERE (run.task_revision = run.task_authority_revision
    AND run.accepted_claude IS DISTINCT FROM run.task_claude)
  OR CASE WHEN run.accepted_claude ->> 'scope' = 'user'
    THEN run.task_owner IS NULL
      OR run.accepted ->> 'claudeAuthoritySubjectId' IS DISTINCT FROM run.task_owner
      OR (run.accepted -> 'xaiProviderAccountAuthoritySnapshot' ->> 'scope' = 'user'
        AND run.accepted ->> 'xaiAuthoritySubjectId' IS DISTINCT FROM run.task_owner)
    ELSE run.accepted ->> 'claudeAuthoritySubjectId' IS NOT NULL END
UNION ALL
SELECT 'scheduled_occurrence_claude', occurrence.account_id, occurrence.workspace_id,
  occurrence.id
FROM occurrence
WHERE occurrence.claude IS DISTINCT FROM occurrence.accepted_claude
  OR occurrence.lineage ->> 'claudeAuthoritySubjectId'
    IS DISTINCT FROM occurrence.accepted ->> 'claudeAuthoritySubjectId'
UNION ALL
SELECT 'scheduled_occurrence_v2', occurrence.account_id, occurrence.workspace_id,
  occurrence.id
FROM occurrence
WHERE NOT EXISTS (
  SELECT 1
  FROM (VALUES ((occurrence.accepted -> 'task' ->> 'authorityRevision')::bigint),
    (occurrence.task_authority_revision)) candidate(revision_number)
  LEFT JOIN LATERAL (
    SELECT CASE
      WHEN revision.subscription_authority IS NULL THEN NULL
      WHEN jsonb_typeof(revision.subscription_authority -> 'personal') = 'array'
        AND jsonb_array_length(revision.subscription_authority -> 'personal') > 0
        AND revision.subject_id IS DISTINCT FROM occurrence.task_owner
      THEN '{"version":2,"personal":[]}'::jsonb
      ELSE revision.subscription_authority END AS v2
    FROM scheduled_task_revision_authorities revision
    WHERE revision.account_id = occurrence.account_id
      AND revision.workspace_id = occurrence.workspace_id
      AND revision.task_id = occurrence.task_id
      AND revision.task_authority_revision = candidate.revision_number
      AND occurrence.task_deleted_at IS NULL
  ) firing ON true
  WHERE CASE WHEN firing.v2 IS NULL
    THEN occurrence.subscription_authority IS NULL
      OR occurrence.subscription_authority = '{"version":2,"personal":[]}'::jsonb
    ELSE occurrence.subscription_authority = firing.v2 END)
UNION ALL
SELECT 'scheduled_session_claude', run.account_id, run.workspace_id, run.id
FROM live_run run
JOIN sessions session_row ON session_row.account_id = run.account_id
  AND session_row.workspace_id = run.workspace_id
  AND session_row.id = coalesce(run.session_id, CASE
    WHEN run.accepted -> 'task' ->> 'runMode' = 'reusable_session'
    THEN run.reusable_session_id END)
WHERE coalesce(run.accepted -> 'targetSessionExecution', 'null'::jsonb) = 'null'::jsonb
  AND session_row.initial_claude_provider_account_authority_snapshot
    IS DISTINCT FROM run.accepted_claude
UNION ALL
SELECT 'scheduled_run_claude_authority', run.account_id, run.workspace_id, run.id
FROM live_run run
WHERE run.accepted_claude ->> 'scope' = 'user'
  AND NOT EXISTS (
    SELECT 1 FROM organization_user_resource_authorities authority
    WHERE authority.account_id = run.account_id
      AND authority.organization_membership_id::text
        = run.accepted -> 'causalHumanAuthority' ->> 'organizationMembershipId'
      AND authority.resource_kind = 'claude_subscription'
      AND authority.generation::text = run.accepted_claude ->> 'authorityGeneration'
      AND authority.status = 'active' AND authority.revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM claude_subscription_credentials credential
        WHERE credential.id = authority.resource_id))
UNION ALL
SELECT 'scheduled_run_xai_authority', run.account_id, run.workspace_id, run.id
FROM live_run run
WHERE run.accepted -> 'xaiProviderAccountAuthoritySnapshot' ->> 'scope' = 'user'
  AND NOT EXISTS (
    SELECT 1 FROM organization_user_resource_authorities authority
    WHERE authority.account_id = run.account_id
      AND authority.organization_membership_id::text
        = run.accepted -> 'causalHumanAuthority' ->> 'organizationMembershipId'
      AND authority.resource_kind = 'xai_subscription'
      AND authority.generation::text
        = run.accepted -> 'xaiProviderAccountAuthoritySnapshot' ->> 'authorityGeneration'
      AND authority.status = 'active' AND authority.revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM xai_subscription_credentials credential
        WHERE credential.id = authority.resource_id))
UNION ALL
SELECT 'disconnected_personal_authority', authority.account_id,
  authority.origin_workspace_id, authority.id
FROM organization_user_resource_authorities authority
WHERE authority.status = 'active'
  AND ((authority.resource_kind = 'xai_subscription' AND NOT EXISTS (
      SELECT 1 FROM xai_subscription_credentials credential
      WHERE credential.id = authority.resource_id))
    OR (authority.resource_kind = 'claude_subscription' AND NOT EXISTS (
      SELECT 1 FROM claude_subscription_credentials credential
      WHERE credential.id = authority.resource_id)))
UNION ALL
SELECT 'inbox_turn_v2', turn.account_id, turn.workspace_id, turn.id
FROM session_turns turn
JOIN session_turns context ON context.account_id = turn.account_id
  AND context.workspace_id = turn.workspace_id AND context.session_id = turn.session_id
  AND context.id = turn.execution_context_turn_id
CROSS JOIN LATERAL (
  SELECT count(*) > 0 AND bool_and(delivered.kind = 'goal_continuation') AS pure_goal,
    (array_agg(lower(delivered.lineage ->> 'causalTurnId')
      ORDER BY delivered.created_at, delivered.id))[1] AS goal_turn_id
  FROM session_system_updates delivered
  WHERE delivered.account_id = turn.account_id AND delivered.workspace_id = turn.workspace_id
    AND delivered.session_id = turn.session_id AND delivered.delivered_turn_id = turn.id
    AND delivered.state = 'delivered'
) delivery
LEFT JOIN session_turns goal ON delivery.pure_goal
  AND goal.workspace_id = turn.workspace_id AND goal.session_id = turn.session_id
  AND goal.id::text = delivery.goal_turn_id
  AND goal.initiating_human_subject_id = turn.initiating_human_subject_id
CROSS JOIN LATERAL (SELECT CASE WHEN delivery.pure_goal THEN goal.subscription_authority
  ELSE context.subscription_authority END AS v2) expected
WHERE turn.execution_context_turn_id IS NOT NULL
  AND NOT CASE WHEN expected.v2 IS NULL
    THEN turn.subscription_authority IS NULL
      OR turn.subscription_authority = '{"version":2,"personal":[]}'::jsonb
    ELSE turn.subscription_authority = expected.v2 END
UNION ALL
SELECT 'inbox_update_v2', update_row.account_id, update_row.workspace_id, update_row.id
FROM session_turns turn
JOIN session_system_updates update_row ON update_row.account_id = turn.account_id
  AND update_row.workspace_id = turn.workspace_id AND update_row.session_id = turn.session_id
  AND update_row.delivered_turn_id = turn.id AND update_row.state = 'delivered'
WHERE turn.execution_context_turn_id IS NOT NULL
  AND update_row.kind <> 'agent_message' AND update_row.kind NOT LIKE 'child\_%'
  AND update_row.subscription_authority IS NOT NULL
  AND update_row.subscription_authority IS DISTINCT FROM turn.subscription_authority
  AND EXISTS (
    SELECT 1 FROM session_system_updates other
    WHERE other.account_id = turn.account_id AND other.workspace_id = turn.workspace_id
      AND other.session_id = turn.session_id AND other.delivered_turn_id = turn.id
      AND other.state = 'delivered' AND other.kind <> 'goal_continuation')
ORDER BY 1, 2, 3, 4;
```

| Finding | After 0717 |
| --- | --- |
| `scheduled_task_claude_subject` | Every firing is refused (the dispatcher already refuses it). |
| `scheduled_run_claude_accepted` | Admission would not accept this run's Claude values. |
| `scheduled_occurrence_claude`, `scheduled_occurrence_v2` | The occurrence would be refused at insert. |
| `scheduled_session_claude` | Binding the run to its session is refused. |
| `scheduled_run_claude_authority` | The run fails with `scheduled_claude_authority_changed`. |
| `scheduled_run_xai_authority` | The run fails with `scheduled_xai_authority_changed`. |
| `disconnected_personal_authority` | Revoked: its credential was disconnected. |
| `inbox_turn_v2`, `inbox_update_v2` | Such a delivery is refused; existing rows are not checked again. |

Staging and production were not queried when 0717 was written; run the
inventory there before deploying it.

### Organization settings locks (0724)

Migration `0724_subscription_settings_locks.sql` is **rolling**. It changes no
column, no existing routine and no stored value, so every workspace's
effective model-account settings are the same before and after it. It adds:

- two CHECKs on `subscription_settings` (`locked_settings` names only the six
  setting keys; `fallback_order` maps each model to an array of model ids),
  added `NOT VALID` and validated in place without a rewrite;
- a `BEFORE INSERT OR UPDATE` guard on workspace rows that refuses (SQLSTATE
  42501, detail `subscription_setting_locked:<key>`) a write setting or
  changing a setting the organization locked, from every writer;
- an `AFTER INSERT OR UPDATE OF locked_settings` trigger on the organization
  row that clears newly locked settings from the organization's workspace
  rows in the same transaction;
- a `BEFORE UPDATE OF account_id, workspace_id` trigger that keeps every
  settings row in its organization and workspace (42501, detail
  `subscription_settings_identity_immutable`);
- an owner-only `SELECT` policy through which the guard reads the
  organization row, and `EXECUTE` on the four new `opengeni_private`
  routines for the configured application roles (so an older binary's
  posture check stays clean before roles are provisioned again).

A workspace-row write that sets or changes any setting, and a lock change,
run only at READ COMMITTED (SQLSTATE 0A000, detail
`subscription_settings_requires_read_committed`, otherwise); writes that only
clear or keep values are unaffected. Application writers pin READ COMMITTED on
their own transactions. A database whose `default_transaction_isolation` is
stricter must run any later migration that writes workspace overrides (for
example a provider cutover) at READ COMMITTED.

A lock change never waits for a workspace row: the trigger locks the rows it
clears with `NOWAIT` and raises 55P03 (detail
`subscription_settings_lock_busy`) when one is held. The API queues for the
organization's settings lock first, retries, and answers 503 `settings_busy`
(nothing written) if it stays busy for about 5 to 8 seconds. Writers outside
this release's repository can cause that: the previous release's workspace
writers during the rolling upgrade, and raw or migration writers. Migrations
that write workspace overrides should take
`pg_advisory_xact_lock_shared(hashtextextended('subscription-settings-locks:'
|| account_id::text, 0))` for each organization before locking its rows.

No release before this one writes `locked_settings` (a workspace row cannot
hold locks, and no API wrote the organization's), so the guard refuses
nothing an older binary does. It needs no drain or window. Apply it before
rolling out this release's API, whose organization and workspace
model-account settings routes rely on it.

**Pre-check.** Validation fails (and the migration rolls back, changing
nothing) if a stored row already breaks either CHECK. Run this read-only
query as a superuser or another `BYPASSRLS` role; it must return no rows:

```sql
SELECT id, account_id, workspace_id, locked_settings, fallback_order
FROM subscription_settings
WHERE NOT (locked_settings <@ ARRAY['rotation', 'providers', 'crossProviderFailover',
    'fallbackOrder', 'personalConnectionsAllowed', 'personalFallbackAllowed']::text[])
  OR (fallback_order IS NOT NULL AND (
    jsonb_path_exists(fallback_order, 'strict $.* ? (@.type() != "array")', '{}', true)
    OR jsonb_path_exists(fallback_order, 'strict $.*[*] ? (@.type() != "string")', '{}', true)));
```

**Rollback.** Older binaries never write locks and run unchanged on 0724, so
rolling the application back needs nothing. Locks set after the rollout stay
enforced. To remove enforcement, ship a forward migration dropping the three
triggers, the policy `subscription_settings_lock_guard_read`, the four
routines and the two CHECKs; the stored locks stay and the resolver keeps
ignoring locked workspace overrides.

### Shared-chat explicit personal choice (0749)

This is a **maintenance**, one-way runtime protocol upgrade. Stop all API,
control-worker and turn-worker processes using this database, including old
and candidate versions; supply their exact login names through
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` (or `applicationDatabaseRoles`).
The migration checks the inventory and refuses live sessions before and after
locking the accepted-work tables. It installs strict readers before enabling
the acceptance writer. Start only the matching runtime after commit; its
transaction-local protocol receipt prevents an incompatible writer from
emitting restricted authority and incompatible readers from spending it.
This receipt is not a feature flag or delegated permission.

New explicit shared-chat consent is restricted to the exact session and
connection owned by the accepting human, who need not be the chat creator.
Existing v2 entries, compatibility records, waiting turns, background launch
receipts and replay histories are not rewritten or reauthorized. Live owner,
membership, resource-generation and effective-policy checks still apply.
Other senders and automatic placement do not inherit the choice.

After any restricted entry exists, do not restart a pre-upgrade image: its
strict readers cannot parse that entry. Recovery is forward-only with readers
that preserve the exact restriction; removing the field or regenerating old
pools is not rollback. No provider cutover, data move or deployment is performed
by this source change. The provisional ordinal must be reconciled against the
published ledger during batch integration without renaming published SQL.

### Personal Codex acceptance under row security (0726)

Migration `0726_subscription_personal_acceptance_reads.sql` is **rolling**
and grants nothing. Design record:
[subscription core, PR 0b](design/subscription-core-2026-10-07.md#pr-0b-authority-compatibility-and-fences).
It acts on deploy for Codex, on databases whose migration owner is neither a
superuser nor `BYPASSRLS` (the documented posture):

- Before it, the routines that freeze a turn's or scheduled task's v2
  accepted authority could not see the owner's personal connections, so they
  froze the empty value: an owner's personal Codex account was never used,
  even in their private session or Personal workspace (the work used shared
  capacity or waited for it).
- After it, a new acceptance by an owner whose personal Codex connections
  carry exactly one current generation freezes the owner's personal entry,
  as it already did where the owner bypasses row security. The rules are
  unchanged; only the read is fixed.
- Values frozen earlier are not rewritten: the next turn accepted in a
  private session uses the personal account, but a scheduled task keeps the
  value frozen when it was created, so tasks created before 0726 keep using
  shared capacity until they are recreated.
- Health recovery had the same blind spot: a personal Codex account
  quarantined after a refused request (a time-bound `error` status with a
  retry time) was never returned to service. After 0726 the owner's own turn
  whose frozen entry names the account recovers it once the retry time
  passes, as shared accounts already were. Sign-in failures still need a new
  sign-in.

To see whether a database is affected, and which owners' new acceptances
0726 will freeze the personal entry for, run as a role that bypasses row
security. Placement still applies the effective `personalConnectionsAllowed`
of the session's workspace (the workspace's own value unless the organization
has locked the setting, otherwise the organization's), so where it is off
these owners' work keeps using shared capacity:

```sql
SELECT rolname, rolsuper, rolbypassrls
FROM pg_roles
WHERE oid = (SELECT proowner FROM pg_proc
  WHERE oid = 'opengeni_private.subscription_core_acceptance_authority_v2(text,uuid,uuid,uuid,text)'::regprocedure);
-- Nothing changes when rolsuper or rolbypassrls is true.

SELECT connection.account_id, connection.owner_organization_membership_id
FROM subscription_connections connection
JOIN organization_memberships membership
  ON membership.id = connection.owner_organization_membership_id
  AND membership.account_id = connection.account_id
  AND membership.subject_id = connection.owner_subject_id
  AND membership.status = 'active' AND membership.revoked_at IS NULL
JOIN organization_user_resource_authorities authority
  ON authority.id = connection.authority_id AND authority.account_id = connection.account_id
  AND authority.resource_kind = 'subscription_connection' AND authority.resource_id = connection.id
  AND authority.organization_membership_id = connection.owner_organization_membership_id
  AND authority.generation = connection.authority_generation
  AND authority.status = 'active' AND authority.revoked_at IS NULL
WHERE connection.provider = 'codex' AND connection.kind = 'subscription'
  AND connection.ownership = 'personal' AND connection.status IN ('active', 'error')
GROUP BY 1, 2
HAVING count(DISTINCT authority.generation) = 1;
```

### Personal connect writer with a credential format (0728)

Migration `0728_subscription_core_personal_connect_format.sql` is
**rolling**: deploy it like any release, without draining. Design record:
[subscription core, SuperGrok track](design/subscription-core-2026-10-07.md#x2b-routes-and-writers).
It adds one overload of the neutral personal connect writer,
`opengeni_private.connect_subscription_core_personal`, whose last argument
is the stored credential format (SuperGrok stores `xai_oauth_v1`), built
from the live 0707 definition with every check, lock and security setting
unchanged. The 0707 writer stays for older binaries; Codex keeps calling it
and still stores `v1`. It also adds
`opengeni_private.subscription_authority_carrier_inserted_now`, which tells
the compatibility copy (0716) whether this transaction inserted a scheduled
task revision, so a replayed materialization skips the copy instead of
failing. Like 0712 and 0713, it grants both routines to the
configured application roles: a deployment whose runtime role is not
`opengeni_app` must pass them through
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`. It locks no table and
changes no row. Nothing acts on deploy: only a provider whose own cutover
receipt exists reaches either routine, so both stay unused until the
SuperGrok cutover.

### A person's own subscription preferences (0729)

Migration `0729_subscription_person_preferences_owner.sql` is **rolling**.
Design record:
[subscription core, M5 explicit choice](design/subscription-core-2026-10-07.md#56-m5-explicit-account-choice-and-personal-preferences).
It changes no column, value or existing policy. It adds two
`SECURITY DEFINER` routines that answer only for the caller's own active
human membership in the caller's organization scope, and three owner
policies (read, insert, update; no delete) on
`subscription_person_preferences`, so a person can read and change their own
personal-fallback opt-in through
`/v1/organizations/{organizationId}/me/model-account-preferences`. Nobody
else gains access to the row; placement keeps reading it under the accepted
turn's capability as before.

Because `organization_memberships` is FORCE row security and the migration
owner has no `BYPASSRLS` in the documented posture, it also adds one
SELECT-only policy there, `subscription_own_person_membership_read`. It
applies only to the migration owner while the transaction-local marker
`opengeni.organization_tenancy_lifecycle = 'subscription_own_person_membership'`
is set, and only to the caller's own row (`opengeni.account_id` and
`opengeni.subject_id`). The membership routine sets the marker for its single
read and restores the caller's value right after; the runtime role still has
no privilege on the table.

**Rollback.** Older binaries never call the new routines or routes and run
unchanged on 0729. An opt-in a person turned on stays in effect after a
rollback (placement already read it); dropping the four policies and two
routines removes only the person's own access.

### SuperGrok on the shared subscription core (0747)

Migration `0747_subscription_core_xai_cutover.sql` is a one-way maintenance
cutover, the SuperGrok counterpart of 0689. It moves every organization's
SuperGrok (`xai`) subscription state onto the shared subscription core,
records the `xai` receipt and registry row, and enables the SuperGrok cutover
row for every organization, in one transaction. Design record:
[subscription core, X3](design/subscription-core-2026-10-07.md#x3-the-drained-supergrok-cutover).
It requires the generic precursor, core acceptance reads, SuperGrok runtime
and personal-status recovery, and per-provider session-binding migration.
The latter must supply the `(workspace_id, session_id, provider)` primary
key and enabled `subscription_session_bindings_provider_fixed` trigger;
the cutover refuses a missing or malformed prerequisite before writing state.
The release that carries it must also carry the dormant SuperGrok core
runtime (chat, refresh, media, routes and capacity waits); after the receipt
the runtime serves SuperGrok only through the core.

What it moves, per organization: credentials (shared workspace accounts
become organization-owned connections assigned to their workspace, as for
any account connected in a workspace; organization accounts keep their
allowlist and Personal-workspace reach; a Personal workspace's accounts and
every `user`-scoped account become their owner's personal connections), one
secret copy each with its health, quota and allocator counters, rotation and
primaries, the workspace inference source, session pins as bindings, live
leases with their exact fences, waiting capacity waiters with their ids,
generations, wake revisions and pending wakes, an accepted-authority
compatibility record for every live carrier, one fresh personal authority
generation per owner, and in-flight video operations (their token envelope
is replaced by a reference to the canonical connection). Legacy rows stay
for forensics. The five legacy SuperGrok tables become read-only: the
runtime role keeps only `SELECT`, and restrictive policies that apply once
the receipt exists refuse every insert or update of them, also by the legacy
connect and rotation routines that run as the schema owner; the legacy
disconnect refuses (accounts are disconnected on the core); and no role can
add a legacy SuperGrok personal authority.

Every pre-existing binding for another provider stays byte-identical.
Eligible automatic and explicit SuperGrok pins become a separate `xai`
binding regardless of the session's current model; Codex and Claude pins
coexist with it. After the drained preflight, before inserting new-provider
bindings or enabling SuperGrok, the first provider cutover drops
`subscription_session_bindings_rolling_session_idx`. A later provider
cutover tolerates its absence. The provider-identity trigger stays enabled
throughout the owner window. Shared settings rows gain
only their `xai` keys and the SuperGrok primary, and a Personal workspace
with moved accounts gets the provider-neutral `personal_fallback_allowed`
override. Existing per-person fallback preferences remain unchanged. D-28
already permits automatic use in the owner's Personal workspace; moving a
credential does not opt its owner into fallback in other workspaces.

**1. Inventory (before the window).** As a superuser or `BYPASSRLS` role,
record the source counts the migration compares. The schema owner is subject
to row security on these tables and would count zero rows, so the block
refuses any other role:

```sql
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles
      WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'run the SuperGrok inventory as a superuser or BYPASSRLS role';
  END IF;
END $$;
SELECT account_id, authority_scope, count(*) FROM xai_subscription_credentials GROUP BY 1, 2;
SELECT account_id, authority_scope, count(*) FROM xai_rotation_settings GROUP BY 1, 2;
SELECT account_id, count(*) FROM xai_credential_leases WHERE leased_until > now() GROUP BY 1;
SELECT account_id, count(*) FROM xai_capacity_waiters WHERE status = 'waiting' GROUP BY 1;
SELECT account_id, count(*) FROM xai_session_account_pins
  WHERE pinned_credential_id IS NOT NULL OR last_credential_id IS NOT NULL GROUP BY 1;
SELECT account_id, count(*) FROM session_turns
  WHERE status IN ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
  GROUP BY 1;
SELECT account_id, count(*) FROM video_generation_operations
  WHERE funding_source = 'supergrok_subscription' AND terminal_at IS NULL GROUP BY 1;
SELECT account_id, count(*) FROM image_generation_operations
  WHERE provider_id = 'supergrok-subscription' AND status IN ('prepared', 'provider_started')
  GROUP BY 1;
COMMIT;
```

With the same role, confirm the core holds no SuperGrok state yet. Each query
must return no rows; the migration aborts otherwise.
Rows left over from before 0712 are removed as described in
[Shared subscription core generic precursor (0712)](#shared-subscription-core-generic-precursor-0712).

```sql
SELECT account_id, id, ownership FROM subscription_connections WHERE provider = 'xai';
SELECT account_id, alias_connection_id FROM subscription_connection_aliases WHERE provider = 'xai';
SELECT account_id, session_id FROM subscription_session_bindings WHERE provider = 'xai';
SELECT account_id, turn_id FROM subscription_leases WHERE provider = 'xai';
SELECT account_id, session_id FROM subscription_capacity_waiters WHERE provider = 'xai';
SELECT account_id FROM subscription_operation_leases WHERE provider = 'xai';
SELECT account_id, enabled FROM subscription_provider_cutovers WHERE provider = 'xai';
SELECT account_id, carrier_kind FROM opengeni_private.subscription_authority_compat
  WHERE provider = 'xai';
SELECT account_id, workspace_id FROM subscription_settings
  WHERE xai_primary_connection_id IS NOT NULL;
```

Before the window, with the same role, list the workspaces whose SuperGrok
setting will follow a locked organization value instead of the workspace's
legacy one. A workspace with its own SuperGrok accounts is normally frozen on its own
accounts (`inferenceSource: workspace`) with its local rotation and primary;
where the organization locks `providers` or `rotation`, the cutover leaves
that key to the organization and records the workspace in the report. Decide
with the organization whether to unlock first; nothing aborts either way:

```sql
SELECT workspace.account_id, workspace.id AS workspace_id,
  'providers' = ANY(org.locked_settings) AS freeze_follows_organization,
  'rotation' = ANY(org.locked_settings) AS rotation_follows_organization
FROM workspaces workspace
JOIN subscription_settings org
  ON org.account_id = workspace.account_id AND org.workspace_id IS NULL
WHERE org.locked_settings && ARRAY['providers', 'rotation']
  AND EXISTS (SELECT 1 FROM xai_subscription_credentials credential
    WHERE credential.account_id = workspace.account_id
      AND credential.workspace_id = workspace.id
      AND credential.authority_scope = 'workspace')
;
```

**2. Stop and drain.** Stop every API, control worker and turn worker of the
old and the new release, including idle pooled connections. Drain processes,
not work: queued, waiting, checkpointed and scheduled work stays in the
database and is moved. Do not cancel turns or video operations.
Prevent old images from restarting (including autoscalers, rollback jobs and
restart policies) before releasing the drain. Dropping the rolling index
does not make old readers or Codex's old automatic-binding UPDATE fail
closed: an old process can read or mutate another provider's pin. Keep the
drain and startup refusal effective until an old image cannot run again.

**3. Back up.** Take a consistent backup (or snapshot) after the drain and
before migrating. It is the only recovery point before the one-way commit.

**4. Migrate.** Run the normal TypeScript migrator as the schema owner (plain
`psql` cannot run the codec stage and is refused) with:

- `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`: the complete list of old
  and new runtime logins (for example `["opengeni_app"]`). Any live session
  for a listed login, or for any other non-superuser login that can write a
  relation the cutover moves, aborts with SQLSTATE `55000` before anything
  changes;
- `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`: the existing key. Each credential
  is decrypted, canonicalized to the core format, re-encrypted and read back
  before the legacy copy is blanked; each in-flight video envelope is
  replaced by an encrypted connection reference and read back. An
  installation without legacy SuperGrok credentials or in-flight SuperGrok
  videos needs no key.

The migration aborts and rolls back everything (`55000`) on: a drain-check
failure; a transaction isolation other than READ COMMITTED (the runner's
default: do not set `default_transaction_isolation` for the migrating role or
database); an undecodable credential (fixed message, no material); identity or
ownership ambiguity, named by content-free classes such as
`provider_identity_mismatch` (the stored account id differs from the token's),
`personal_workspace_owner_ambiguous`, `personal_owner_missing`,
`unrepresentable_status`, `unrepresentable_scope`, `session_owner_ambiguous`,
`personal_generation_ambiguous` or `pin_pool_ambiguous`; a turn leased or a
session waiting on both runtimes (`lease_conflict`, `waiter_conflict`); a
waiter whose workflow is not its session's (`waiter_workflow_mismatch`);
pre-existing core SuperGrok state; or any parity mismatch (`0747 parity
mismatch (<metrics>)`). A database error while writing the core surfaces only
as `could not write the shared core (SQLSTATE <code>, <constraint>)`: no
statement parameter, token, label or email leaves the migration. Fix the named
legacy rows (for example disconnect a duplicate account) and run the migrator
again; nothing was committed.

**5. Provision roles and start.** Run `db:provision-roles`, which now grants
the runtime role only `SELECT` on the five legacy SuperGrok tables, then start
only binaries of this release. Runtime readiness refuses a database without
the `xai` receipt
(`opengeni_private.subscription_provider_cutover_committed('xai')`), so a new
binary cannot run before the migration, and an older binary must never be
restarted after it.

**6. Validate after start.**

- Runtime posture is ready on every API and worker.
- The parity report has no mismatch, as the migration owner:

  ```sql
  SELECT metric, account_id, legacy_count, core_count
  FROM opengeni_private.subscription_cutover_report
  WHERE provider = 'xai' AND legacy_count <> core_count
    AND metric NOT LIKE 'disposition:%' AND metric NOT LIKE 'readiness:%'
    AND metric <> 'compat:carriers_that_will_wait';
  ```

  returns no rows. `compat:dependent_sources_without_record` is zero.
  `disposition:*` rows record accepted non-parity outcomes: expired leases,
  dropped rotation rows with no local accounts, `user` rotation rows and fairness cursors, pins
  whose target has no connection the session may use, collapsed duplicate
  waiters, in-flight videos whose credential no longer existed (their
  reference names no connection, so they are never polled again and end at
  their recovery deadline), owners whose organization disallows personal
  connections, locked-off personal fallback, one
  `disposition:local_pool_freeze_locked:<workspace>` or
  `disposition:local_rotation_locked:<workspace>` row per workspace whose
  frozen source or local rotation and primary the organization's lock kept
  (the workspace follows the organization; `locked_workspace_keys_untouched`
  proves the workspace row kept those keys), logins of unknown or
  contradictory identity kept separate, merged duplicate pool policies and
  organization reach kept by auto-assignment.
  `compat:carriers_that_will_wait` counts accepted work whose recorded
  account cannot serve it now; it waits for capacity rather than failing.
  `readiness:owners_with_multiple_current_personal_generations` is zero for
  `xai`.
- Every organization has `subscription_provider_cutovers (provider = 'xai',
  enabled = true)`.
- Spot-check a workspace's SuperGrok accounts, source and rotation in the web
  UI; legacy account ids still resolve through aliases.
- Waiting SuperGrok turns keep their waiter (same id, generation and wake
  revisions; a wake they had not observed is in the core wake outbox) and
  resume through the core when capacity returns; no workflow reset is
  needed.

**Release notes (behaviour users can see).**

- Transcription and realtime voice use only organization and workspace
  SuperGrok accounts, never a personal one.
- An account a person connected for themselves (`user` scope) becomes their
  personal connection, usable in their own private sessions in any workspace
  that allows personal connections, not only the workspace it was connected
  in. Accounts connected in a Personal workspace become the owner's personal
  connection; personal fallback is switched on in that Personal workspace
  unless the organization locked it off, and the owner is opted in to
  personal fallback (a per-person preference that covers every provider).
- A workspace that had its own SuperGrok accounts keeps using only them: its
  inference source is frozen on `workspace` with organization accounts off,
  as before. An administrator can change that afterwards. Where the
  organization locks the provider settings or rotation, the workspace
  follows the organization's locked value instead (listed in the report).
- Work accepted before the cutover keeps exactly the accounts it was
  accepted with. Personal access is re-issued at one new generation per
  owner, so a later disconnect-all revokes it as for Codex.
- Personal-workspace rotation and primary selection move with the owner's
  accounts, unless an organization lock requires the organization value
  instead. The owner's rotation and activate routes remain available subject
  to those locks; the administrator settings API still refuses Personal
  overrides.
- Activating an account through a legacy alias returns its new canonical
  connection id in `accountId`.

**Containment.** An organization administrator (or an operator acting for one)
may set that organization's SuperGrok cutover row `enabled = false`. That is
fail-closed maintenance: SuperGrok turns fail with typed copy
(`subscription_core_cutover_disabled`) or stay parked, SuperGrok routes and
media refuse, and nothing reads a legacy SuperGrok table. The row cannot be deleted by the
application role nor moved to another provider or organization.

**Fix forward.** After commit there is no down migration. Restoring the
pre-migration backup discards every change made since; use it only if the
migration itself is wrong and no traffic has been served. Otherwise ship a
fix-forward binary and, if data needs repair, a narrowly scoped, idempotent,
alias-aware, parity-checked forward migration, keeping affected
organizations switched off meanwhile. Never copy rows back to the legacy
tables, drop aliases, reset refresh generations or clear waiters.

**With the Claude cutover.** The SuperGrok and Claude cutovers touch disjoint
legacy tables and only their own provider's keys in shared relations, and
each commits in its own transaction with its own parity. Either order of
releases works:

- Separately: deploy the release that carries 0747, run steps 1 to 6 in one
  window, and run the Claude cutover's window with its later release.
- In one window: deploy a release that carries both. Drain and back up once,
  take both inventories, and run the migrator once with the same roles and
  key; it applies 0747 and then the Claude cutover in ledger order. If the
  Claude cutover aborts, 0747 stays committed: fix the named Claude rows and
  run the migrator again (it resumes at the Claude cutover). Start binaries
  only after both receipts exist; readiness refuses a database missing
  either. Validate each provider's report rows separately. While only 0747
  is committed no binary can start: this release needs both receipts and
  the old release must not run after 0747. If the Claude rows cannot be
  fixed within the window, restore the step 3 backup and use the separate
  path, or deploy a release that carries 0747 but not the Claude cutover.
  The Claude steps are in
  [Claude on the shared subscription core (0748)](#claude-on-the-shared-subscription-core-0748).

### Claude on the shared subscription core (0748)

Migration `0748_subscription_core_claude_cutover.sql` is a one-way
maintenance cutover, the Claude counterpart of 0689 and 0747, and shares
0747's receipt, readiness, report, compatibility-record and stage machinery.
It moves every organization's Claude (`claude`) subscription state onto the
shared subscription core, records the `claude` receipt and registry row, and
enables the Claude cutover row for every organization, in one transaction.
Design record:
[subscription core, C3](design/subscription-core-2026-10-07.md#c3-the-drained-claude-cutover).
The release that carries it must also carry the dormant Claude core runtime
(chat placement, settlement, waits, usage, routes and writers); after the
receipt the runtime serves Claude only through the core.

What it moves, per organization: credentials (OAuth logins and setup tokens,
each copied unchanged as `claude_oauth_v1` or `claude_setup_token_v1`; shared
workspace accounts become organization-owned connections assigned to their
workspace; organization accounts keep their allowlist, workspace reach and
Personal-workspace reach; a Personal workspace's accounts and every
`user`-scoped account become their owner's personal connections), one
secret copy each with its health, allocator counters and legacy
`exhausted_until`, the current usage reading from
`claude_subscription_account_usage` with its per-model cooldowns and request
restrictions re-keyed from Anthropic's model ids to Opengeni's product model
ids, rotation and primaries, the workspace inference source, session pins as
bindings, live leases with their exact fences, waiting capacity waiters with
their ids, generations, wake revisions and pending wakes, each live turn's
`claudeAuthRecovery` value as a turn-failure receipt, an accepted-authority
compatibility record for every live carrier, and one fresh personal
authority generation per owner. Legacy rows stay for forensics. The six
legacy Claude tables (`claude_subscription_credentials`,
`claude_rotation_settings`, `claude_credential_leases`,
`claude_session_account_pins`, `claude_capacity_waiters`,
`claude_subscription_account_usage`) become read-only as 0747 does for
SuperGrok: the runtime role keeps only `SELECT`, restrictive policies refuse
every insert or update once the receipt exists, the legacy disconnect
refuses, and no role can add a legacy Claude personal authority.

Every eligible Claude pin in its effective pool becomes a Claude binding,
regardless of the session's current model. Codex and SuperGrok bindings stay
exactly unchanged, including choice, version and cache clock; the
`other_provider_session_bindings` parity metric checks every stored field.
There is no Claude `pin_other_provider_binding_kept` disposition. Shared
settings rows gain only their `claude` keys and the Claude primary, subject
to organization locks, plus the Personal-workspace fallback override.
Existing per-person fallback preferences remain unchanged; D-28 preserves
Personal-workspace use without inventing consent elsewhere. No SuperGrok
legacy data is moved.

**Provider-keyed binding prerequisite.** The release must include the
provider-keyed binding precursor before the first provider cutover (planned
SuperGrok), with primary key `(workspace_id, session_id, provider)` and
`subscription_session_bindings_provider_fixed` enabled. Claude preflight
refuses a missing key or disabled guard. After both runtime drain checks,
Claude drops `subscription_session_bindings_rolling_session_idx` with
`DROP INDEX IF EXISTS`, before any binding writes or activation. Normally
SuperGrok already removed it. Claude keeps the provider-fixed trigger
enabled even while other row triggers are disabled for the owner window.
Exclude every previous binary, including its ability to restart: losing
the old upsert conflict target does not fence its unscoped reads or UPDATEs.
Do not activate a stack whose ledger runs the binding precursor after X3;
renumber dependencies through their owners before shipping.

**1. Inventory (before the window).** Run every query in this step as a
superuser or another `BYPASSRLS` role: the schema owner is subject to row
security and sees no legacy Claude rows, so its counts all read 0. Start the
session with this guard, which stops otherwise:

```sql
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles
      WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'run the 0748 inventory as a superuser or BYPASSRLS role';
  END IF;
END $$;
```

```sql
SELECT account_id, authority_scope, count(*) FROM claude_subscription_credentials GROUP BY 1, 2;
SELECT account_id, authority_scope, count(*) FROM claude_rotation_settings GROUP BY 1, 2;
SELECT account_id, count(*) FROM claude_credential_leases WHERE leased_until > now() GROUP BY 1;
SELECT account_id, count(*) FROM claude_capacity_waiters WHERE status = 'waiting' GROUP BY 1;
SELECT account_id, count(*) FROM claude_session_account_pins
  WHERE pinned_credential_id IS NOT NULL OR last_credential_id IS NOT NULL GROUP BY 1;
SELECT account_id, count(*) FROM claude_subscription_account_usage GROUP BY 1;
SELECT account_id, count(*) FROM session_turns
  WHERE status IN ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
  GROUP BY 1;
SELECT account_id, count(*) FROM session_turns
  WHERE status IN ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
    AND metadata ? 'claudeAuthRecovery'
  GROUP BY 1;
```

0598 moved every legacy Claude model connection into the account pools and
revoked it. Confirm none is left; the migration aborts with
`legacy_connection_not_revoked` otherwise:

```sql
SELECT account_id, id FROM connections
  WHERE metadata->>'credentialRole' = 'claude_subscription'
    AND (status <> 'revoked' OR credential_encrypted <> '');
SELECT account_id, id FROM organization_model_provider_connections
  WHERE provider_kind = 'claude_subscription'
    AND (status <> 'revoked' OR credential_encrypted <> '');
```

Still as that role, confirm the core holds no Claude state
yet. Each query must return no rows:

```sql
SELECT account_id, id, ownership FROM subscription_connections WHERE provider = 'claude';
SELECT account_id, alias_connection_id FROM subscription_connection_aliases WHERE provider = 'claude';
SELECT account_id, session_id FROM subscription_session_bindings WHERE provider = 'claude';
SELECT account_id, turn_id FROM subscription_leases WHERE provider = 'claude';
SELECT account_id, session_id FROM subscription_capacity_waiters WHERE provider = 'claude';
SELECT account_id FROM subscription_operation_leases WHERE provider = 'claude';
SELECT account_id, turn_id FROM subscription_turn_failures WHERE provider = 'claude';
SELECT account_id, enabled FROM subscription_provider_cutovers WHERE provider = 'claude';
SELECT account_id, carrier_kind FROM opengeni_private.subscription_authority_compat
  WHERE provider = 'claude';
SELECT account_id, workspace_id FROM subscription_settings
  WHERE claude_primary_connection_id IS NOT NULL;
```

List the workspaces whose Claude setting will follow a locked organization
value; nothing aborts either way:

```sql
SELECT workspace.account_id, workspace.id AS workspace_id,
  'providers' = ANY(org.locked_settings) AS freeze_follows_organization,
  'rotation' = ANY(org.locked_settings) AS rotation_follows_organization
FROM workspaces workspace
JOIN subscription_settings org
  ON org.account_id = workspace.account_id AND org.workspace_id IS NULL
WHERE org.locked_settings && ARRAY['providers', 'rotation']
  AND EXISTS (SELECT 1 FROM claude_subscription_credentials credential
    WHERE credential.account_id = workspace.account_id
      AND credential.workspace_id = workspace.id
      AND credential.authority_scope = 'workspace')
  AND NOT EXISTS (SELECT 1 FROM organization_memberships owner
    WHERE owner.account_id = workspace.account_id
      AND owner.personal_workspace_id = workspace.id);
```

After the drained-role preflight, the migration holds `ACCESS EXCLUSIVE`
locks on `subscription_settings` and the other moved relations until commit.
These protect the organization-lock reads and workspace override writes;
the owner window disables and restores the fence-checking triggers while
keeping the provider-fixed trigger enabled. It takes no organization settings
advisory locks: waiting on one after a table lock would invert the runtime
writers' lock order. `READ COMMITTED` is still required, and locked keys,
Personal-workspace fallback handling and their parity assertions are unchanged.

**2. Stop and drain. 3. Back up.** As for 0747. Do not cancel turns.

**4. Migrate.** Run the TypeScript migrator as the schema owner with
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` and
`OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`, as for 0747. Plain `psql` is refused.
Each credential is decrypted, checked, re-encrypted and read back before the
legacy copy is blanked. An installation without legacy Claude credentials
needs no key.

The migration aborts and rolls back everything (`55000`) on: a drain-check
failure; an undecodable credential (fixed message, no material); a legacy
Claude model connection that is not revoked
(`legacy_connection_not_revoked`); identity or ownership ambiguity, named by
content-free classes such as `provider_identity_mismatch` (the stored
account id is neither the token's Claude account nor its `oauth:` or
`setup:` derived id), `personal_workspace_owner_ambiguous`,
`personal_owner_missing`, `unrepresentable_status`, `unrepresentable_scope`,
`session_owner_ambiguous`, `personal_generation_ambiguous` or
`pin_pool_ambiguous`; `lease_conflict`, `waiter_conflict` or
`waiter_workflow_mismatch`; pre-existing core Claude state; or a parity
mismatch (`0748 parity mismatch (<metrics>)`). Database errors surface only
as `could not write the shared core (SQLSTATE <code>, <constraint>)`. Fix the
named legacy rows and run the migrator again; nothing was committed.

**5. Provision roles and start.** Run `db:provision-roles` (the runtime role
keeps only `SELECT` on the six legacy Claude tables), then start only
binaries of this release. Readiness refuses a database without the `claude`
receipt (`opengeni_private.subscription_provider_cutover_committed('claude')`);
an older binary must never be restarted after it.

**6. Validate after start.**

- Runtime posture is ready on every API and worker.
- The 0747 report query with `provider = 'claude'` returns no rows, and
  `compat:dependent_sources_without_record` is zero. Claude adds these
  `disposition:*` rows to 0747's: `auth_recovery_unmapped` (a live
  `claudeAuthRecovery` value naming no moved credential; nothing to bound),
  `auth_recovery_not_current` (a live value naming a duplicate login, now an
  alias, or an older credential version; no receipt),
  `auth_recovery_malformed` (a value without a credential id and a positive
  version; ignored), `usage_rows_stale` (a usage row of an older credential
  version; only the legacy `exhausted_until` moved), `usage_snapshot_unreadable`
  (a current usage row that does not decode; the connection's usage is
  unknown until its first reading) and `usage_reconnect_pending` (the last
  usage refresh asked for a reconnect; it stays a quota fact and the
  connection status is unchanged). The `local_pool_freeze_locked:<workspace>`
  and `local_rotation_locked:<workspace>` rows list each workspace whose
  Claude source, rotation or primary the organization's lock kept.
  `readiness:owners_with_multiple_current_personal_generations` is zero for
  `claude`.
- Every organization has `subscription_provider_cutovers (provider = 'claude',
  enabled = true)`.
- Waiting Claude turns keep their waiter (same id, generation and wake
  revisions) and resume through the core; no workflow reset is needed. A
  live turn that had already spent its one forced token refresh of a
  connection's current credential has an `unauthorized` row in
  `subscription_turn_failures` for that connection with `refusals: 0` (it
  does not use the turn's failover bound); one that renewed a duplicate
  login or an older version is listed as `auth_recovery_not_current`.

**Release notes (behaviour users can see).**

- An OAuth login and a setup token of the same Claude account stay two
  accounts; neither is merged into the other.
- An account a person connected for themselves (`user` scope) becomes their
  personal connection, usable in their own private sessions in any
  workspace that allows personal connections. Accounts connected in a
  Personal workspace become the owner's personal connection, as for
  SuperGrok.
- A workspace that had its own Claude accounts keeps using only them, unless
  the organization locks the provider settings or rotation (listed in the
  report).
- Work accepted before the cutover keeps exactly the accounts it was
  accepted with; personal access is re-issued at one new generation per
  owner.
- Usage windows, per-model cooldowns and request restrictions of the current
  reading carry over; a stale or unreadable reading does not (only a running
  account exhaustion does), so such an account shows unknown usage until its
  next reading.
- An account whose last usage check asked for a reconnect was held out of
  selection; after the cutover it is selectable again (and chosen first when
  it is the primary or a session's explicit choice) until a request or the
  next refresh shows it still needs signing in, which then marks it.

**Containment and fix forward.** As for 0747, with the Claude cutover row.

**With the SuperGrok cutover.** 0747 and 0748 touch disjoint legacy tables
and only their own provider's keys, each with its own parity report and
readiness gate. Run them in separate windows (each release carries one) or
together as described in "With the Claude cutover" above. A release that
carries 0748 also carries 0747, so the SuperGrok window comes first or
shares the Claude window.

### Subscription legacy retirement (0751)

Migration `0751_subscription_core_legacy_retirement.sql` is a one-way
**maintenance** migration: drained, never rolling. It retires what the
SuperGrok (0747) and Claude (0748) cutovers left unused:

- the legacy SuperGrok and Claude pool routines: account writers, pool
  resolvers, revalidators, liveness and visibility predicates, and their
  trigger functions;
- the triggers and row policies that call them;
- the 19 Codex-named twins of the provider-neutral routines and their two
  owner-only internals;
- 0689's unused Codex auto-assignment routine.

It also gives the organization reach rows provider-free names. The table
`opengeni_private.subscription_codex_auto_assignments` becomes
`opengeni_private.subscription_core_auto_assignments`, replacing 0713's view
of that name. Each row must name a connection of its own provider, and the
`codex` column default goes.

Legacy tables and columns, every cutover receipt and the `*_closed`
restrictive policies stay. The legacy SuperGrok and Claude tables keep
FORCE RLS without a permissive policy, so the runtime role reads no row
from them. The migration changes no row and needs no encryption key.
Design record:
[subscription core, R](design/subscription-core-2026-10-07.md#r-retirement-of-the-legacy-pool-routines-and-the-codex-twins).

**When.** Run it after the `xai` and `claude` cutover receipts are
committed: in the Claude window right after 0748, or in a later window.
Only the release that carries it, or a later one, starts on a retired
database. Older releases refuse it because their runtime posture requires
the dropped routines. This release refuses a database without it
(`retired subscription <object> is present; apply the drained retirement
migration 0751_subscription_core_legacy_retirement.sql`). Stop everything
before migrating, and start only this release afterwards.

**1. Check (before the window).** Run these queries as a superuser or
another `BYPASSRLS` role, behind the guard from 0748 step 1. Every row of
the first query must read `committed = true`, and the second must return no
rows:

```sql
SELECT provider, opengeni_private.subscription_provider_cutover_committed(provider) AS committed
FROM unnest(ARRAY['codex', 'xai', 'claude']) AS provider;

SELECT auto.account_id, auto.connection_id, auto.provider, connection.provider
FROM opengeni_private.subscription_codex_auto_assignments auto
JOIN subscription_connections connection
  ON connection.account_id = auto.account_id AND connection.id = auto.connection_id
WHERE connection.provider <> auto.provider;
```

No supported path writes a reach row whose provider differs from its
connection's provider, so investigate any such row before the window.
Deleting it removes only that connection's reach to workspaces created
later; an administrator can set the reach again in the access editor.

**2. Stop and drain. 3. Back up.** As for 0747. Include idle pooled
connections: the migration refuses while any application login is
connected.

**4. Migrate.** Run the TypeScript migrator as the schema owner with
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`, the complete list of old
and new runtime logins (for example `["opengeni_app"]`). Plain `psql` is
refused, because it does not pass that list. The preflight changes nothing.
Every refusal rolls back the whole migration, and nothing is committed:

| SQLSTATE | Message | Meaning and fix |
|---|---|---|
| `55000` | `0751 requires explicit application database roles` or `received invalid application roles` | The role list is missing or malformed. Pass it and run again. |
| `55000` | `0751 requires drained application sessions` | A listed login, or another non-superuser login that could execute a retired routine or write an affected table, is connected. This includes transitive `SET ROLE` access by `NOINHERIT` logins, before or after switching roles. Stop it and run again. |
| `55000` | `0751 requires the provider cutover receipts (0712)` or `the committed cutover receipt of every provider; missing: <providers>` | A cutover has not committed. Complete 0747 or 0748 first. |
| `55000` | `0751 found a retired routine missing or changed`, `an unexpected overload of a retired routine`, `a retired policy missing`, `a retired trigger missing or changed`, `the reach table, its view, its default or the connection key changed`, or `a reach routine` (or `reach trigger`, `reach policy`) `missing, changed or already renamed` | The schema differs from what 0747 and 0748 leave. Something changed it out of band, so do not edit around it: restore the step 3 backup or escalate. |
| `2BP01` | `0751 found a kept object that depends on a retired routine`, `names a retired object` or `names a Codex-named reach object` | Something that stays still calls or names a retired object: a routine (SQL-standard bodies included), a policy, a trigger's `WHEN` clause or arguments, a view, a default or a `CHECK` constraint. Matching is case-insensitive and covers `format()` patterns and ordinary or dollar-quoted fragments concatenated around the provider. Escalate; never drop it by hand. |
| `55000` | `0751 received an invalid retired name` | A defect in the migration's own lists. Escalate. |
| `23503` | `0751 found a reach row whose provider is not its connection's` | Fix it as in step 1 and run again. |
| `55P03` | lock timeout | A session still holds a table. Drain it and run again. |

The FK validation temporarily removes FORCE RLS from
`subscription_connections` within the migration transaction so the restricted
schema owner can validate populated reach rows, then restores it. A refusal
rolls back that change together with the migration; runtime sessions remain
drained throughout.

**5. Provision roles and start.** Run `db:provision-roles`. Its inventory-derived
conditional revokes protect old owner-only helpers if provisioning runs before
retirement and become no-ops after those objects disappear. It also revokes the
renamed reach trigger functions by their new names. Then start only binaries
of this release.

**6. Validate after start.** Runtime posture is ready on every API and
worker; the posture checks that every retired object is absent.
`\d opengeni_private.subscription_core_auto_assignments` shows a table with
`subscription_core_auto_assignments_connection_provider_fkey` and no
`provider` default. Organization connections still reach workspaces created
later.

**Forward-only.** There is no down migration, and recovery is fix-forward.
Before the new release has written anything, restoring the step 3 backup
and starting the previous release is the only way back. After that,
restoring loses every write since.

### Slack API pilot activation (0597)

Stop every old/new API, control worker, and turn worker before applying
`0597_slack_api_rate_limits.sql`, supply the complete runtime login list via
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`, and provision the matching role
afterward. The content-free deployment-global quota table changes the exact
runtime-posture contract; a pre-0597 binary must not be restarted as rollback.
The default `OPENGENI_SLACK_ACCESS_MODE=limited` uses the reviewed Web API MCP
bridge with one shared history/replies slot per minute and no search. Apply the
generated Slack app scopes before rollout. See [Slack](slack-bot.md#unlisted-pilot-and-rollout)
for the feature limits and external-workspace release acceptance.
