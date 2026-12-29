# Site Data

Audience: engineers changing Sites, their storage, or the Site bridge.

Site Data gives every published Site persistent collections of JSON records
and files. Site HTML reads and writes them through `site.data` and
`site.files` on the existing `@opengeni/sdk/site` client; agents and scheduled
tasks use first-party tools; the Site page's Data tab shows them to the Site's
managers. There is no Site server and no live push. Sites that need tables
and SQL can turn on the optional per-Site database described in
[Site SQL](#site-sql-optional-cloudflare-storage).

## Ownership and lifecycle

- Data belongs to the published Site (the `workspace_artifacts` row), not a
  version, so it survives new versions and rollbacks.
- An archived Site keeps its data. Viewers and Site frames get `forbidden`
  (the same as tools: archived Sites receive no bridge); managers can still
  read, export and delete it through the API, tools and the Data tab.
- Sites are never hard-deleted. Every `site_data_*` row cascades from its
  workspace and Site, so data is removed when the workspace is deleted. File
  bytes live under `workspaces/<workspace>/site-data/<site>/files/<file>` in
  object storage; deleting the workspace removes them through the durable
  cleanup outbox (see "Workspace deletion" under Site SQL).

## Storage

Postgres implements the backend-neutral `SiteDataStore` interface
(`packages/db/src/site-data.ts`); another backend can implement the same
contract. Migration `0776_site_data.sql` adds a self-contained table set, all
workspace-owned with FORCE RLS through `opengeni_private.workspace_rls_visible`
and DML granted to the runtime role, so it could move to its own database:

| Table | Holds |
| --- | --- |
| `site_data_collections` | name, access mode, `private_records`, optional JSON Schema, indexed fields, unique field sets, and maintained `record_count`/`record_bytes` counters |
| `site_data_records` | uuid id, optional caller key (unique per collection and key scope), `jsonb` data, owner principal, created/updated by, version, size; its `(workspace_id, site_id, collection_id)` foreign key ties it to its collection's Site |
| `site_data_record_values` | hashes of declared unique field sets (partial unique index) and extracted numeric values of indexed fields |
| `site_data_files` | file metadata, scope (`shared` or `private`), owner, object key |
| `site_data_usage` | per-Site counters; its row is also the per-Site write lock |
| `site_data_rate_windows` | fixed one-minute windows: writes per principal and per Site, Site-frame reads per principal |
| `site_data_validation_windows` | fixed one-minute window of schema-validation time per Site |
| `site_data_workspace_validation_windows` | fixed one-minute window of schema-validation time per workspace, a ceiling across its Sites |
| `site_data_changes` | the change outbox (migration `1504`): one row per committed write transaction while someone listens (see "Change events") |
| `site_data_insert_keys` | idempotency keys of inserts, per collection and principal, pointing at the record they created |

Principals are abstract strings: `user:<subjectId>` for people and
`service:<subjectId>` for personless keys. Agents are recorded as
`agent:session:<sessionId>` (their own session) in `createdBy`/`updatedBy`;
records they write belong to the person they act for (a chat's person or a
schedule's owner). A connected agent (a coding agent signed in to the
organization MCP server) is recorded as `agent:connection:<connectionId>`, the
connection shown under Connected agents; its records belong to the person who
connected it. A person's principal is `user:` plus their subject id, which is
itself `user:<id>`, so `user:user:<id>` is the documented form; compare it
whole. An agent without a person owns its records as
`schedule:<taskId>` when a scheduled task's run created its session (found from
the server-written run row, so it is stable across runs and cannot be claimed
through session metadata), and as `agent:session:<sessionId>` otherwise, so
personless agents never share one key space. Workers a scheduled session spawns
keep their own session principal. `guest:`/`anon:` can be added later without
schema changes.

A write first counts its attempt against the caller's one-minute window in its
own short transaction (so refused and failed attempts count), refuses more
than 4 MB of record JSON in one request, compiles the touched collections' JSON
Schemas and validates every inserted or put record and every patch or
increment result (merged from the stored record) against them, and only then
takes the Site's usage row
`FOR UPDATE`. Inside that transaction it checks the Site is still active,
applies the operations, maintains unique and indexed values with set-based
statements, updates the collection counters, and checks quotas, so batches (up
to 100 operations) are atomic and unique constraints are race-free. Reads and
counts use the maintained counters; nothing counts a collection. Records carry a
`version`; `expectedVersion` turns a stale patch, put or delete into
`conflict` (`0` means "must not exist").

Inserts accept an optional `idempotencyKey` (1 to 256 characters). Inside the
write transaction, a key the same principal already used in the collection
returns the record it created (`replayed: true`) instead of inserting again;
a batch that only replays records no change. Keys are kept at least a day
(older ones are pruned as writes go by) and vanish with their record.

Filters on `$createdAt`, `$updatedAt` and data fields accept the server's
clock as a value: `$now`, optionally offset (`$now-5m`, `$now+1h`, units `ms`,
`s`, `m`, `h`, `d`). On data fields it compares as an ISO-8601 UTC string with
milliseconds (`2026-11-19T12:00:00.000Z`), so store lease times in that form.
That makes the expiry check use the server's clock; the `leaseUntil` a page
writes with `patch` still comes from its own clock, so keep leases well above
any likely clock skew. The record `version` (with `expectedVersion`) is the
fencing token for whoever holds a claim.

## Change events

Every committed write moves the Site's `site_data_usage.change_seq` up by one,
under the same row lock that already serializes the Site's writes, so the
numbers are gap-free and in commit order. When someone listens
(`site_data_usage.live_until` is in the future), the same transaction also
writes one `site_data_changes` row: kind (`write`, `import`, `reset`,
`collection`, `files`), the collections touched (`$files` for files), counts
per operation, up to 20 record ids, the writer's kind (`user`, `guest`,
`agent`, `schedule`, `service`, `other`) and the automation chain depth. Imports, resets
and collection deletes are one coarse row each. With nobody listening the cost
is the one column update; rows past the newest 200 per Site are pruned every
20 changes.

After commit the API sends a signed notice to the gateway's `SiteLive`
Durable Object for the Site (best effort, gathered per Site for 50 ms, at
most 3 seconds, never failing the write). Open pages hold a WebSocket to it (`/_og/live` on the Site host,
admitted by `POST /v1/site-runtime/live/admit` with the viewer's normal
access; the console uses a 60-second ticket from `POST
/v1/workspaces/:workspaceId/published-artifacts/:artifactId/live`). Each
connection hears only `{collections, seq}` for collections it may read, and
new versions; never record data, so `per_viewer` and guest rules hold: pages
read again through their ordinary authorized calls. Admission refreshes
`live_until` (15 minutes, extended at half-life), and a connection lasts no
longer than it, so connections reconnect before it lapses. A reconnect that
missed changes, or a connection admitted just before a change, hears
"anything may have changed". The published Site's page opens its connection
when its code first calls `onChange`, lets it go after 30 seconds hidden, and
stops after five refused connections. Hints still show when
others write (activity timing, never content); readable collections are fixed
per connection until it reconnects. Without `OPENGENI_SITES_LIVE_ENABLED` and the `SITE_LIVE` gateway binding the live routes answer 404
and pages keep their timed checks.

Live hints do not cover Site SQL writes (the Durable Object commit is not
atomic with Postgres, so no hint is published).

## Sidebar badges

A collection may carry a `badge` rule (`app_data_define_collection`, `PUT
/data/collections/:name`, or an app package's `collections`), and the app's
sidebar row then shows each person a count, a dot, or nothing, in the Inbox
count's style, on web, desktop and the phone app.

- `count: {where}` counts the records matching `where`, the query filter
  language minus `$now` and `$owner: "me"` (each person already counts only
  what they read), `$version` and `$updatedAt` (a write that leaves the data
  as it was moves them without re-evaluating the badge). It is for things
  that need the person, so it goes down as they act.
- `dot: true` shows a dot when another principal (an agent, including the
  person's own agents, a schedule, another viewer) changed records the
  person can read after they last opened the app (`site_opens`). Their own
  later write does not hide that change. Opening the app clears it; an app
  left open records the open again when it changes, at most every 10
  seconds.
- Omitting `badge` keeps the current rule; `null` removes it; an empty rule
  is refused. Giving the same rule again changes nothing; to recount a
  collection, remove the rule and give it again.

**Counts kept on write.** `site_data_badge_matches` holds one row per record
that matches its collection's count rule, keyed by record and carrying only
the owner principal (no data). Every write transaction re-evaluates the
rule for the records it touched, with the same compiled filter as queries,
and defining a new count rule resyncs the whole collection. Rows go with
their records (foreign key cascade), so deletes and collection deletes need
no extra work. A sidebar read is then one statement per person
(`GET /v1/workspaces/:workspaceId/app-badges`, `listAppBadges`): for each
active app they can open with a badge rule, at most 100 index entries per
collection, reach-filtered as the app's page reads (every record of a
`shared` or `shared_read` collection, otherwise only their own, each an
index range), with the dot from `site_data_badge_changes`: one stamp per
collection and owner (`*` for shared collections) holding the last change,
its author and the last change by anyone else, stamped with
`clock_timestamp()` after the Site's write lock so a change committed after
an open is never dated before it. Counts past 99 show as 99+.

**Updates.** A write that changes a collection's matches or moves a dot
stamp (the same writer again within 5 seconds of its last hint does not), a rule
change, a reset or delete, and a person's own open or mute send `pg_notify`
on `opengeni_session_lists` (`appBadges`, no counts). Own-reach collections
hint only the record owners. Each workspace live stream checks that its
viewer can see one of the named apps, coalesces hints, sends at most one
`workspace.apps.badges.changed` (no app id, no count) per viewer every 5
seconds with jitter, and clients read the badges again once per hint for
the whole sidebar. They also read on focus, on reconnect and every 60
seconds, so a missed hint heals. A server without badges answers 404 and
clients ask again after 5 minutes.

**Per person.** `site_sidebar_states.badge_muted_at` mutes one app's badge for
one person (`PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/sidebar` with
`badgeMuted`); the web menu of the
app's sidebar row says Mute badge or Unmute badge. Nothing goes to the
Inbox.

**Rollout.** All columns and the table are new and optional, so earlier API
replicas ignore them and earlier clients show no badge. An earlier replica
drops `badge` from a define without an error, and a write it serves after a
rule exists leaves that record's match stale until it is written again or
the rule is removed and given again.

### Webhook writes

App webhooks ([app-webhooks.md](app-webhooks.md)) write deliveries from other
services through this same write path, as the trusted manager-level principal
`webhook:<id>` (writer kind `service`), into shared collections only. Their
writes send live hints and the app change events below like any other write,
with chain depth 1, and count toward the same quotas and metering.

### App change events for automations and webhooks

Automations and workspace webhooks hear about app data changes through the
same vocabulary as Opengeni's other events (migration `1519`,
`packages/db/src/app-activity-events.ts`):

- `app.record.added`, `app.record.changed`, `app.record.removed`: one fact per
  record a write transaction inserted (`insert`, a new `put` key, an
  `increment` that created the record), changed (`put`, `patch`, `increment`)
  or deleted. A `put` or `patch` that leaves the stored data unchanged sends
  nothing, so a sync that refreshes the same data stays quiet. Imports,
  collection resets and collection deletes send none.
- `app.sql.changed`: a Site SQL write (a saved write query or
  `app_sql_execute`) that wrote rows. The app's database commits in its
  Durable Object, outside Postgres, so the API records this fact right after
  the call returns, best effort: a crash in between loses the event, never
  the write.

Facts go to `workspace_activity_events` (the 1105 facts table) with the app's
id, in the write's own transaction, and only while someone listens: an active
"This workspace" event source or an enabled workspace webhook subscribed to an
app type. Otherwise the write pays one indexed lookup. A fact carries the
collection, record id, key, version, the record owner's subject, the writer's
kind and the record's data when it is at most 4 KB (`recordTruncated`
otherwise), plus the automation run that caused the write and its chain depth:
an agent's write is traced to the run behind its turn the way chat facts are
(the turn's run, the automation's own chat, or up to eight parent chats), so
a loop of automations stops at the chain limit (depth 3) and the storm guard
applies. A fact that cannot be written is logged and never fails the write.

Who sees a fact is decided by row security, as the "This workspace" source
reads as its owner:

- The person must be able to open the app: it is shared with the workspace,
  or it is their own Only me app.
- In a collection where viewers read only their own records (`per_viewer`,
  `append_only`), the record's owner sees it, and so do the app's managers
  (members who may publish apps, and workspace administrators) unless the
  records are private (`privateRecords`), when only the owner does.

A fact also records when a credential limited to selected workspaces (a
personal key or a connected agent), or an agent's turn that keeps its limit,
wrote the data (`limited_credential`). A run the event starts
then has the same limit as a run such a credential starts itself: it doesn't
use a chat's full access ([mcp-surfaces.md](mcp-surfaces.md)). App server code
and data syncs a limited credential starts, and webhooks and syncs it makes or
changes, pass the limit on to what they write. A personal sync someone opted in
to with one does so for that person's part. Neither the event nor a webhook
delivery shows it. A fact without it, such as one an older release wrote,
starts runs as before.

Workspace webhooks receive every app fact of the workspace, but without the
record's data, key and owner when only some people may read it
(`recordWithheld: true`): a
record in a collection where people read only their own, or any record of an
app that isn't shared with the workspace (an Only me app).
Organization webhooks don't offer app types. Events for automations are
rendered like other "This workspace" events: summary `Record added in
<App> / <collection>`, the App's console address, `data.appId`,
`data.appTitle`, `data.writtenByYou`, and the fields above. Filter on
`data.appId` and `data.collection` to listen to one collection.
These events, not the page's `onChange`, are how an app gets work done while
nobody has it open (for example a chat with an agent for each new record);
the bundled apps Skill tells building agents so
(`packages/runtime/src/bundled_site_skills/sites/references/site-data.md`).

A [data sync](app-sync.md) writes through the same path, so its changes send
these events with the sync run's chain depth. They are not marked as
Opengeni's own (a sync runs no model), so a trigger hears them without
"include Opengeni's own events".

Self-hosted: record events work wherever Site Data does. `app.sql.changed`
needs Site SQL: the Cloudflare gateway, or self-hosted the Helm chart's
`appRuntime` ([self-hosted-app-runtime.md](self-hosted-app-runtime.md)).

## Access rules

All rules are enforced in the API (`apps/api/src/site-data/service.ts`); the
store applies the per-collection matrix (`packages/db/src/site-data-policy.ts`).

- A caller must be able to see the Site under its audience. An Only me Site
  is `not_found` to everyone but its owner and agents acting for them.
- **Managers** hold `artifacts:publish` and are the Site's owner (or its
  creator when it has no owner), a workspace admin, an agent acting for one of
  those people, or a personless workspace credential (`api_key`,
  `configured_key` or `service`) used directly. An agent without a person
  (for example a person-less scheduled task) is a viewer, whatever credential
  started it. Managers define collections and read everything except
  `privateRecords`. Everyone else who can view the Site is a **viewer**.
- Agents outside Opengeni (connected agents and personal API keys on the
  [organization MCP server](mcp-surfaces.md#named-tools-for-connected-agents))
  are **viewers** unless the person set the connection's app data to Manager
  (`outside_agent_viewer`), and reach only members-only or unpublished Sites
  (`outside_agent_members_only`): text from outside visitors must not reach an
  agent that picks up work. Describe answers them with `access: "viewer"`.
- A collection's `audience` (`app` or `members`; one never set is stored as
  `NULL`, reads as `app` and is left out of responses) narrows all of
  this: a `members` collection is read only by signed-in, live members of the
  workspace, whatever the sharing setting or guest access say. Data from the
  workspace's shared accounts is written only into `members` collections, and
  `members` widens to `app` only while the collection is empty
  ([Data from shared accounts](app-server-code.md#data-from-shared-accounts)).
  The app's SQL database has the same `audience`. Agents set either with
  `app_data_set_audience` (target `sql` or `collection:<name>`).
- Requests from Site HTML always get **viewer** reach, whoever is viewing:
  Site HTML is untrusted (any member with `artifacts:publish` can publish a
  new version of a Site), so the owner's own Site page reads only their own
  `per_viewer` records, cannot write `shared_read`, and cannot see other
  viewers' private files. Managers keep full reach only through the Data tab,
  the API and agent tools. The host marks every bridged request with
  `x-opengeni-site-frame` and its pinned `x-opengeni-site-id` (both stripped
  from Site-supplied headers); either header makes a request framed, and a
  framed request must name its own Site and can never manage collections.
- Agents use their ordinary native authority, regardless of Site origin or
  turn surface. Owners retain manager reach; Site-created children and
  Site-sent turns are not downgraded. Schedules retain their normal principal.
  Outside-workspace published visitors still use their viewer-bound service
  identity and reach only their Site's data. Page request restrictions do not
  propagate into a separate agent permission profile.

- The Site HTTP channel reaches only the current Site's data:
  `siteSessionPath` refuses `/published-artifacts/<id>/data|files` for every
  explicit id on every host, and hosts not bound to a published Site (inline
  chat HTML, previews) fail `current` with `site_data_unsupported`.

| Mode | Viewer reads | Viewer writes | Managers |
| --- | --- | --- | --- |
| `shared` | all | create, update, delete any | all |
| `shared_read` | all | none | write |
| `per_viewer` | own | own | read, update and delete all unless `privateRecords` (then own only) |
| `append_only` | own | create only | read all, update, delete |

On a Site [published](published-sites.md) to the public, anonymous guests
(`guest:<visitorId>`) reach a collection only through its `guestAccess`
rule: `none` (the default), `read` (what viewers read), `append` (create,
and read their own) or `own` (create, read, update and delete their own).
Members, invited people and signed-in users are viewers as above. Guest
writes have their own rate limit. Guests can also list and open the Site's
`shared` files (never `private` ones), and can't upload or delete files.

Collection JSON Schemas use a strict keyword allowlist, walked over the whole
schema when a collection is defined: `type`, `properties`, `required`,
`additionalProperties` (boolean or schema), `items` (one schema), `enum` (up
to 100 scalar values), `const` (scalar), `minimum`, `maximum`,
`exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`,
`maxLength`, `minItems`, `maxItems`, `minProperties`, `maxProperties`,
`format` (annotation only; format validation is off), `title`, `description`,
`allOf`, `anyOf`, `oneOf`, and `uniqueItems` only when `items` has a scalar
`type` (so the check is linear). Everything else is refused, including
`$ref`, `$defs`, `definitions`, `$id`, `$schema`, `default`, `examples`,
`pattern`, `patternProperties`, `propertyNames`, `if`/`then`/`else`, `not`,
`dependent*`, `contains`, `prefixItems` and `unevaluated*`. A schema has at
most 2,000 schema nodes, 1,000 properties per object (as many as a CSV import
has columns), 16 levels of nesting, 16 schemas in each `allOf`, `anyOf` or
`oneOf`, 500 `enum` values in total and 64 KB of JSON. Each schema is compiled
by its own Ajv instance (cached by content digest in a bounded LRU) with no
coercion or defaults, so nothing registers across tenants.

Wide schemas are cheap: each property applies to its own value once. What
costs is checking many schemas against each of the up to about 128K values a
record can repeat (array elements and additional properties), so a schema's
**repeated cost** is capped at 600 (`siteDataSchemaRepeatedCost`): the most
checks it runs on one repeated value, counting 1 per schema object, enum
value, property and required name, and 6 per `allOf`/`anyOf`/`oneOf` branch
(a failing branch is the costliest check, measured). Branches on the same
value add up; children on different values do not. A validator whose
generated code is larger than 200,000 characters runs unoptimized, about four
times slower (measured), so its repeated cost counts four times. On a
development machine the costliest allowed schemas check a 256 KB record in
about 0.2 s (96 failing branches per element, or a large validator at the
reduced cap); the previous flat 100-node cap allowed schemas that took about
0.33 s, and those are refused now.

Each write, batch or import request carries at most 4 MB of record JSON
(`quota_exceeded`, quota `request_bytes`) and spends at most 250 ms compiling
schemas and validating. Once anything was compiled or checked, the budget is
checked before every later operation, including ones that only compile a
schema and then skip their record (a patch of a missing record, an oversized
insert), and the event loop gets a turn after every compile or check. Past
the budget the next operation fails with `validation` (reason
`validation_budget`) before it runs, so a request costs at most the budget
plus one record and its schema compile; a request with one record always
completes. A schema that fails to compile is remembered for the request and,
as a negative entry, in the shared cache, so it is compiled once; the shared
cache is looked up by content digest before the allowlist walk and cost
model, so a cache hit does no work. Validation happens before the
Site's lock: inserts and puts as sent, patches and increments merged from the
record read just before. The write reuses the request's compiled validators
and skips records already checked against the same schema; a record that
changed in between is checked again inside the transaction, on the same
budget. Nothing is compiled under the lock: if a collection's schema changed
between the check and the lock, the write fails with a retryable `conflict`
(409, reason `schema_changed`, `retryable: true`) and the caller sends it
again. Likewise, every patch or increment result a request checks counts
against its reservation (below) at 1 µs per byte of JSON; one that would take
the request more than 25 ms past its reservation is refused before it is
checked, with a retryable `conflict` (409, reason `record_grew`). This
happens when a large write lands between a patch's admission and its write:
the retry reserves for the record's real size. A re-check inside the write
(another write changed the record meanwhile) first uses what the check before
the lock counted, so only real growth counts and concurrent increments on a
large record are not refused. Inserts, puts and imports carry their records
at admission and stay on the time budget, and a request whose reservation is
already the whole 250 ms budget is held to the time budget too, since a retry
could not reserve more. Imports commit in batches of 100, so an import error reports
`details.imported`; once that is above zero the error is never retryable
(sending the same import again would duplicate the committed batches) and its
message says how many records were imported.

Validation time has two windows per minute: one per Site (5 s by default)
and one per workspace (20 s by default) as a ceiling across its Sites, so one
busy Site cannot use up the whole workspace. A request that would validate
(it writes records to a collection with a schema, defines a collection with a
schema, or imports into one) reserves validation time on both windows in
the same transaction that counts its rate windows, before any work. The
reservation is sized to the request: 25 ms plus 1 µs per byte of record JSON
it carries (for a define, the schema's JSON; for an import, the records' JSON,
or for a CSV its text plus the header length per line, since every parsed row
repeats the column names) and per stored byte of the records its patches and
increments merge into, since those validate the whole merged record (read in
the same admission transaction; a record that does not exist adds nothing),
capped at the 250 ms request budget. 1 µs per byte is
about what the costliest allowed schema needs, so a request rarely spends
more than it reserved. If either window cannot take the reservation, the
request gets `rate_limited` (quota `site_validation_time` or
`workspace_validation_time`) until the minute ends. Afterwards, whatever the
outcome, the request settles to the time it actually spent in its own short
transaction after the write: the unused part is refunded, or the overrun is
charged. A refund applies only while the minute it was reserved in lasts;
once the window rolled over, only time spent beyond the reservation is
charged, to the new minute, so a late refund never frees time in a window it
did not use.
Each started 5 ms spent (from 1 ms; quicker checks, which are the normal case,
are free) also counts one more operation on the caller's write windows, for
viewers and managers alike. Schema compile time is part of the time spent and
is charged to the request that compiled it, even when a later request reuses
the cached validator.

Everything that would not validate goes through when a validation window is
spent: uploads, file deletes, deleting or resetting a collection, writes to
collections without a schema, and defining a collection without one, so a
manager can always remove a schema that causes trouble. Requests without a
schema never touch the validation windows, neither at admission nor
afterwards. Because requests reserve before they start, concurrent bursts
are bounded by the windows: with the defaults up to 200 small validating
requests (25 ms each) can be in flight on one Site, and up to 20 of the
largest (250 ms each), so a page that inserts or patches many small items at
once with `Promise.all` is not refused, while tiny patches into large records
reserve the whole budget and stop at 20 in flight. Patches admitted while a
record is small do not validate it at full size if a large write lands first:
by the byte estimate the merged records a request checks fit its reservation
plus 25 ms (a re-check of a record that changed without growing is not
counted again, so at most about twice that), and anything more is refused as
`record_grew` without being checked. A request
can otherwise spend more than it reserved only when it reserved the whole
budget, or when the byte estimate undercounts (a cold compile of a large
schema, or inserts, puts and imports, which are sized from what they carry
and stay on the time budget). Even then it stops at the request budget plus one record and its
compile (about 0.45 s at worst), the overrun is charged when it settles, and
further requests are refused until the window has room again. So a Site's
validation per minute stays within about 5 s plus up to about 75 ms for each
request in flight (its 25 ms slack, counted at most twice when a changed
record is re-checked, plus the reservation it already holds), plus the
overrun of in-flight requests that reserved the whole budget. With the
defaults that is at most about 20 s by the byte estimate (about 14 s measured
on the costliest allowed schema) in the adversarial case where a large write
lands between every patch's admission and its check, and about 9 s in
practice.
Data paths (filters, sorts, keys, increments, indexes, CSV headers) refuse
`__proto__`, `prototype` and `constructor`.
Values PostgreSQL cannot store (a NUL character, half of a surrogate pair, a
number out of range, an impossible date) are refused with a validation error.

## Surfaces

HTTP (`apps/api/src/routes/site-data.ts`), under
`/v1/workspaces/:workspaceId/published-artifacts/:siteId`:

| Route | Purpose | Who |
| --- | --- | --- |
| `GET /data` | collections, usage, limits | managers |
| `PUT /data/collections/:name` | create or change a definition | managers |
| `DELETE /data/collections/:name?confirm=true` | delete with records | managers |
| `POST /data/collections/:name/reset` (`{confirm: true}`) | clear records | managers |
| `POST /data/collections/:name/import` | JSON or CSV, up to 1,000 records and (CSV) 1,000 columns, both checked while parsing; each CSV row is built in one pass; batches of 100 | managers |
| `GET /data/collections/:name/export?format=json\|csv` | up to 10,000 records and 16 MB; CSV names at most 200 data columns, then puts each record's data in one JSON `$data` column | managers |
| `POST /data/query`, `/data/get`, `/data/write` | records | access mode |
| `GET /files`, `POST /files?name=&scope=` (raw body, read only after access, the rate window and the quota for a declared Content-Length pass, with the per-file cap enforced while streaming; the route skips the generic request-size middleware, which would buffer a body without Content-Length first) | list, upload | access to the Site; guests of a public Site list `shared` files only and never upload |
| `GET /files/:id` (signed URL, 5 minutes), `DELETE /files/:id` | download, delete | uploader or managers for private files and deletes; guests open `shared` files only and never delete |

Errors use the public envelope; `error.details.code` is one of `validation`
(422), `conflict` (409), `not_found` (404), `forbidden` (403),
`quota_exceeded` (413) or `rate_limited` (429).

The SDK client has matching management methods (`getSiteData`,
`querySiteData`, `writeSiteData`, `exportSiteData`, …) and exports the contract
types.

**Site bridge.** `site.data` and `site.files` send ordinary Site HTTP requests
to `/v1/workspaces/site-host/published-artifacts/current/...`. A host bound to
a published Site (`createSiteToolBridge` with `artifactId` and `fetchResponse`)
rewrites `current` to its pinned Site, adds the viewer's credentials and the
Site headers, and advertises `siteData: 1` in its READY message. Site clients
check that flag and fail with `site_data_unsupported` against older hosts,
inline HTML previews, tools-only hosts and local sandbox previews, without
sending anything. Uploads cross the MessagePort as an `ArrayBuffer`. The API's
CORS policy allows `X-OpenGeni-Site-Frame`, `X-OpenGeni-Site-Id` and
`X-OpenGeni-Site-Version`, so cross-origin hosts can send bridged requests.
Stored records are untrusted; the Sites skill requires rendering them as text.

**Agent tools** (MCP and Codemode, family `artifacts`; `app_data_describe`,
`app_data_query`, `app_data_export` and `app_files_list` need
`artifacts:read`, the rest `artifacts:publish`): `app_data_describe`,
`app_data_define_collection` (create, change or delete),
`app_data_set_audience` (who a collection or the SQL database is for),
`app_data_query`,
`app_data_write`, `app_data_import`, `app_data_export`, `app_data_reset`
(needs `confirm: true`), `app_files_list`, `app_files_upload` and
`app_files_delete`. They run with the attempt's authority, so scheduled tasks
use the schedule's. Site-origin agents use the same native role as console agents.



**Syncs.** An app data sync keeps a collection filled from a connected tool on
a schedule without a model run; the page reads each sync's last run with
`site.data.syncs()` (`GET /data/syncs`). See [app-sync.md](app-sync.md).

**Web.** The Site page's Data tab (`packages/react/src/app/components/artifacts/site-data.tsx`)
is shown to likely managers and trusts the API's answer: collections with
access, records and size against the quota, a paged record table, a record's
JSON as text, confirmed deletes with `expectedVersion`, and JSON/CSV export.

## Quotas, rate limits and metering

| Setting | Default |
| --- | --- |
| `OPENGENI_SITE_DATA_RECORD_BYTES_PER_SITE` | 100 MB |
| `OPENGENI_SITE_DATA_MAX_RECORD_BYTES` | 256 KB |
| `OPENGENI_SITE_DATA_MAX_COLLECTIONS_PER_SITE` | 50 |
| `OPENGENI_SITE_DATA_FILE_BYTES_PER_SITE` | 1 GB |
| `OPENGENI_SITE_DATA_MAX_FILE_BYTES` | 10 MB |
| `OPENGENI_SITE_DATA_WORKSPACE_BYTES` | 1 GB of records and files across the workspace's Sites |
| `OPENGENI_SITE_DATA_VIEWER_WRITES_PER_MINUTE` | 120 operations per viewer per Site |
| `OPENGENI_SITE_DATA_SITE_WRITES_PER_MINUTE` | 600 operations per Site |
| `OPENGENI_SITE_DATA_VIEWER_READS_PER_MINUTE` | 600 Site-frame reads per viewer per Site |
| `OPENGENI_SITE_DATA_MANAGER_WRITES_PER_MINUTE` | 6,000 operations per Site by all its managers (API and agent tools) |
| `OPENGENI_SITE_DATA_SITE_VALIDATION_MS_PER_MINUTE` | 5,000 ms of schema validation per Site |
| `OPENGENI_SITE_DATA_WORKSPACE_VALIDATION_MS_PER_MINUTE` | 20,000 ms of schema validation per workspace across its Sites |
| `OPENGENI_SITE_DATA_MAX_RECORDS_PER_COLLECTION` | 100,000 |

Record storage is charged as each record's JSON plus 512 bytes, so tiny records
still count. Filter strings are at most 1,024 characters and `in` lists at most
100 values. Write windows count every attempt, including refused ones:
viewers and Site frames per person and per Site, and managers' API and agent
calls (records, imports, uploads, collection changes) in one window per Site.
CSV imports count one operation per line before parsing. Validation time is
reserved at admission on its per-Site and workspace windows and adds
operations afterwards (see Access rules).
The read window applies to Site frames only. Billing is always
`usage_only` for now; a mode setting will arrive with `shadow`/`paid`. The workspace total is checked inside the Site's lock,
not a workspace-wide one, so concurrent writes to different Sites can overshoot
it slightly.

The workspace pays for usage that viewers trigger. Every write and upload
records usage events in the same transaction (`site_data.write` operations,
`site_data.write_bytes`, `site_data.file_upload_bytes`; source resource
`site`), following [the credit rollout](credit-boundaries-rollout.md) in
`usage_only`: nothing is debited until a reviewed rate and a `shadow`/`paid`
mode are added.

## Site SQL (optional Cloudflare storage)

Site SQL gives one published Site its own SQLite database: one
SQLite-backed Durable Object (`SiteDatabase`,
`SITE_DB.jurisdiction("eu").idFromName(siteId)`, see [Location](#location))
in the Sites gateway Worker. It sits next to Site Data; the owner turns it on
per Site. Postgres stays the source of truth for the definitions, so the
database can always be rebuilt; the Durable Object holds only the rows.

### Availability

The deployment enables it with `OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED=true`
plus `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` (the gateway origin the API
calls: `https://...`, `http://` on loopback for local development, or
`http://<service>.<namespace>.svc[:port]` for the self-hosted gateway in the
same cluster, [self-hosted-app-runtime.md](self-hosted-app-runtime.md)) and
`OPENGENI_SITES_GATEWAY_SECRET`. Without the origin and secret, every Site
SQL call returns `unavailable` (503), the agent tools are not offered, and
nothing else changes. The flag only controls offering and running Site SQL
(turning it on, migrations, keep-resets, imports, named queries and ad hoc
statements): with the flag off but the origin and secret still set, export,
inspect and `reset` with `schema: "drop"` keep working, so existing data can
always leave Cloudflare or be deleted. Export also works while a Site's
database is turned off; turning a Site's database off keeps its data.

### Definitions in Postgres

Migration `0783_site_sql.sql` adds five workspace-owned FORCE-RLS tables,
keyed and cascading like Site Data:

- `site_sql_databases`: one row per Site that ever turned Site SQL on:
  `enabled`, the migration counter and when it was last rebuilt.
- `site_sql_usage`: the Site's usage counters, in their own row so Site page
  calls never wait on a migration holding the database row: the month's
  rows read and written by Site pages, the last reported database size and
  its high-water mark (storage growth is metered past the mark, so calls
  finishing out of order never count the same bytes twice).
- `site_sql_migrations`: the ordered, append-only schema migrations (name,
  SQL, SHA-256 checksum). The Durable Object records which ones it applied
  (name, the checksum it recomputes from the SQL, position) in the same
  transaction as the migration, so `migrate` and `reset` can replay the
  missing ones on an empty database. It refuses a migration whose SQL does
  not match its checksum, one applied before with different SQL, and one
  positioned before a migration it already applied (rebuild to fix the order).
  A Site's migrations hold at most 6 MiB of SQL together (2M characters
  each); past that `migrate` returns `quota_exceeded`
  (`migration_bytes_per_site`). Load data with imports, not migrations.
- `site_sql_queries`: named queries (name, one statement, parameter names,
  `read` or `write`, audience, row cap, description).
- `site_sql_rate_windows`: per-minute call windows per viewer and per Site.

The store is `packages/db/src/site-sql.ts`; `withSiteSqlDatabaseLock`
serializes migrations and resets per Site. A migration first asks the
Durable Object which migrations it has and sends only the missing ones, in
calls of at most 4 MiB; a keep-reset sends every migration in calls of at
most 4 MiB, emptying the database only on the first. When a keep-reset fails
part way the database may be empty or partly rebuilt: the error carries
`details.partialRebuild: true` and says to run the reset again, which
finishes the rebuild from the migrations.

#### Workspace deletion

The Postgres rows cascade with their workspace. The Durable Objects do not,
and neither do stored files (Site Data files and app package files in object
storage). The deletion transaction therefore records each of them in
`workspace_deletion_cleanup_outbox` (migration 1908) before the cascade, in
the same commit, claimed for the request deleting the workspace. The
workspace's other stored files (uploads, recordings, app pages, captures,
browser state and feedback screenshots) are recorded by
`complete_workspace_temporal_connector_cleanups` (migration 2172), which runs as
the owner and lists them with `workspace_stored_objects_v1`. A workspace can
have very many, so the request leaves them to the retry pass below. Stored files
are recorded even while object storage is not configured (with no bucket:
they are in the deployment's bucket once it is configured again), since the
cascade deletes their only addresses. Right after the commit that request
drops each Site SQL database through the gateway (`reset`; four at a time,
each call bounded to 5 seconds) and deletes each stored file (eight at a
time, each removal bounded to 15 seconds). No removal starts more than 20
seconds into the request or into a retry pass, across all the workspaces in
it, so a large workspace or an object store that does not answer cannot hold
the request or the pump; what was not started is released at once.

Since migration 2218 a file a person deletes from Artifacts is recorded in the
same outbox, in the transaction that deletes its row, and the same pass removes
it. Its workspace still exists.

A record is deleted once its object is gone. A reset counts only when the
gateway confirms that no copy is left (`x-og-site-db-legacy-erase: erased`):
when the database's frozen legacy (pre-EU) copy could not be erased yet
(`pending`), or an earlier gateway release does not say, the record stays and
a later attempt erases it. A failure, or a removal that timed out, releases
the record with a backoff (30 seconds, doubling, at most an hour) and its
error. Each API replica runs a retry pump
(`apps/api/src/workspace-deletion-cleanup.ts`) that claims due records, so
the data is removed even when the request, the gateway or object storage
fails. Stopping the API stops the pump at once: removals in flight are
abandoned (each is idempotent) and every record the pass holds is released,
so shutdown waits only for that settlement. Records carry only the deleted
workspace's object addresses; inside a workspace context a query sees only
that workspace's records. An account closure also
keeps an inventory of its own; an object that is already gone counts as removed.

### Statements

`compileSiteSql` (`packages/contracts/src/site-sql.ts`) checks every
statement on the API and again inside the Durable Object. It tokenizes the
SQL (strings, quoted identifiers, comments, blobs), splits statements, and
refuses `ATTACH`/`DETACH`, `VACUUM` (including `VACUUM INTO`),
`load_extension`, transaction control (`BEGIN`, `COMMIT`, `SAVEPOINT` ...),
any PRAGMA write and every PRAGMA except the schema readers (also as
`pragma_*` table functions, so `pragma_table_info(...)` works and
`pragma_compile_options` does not), `?`, `?NNN`, `@name`, `$name` and
`#name` parameters (only `:name`), more than 100 parameters, and names
starting with `_cf_` or `_og_`, quoted or not. String literals shaped like
such a name (`'_og_x'`) are refused too, because SQLite reads
`FROM '_cf_KV'` as a table name; pass such a value as a parameter. Three
profiles decide the rest:

| Profile  | Used for                  | Rules                                                                 |
| -------- | ------------------------- | --------------------------------------------------------------------- |
| `named`  | named queries Sites call  | exactly one SELECT/INSERT/UPDATE/DELETE/REPLACE (WITH allowed, not recursive: no `RECURSIVE`, and no WITH table that names itself or uses UNION, INTERSECT or EXCEPT, at any nesting level); no schema changes, PRAGMA or EXPLAIN; 16K characters |
| `agent`  | `app_sql_query`/`execute` | exactly one read or write statement; read-only PRAGMA and EXPLAIN allowed; schema changes refused (use a migration) here and in the Durable Object; 64K characters |
| `script` | migrations and SQL imports | up to 2,000 statements, run in one transaction; schema changes allowed; 2M characters |

Statement boundaries are never guessed. A `CREATE TRIGGER` body starts at
the first `BEGIN` outside a `CASE`; inside it `CASE ... END` nests, an
unquoted `BEGIN` is refused, and the `END` that closes it must be followed by
`;` or the end of the SQL. Quote identifiers named `begin`, `end` or
`recursive` (`"begin"`), which SQLite allows unquoted but the checker
refuses rather than misread. A WITH table's name never decides the
statement kind: `WITH replace AS (...) SELECT ...` is a read.

Values are always bound as parameters, never spliced into SQL.

### Named queries and viewers

Sites never send SQL. Site code calls `site.sql.run(name, params)`
(`@opengeni/sdk/site`), which posts
`/published-artifacts/current/sql/queries/<name>` over the Site HTTP channel
like Site Data (the `sql.run` entry of `SITE_OPERATIONS`; on a published host
the gateway sends it to `/v1/site-runtime/...`). The API resolves the caller
exactly like Site Data (a Site frame is always a viewer), then applies the
query's audience:

| Audience    | Who may run it from a Site page                                  |
| ----------- | ---------------------------------------------------------------- |
| `everyone`  | every viewer, including anonymous guests of public Sites         |
| `signed_in` | (default) viewers signed in as a person; guests, and service keys, agents or schedules acting on their own, get `forbidden` (`sign_in_required`) |
| `managers`  | no Site page; only managers through tools and the API            |

The Site's managers (outside a Site frame) may run every query.

`:viewer` (the viewer's stable, opaque principal: for a person, `user:`
followed by their subject id, such as
`user:user:4f0c2a9e-7b1d-4c3a-9e5f-2a6b8c1d0e3f`, or `guest:<visitor>`; the
same string as a Site Data record's `owner`), `:viewer_kind` (the principal's
kind: `user` for any signed-in person, `guest`), `:viewer_signed_in` (1 or 0),
`:viewer_access` (`member`, `invited`, `user` or `guest`; NULL for callers with
no person, such as a service key) and `:viewer_email` (the verified email in
lowercase, or NULL) are bound by the API from the verified caller. Published
viewers carry access and email from their Site session; callers through the
workspace are `member`, and their email is read only for statements that name
`:viewer_email`; an embedding host's `userProfileLookup` address counts only
when the profile sets `emailVerified: true`. A member previewing the Site as a
visitor binds that role with their own email. A request that supplies one is refused with `validation`, so
a Site cannot impersonate another viewer:

```sql
-- define with app_sql_define_query, audience signed_in
INSERT INTO votes (poll, voter, choice) VALUES (:poll, :viewer, :choice)
ON CONFLICT (poll, voter) DO UPDATE SET choice = excluded.choice
```

Rows come back as objects keyed by column name; blobs as
`{ "$base64": "..." }`. Errors are `OpenGeniSiteSqlError` with the codes in
`SITE_SQL_ERROR_STATUS` (`validation`, `not_found`, `forbidden`, `conflict`,
`quota_exceeded`, `rate_limited`, `sql_error`, `unavailable`, `disabled`).

### API to Durable Object

The API reaches the database through the gateway's internal route
`POST <OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN>/_og/internal/site-db/<siteId>/<operation>`
(`run`, `script`, `migrate`, `insert`, `export`, `inspect`, `reset`). It
signs the request like gateway-to-API requests:
`siteGatewayCanonicalString` over the method, the gateway host, the path,
the body hash and the timestamp, with empty session, visitor, client IP and
human fields, HMAC-SHA256 with `OPENGENI_SITES_GATEWAY_SECRET`. The gateway
accepts the current or previous secret (`GATEWAY_SECRET_PREVIOUS`) within
30 seconds, forwards to the Durable Object and adds nothing else. Every
request carries a fresh id the Durable Object refuses to replay. The
timestamp, skew, viewer fields and signature header are checked before the
body is read. Site pages never call this route; it has no cookies and
returns 404 when `SITE_DB` is not bound.

The Durable Object runs each call in one transaction, rolls back a read that
wrote and any change that leaves the database above the Site's storage cap
and larger than before (deleting or shrinking stays possible over the cap),
cuts results at the row and response-size limits in UTF-8 bytes
(`truncated: true`; a write with `RETURNING` still runs to completion and
only the extra rows are dropped), and reports rows read, rows written and the
database size, which the API meters. Repeated result column names come back
as `a`, `a_2`, `a_3` ... A unique or primary-key violation is `conflict`;
other SQLite errors in the statement, including NOT NULL, CHECK,
foreign-key and `RAISE` failures, are `sql_error`; busy, I/O or corruption failures are internal errors the API
reports as `unavailable`.

Its own bookkeeping (request ids seen in the last few minutes, migrations
applied) is in the Durable Object's key-value storage, which workerd keeps in
`_cf_KV` and refuses to user SQL, so no statement or trigger can read or
change it. Request ids are kept in one-minute buckets for three minutes and
each request deletes at most 256 older ones.

### Location

Site databases are stored in Cloudflare's EU jurisdiction: the gateway names
each Site's object in `SITE_DB.jurisdiction("eu")`, so Cloudflare keeps its
data in the EU. Only storage is placed; serving traffic (the Worker and the
edge) is not restricted to the EU.

Databases created before that live in the plain namespace
(`SITE_DB.idFromName(siteId)`, the legacy object). A jurisdiction-scoped id is
a different object, so each database moves once, inside the gateway
(`apps/site-gateway/src/site-db-location.ts`, `site-db-relocation.ts`):

- The first request for a Site reaches its EU object, which asks the legacy
  object what it holds. An empty legacy object (every new Site) stores only a
  moved marker (the Site id, no data) and the EU object becomes the database's
  home.
- Otherwise the EU object fences the legacy object (earlier gateway releases
  get a retryable 503 that says nothing ran), copies it page by page (pages
  of at most 1 MiB of UTF-8, staged with every value's storage class), builds
  the copy in one transaction (tables and FTS5 settings, then rows with their
  rowids and exact storage classes, text as its stored bytes, then indexes,
  views and triggers so triggers never fire on the copy, then the
  AUTOINCREMENT counters, with foreign keys checked before commit) and copies
  the migration records and recent request ids.
- The copy is accepted only when its schema, FTS5 settings, per-table row
  counts and row SHA-256 digests, AUTOINCREMENT counters and migration
  records equal the legacy object's, taken under the fence. The fence never
  expires on its own, so the legacy object takes no write between that check
  and the switch. Then the EU object becomes the home and the legacy object is
  marked moved: it keeps its data, frozen, and sends any request from an
  earlier gateway release to the EU object.
- Requests that arrive during the move wait for it (a Durable Object runs one
  copy at a time and every new request goes through the EU object), so no
  write is lost or applied to the old copy.
- When the move fails, nothing changes for the Site: the EU object discards
  its partial copy, releases the legacy object and serves every request from
  it, and retries after a backoff (1 minute, doubling to 1 hour). Databases
  that cannot move this way stay where they are and are reported: an FTS5
  table without its own content, a virtual table other than FTS5, a rowid
  table whose columns take all of `rowid`, `_rowid_` and `oid`, a table with
more than 99 columns (SQLite's limits in a Durable Object), and databases
  over 32 MiB (the copy runs inside one request). A legacy object still on the
  previous release (Cloudflare can defer a busy object's code update) is
  served as it is and asked again after 30 seconds. Responses say where they
  were served (`x-og-site-db-location: eu|legacy`) and, from the legacy
  object, why it has not moved (`x-og-site-db-relocation-error`); the API logs
  the latter.
- Erasing a database erases its legacy copy too: `reset` and `migrate` with
  `rebuild` first delete everything in the legacy object except its moved
  marker, and a `reset` before the move erases the legacy database instead of
  copying it. Workspace deletion resets each database, so it erases both.

Idle databases move when an operator runs
`apps/site-gateway/scripts/move-site-databases-to-eu.ts` after the gateway is
deployed, with the API's `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` and
`OPENGENI_SITES_GATEWAY_SECRET` and every `site_sql_databases.site_id` (read
as the table owner: the table has row-level security). It calls `inspect` for
each Site, prints where each database is, exits non-zero while any has not
moved (or when no ids were given), and can be rerun at any time.

Nothing deletes a legacy object, and only an explicit reset or rebuild erases
its data. Removing the frozen copies is a separate, explicit cleanup step
after the move is verified. Do not roll the gateway back to a release from
before this change once databases have moved: that release does not know
about locations and would serve the frozen legacy copies. The ops deploy
workflows refuse such a source.

### Owner tools and routes

Managers (the Site's owner, workspace admins and agents acting for them) use
`/v1/workspaces/:ws/published-artifacts/:artifactId/sql` (GET describe,
PUT `/settings`, POST|PUT|DELETE `/queries/:name`, POST `/migrations`, `/query`,
`/execute`, `/import`, `/reset`, GET `/inspect`,
`/export?format=&table=&cursor=&maxBytes=`) and the matching agent tools:

| Tool                    | Does                                                                  |
| ----------------------- | --------------------------------------------------------------------- |
| `app_sql_inspect`      | settings, limits, usage, tables, migrations, pending migrations, queries |
| `app_sql_enable`       | turn the Site's database on or off                                    |
| `app_sql_migrate`      | append a named schema migration and apply every missing one            |
| `app_sql_define_query` | create, replace or delete a named query                                |
| `app_sql_query`        | one read-only statement (also read-only PRAGMA and EXPLAIN)            |
| `app_sql_run`          | one named query with params, as a Site page runs it (`site.sql.run`)    |
| `app_sql_execute`      | one write statement (schema changes go through migrations)             |
| `app_sql_export`       | the database as SQL (schema, multi-row INSERTs, then triggers), one table as CSV, or JSON, in pieces |
| `app_sql_import`       | SQL (schema statements become an `import_<time>` migration, then the data runs, then triggers become `import_<time>_triggers`), CSV or JSON rows into a table |
| `app_sql_reset`        | `keep`: empty and rebuild from the migrations; `drop`: delete everything and forget the definitions |

`app_data_set_audience` with target `sql` sets the database's `audience` and
never turns it on or creates it. `PUT /settings` takes `enabled` (required)
and an optional `audience`, applied together or not at all; an omitted
`audience` keeps the current one (none set for a new database).

Ordinary authoring routes and tools except `app_sql_run` need the manager role on the
Site; read tools also need `artifacts:read` and the rest `artifacts:publish`.
`app_sql_run` needs `artifacts:read` and applies the query's audience to the
agent as to a page viewer (managers run every query). The tools are only
registered when the gateway origin and secret are configured.

To move an app with its migrations, named queries and collection definitions
to another workspace, export it as a package ([App packages](app-packages.md)).

Site and console agents use identical native Site SQL authorization. Members
are not pinned to the originating Site. Outside-workspace visitor conversations
retain viewer-bound data tools: only their own Site's data and permitted named
queries, never SQL management or another Site. Live audience checks remain.

Exports come in pieces: one response holds about `maxBytes` (16 MiB at most;
the HTTP route defaults to 1 MiB for SQL, so every piece re-imports in one
call, and 16 MiB for CSV and JSON; the agent tool defaults to 512 KB and
allows 2 MB). When there is more,
the HTTP route sets `X-OpenGeni-Export-Next-Cursor` (and
`X-OpenGeni-Export-Truncated: true`), JSON exports also carry `nextCursor`,
and the tool returns `nextCursor`: pass it back as `cursor` and append the
pieces in order. Only the first piece holds the header (the SQL schema, the
CSV header row, the JSON schema) and only the last SQL piece holds the
triggers, so the pieces of a SQL export re-import one after another
(`app_sql_import` takes at most 2 MB per call). SQL and JSON exports keep
every value (JSON writes blobs as `{ "$base64": "..." }`, which JSON imports
cannot load back yet, so SQL is the lossless round trip); CSV turns every
value into text (an empty cell imports as NULL) and blobs into base64. SQL
dumps write up to 500 rows per INSERT and
keep each statement under the Durable Object's 100 KB statement limit; a
single row larger than that needs a JSON export and import. SQL dumps leave
generated columns out of the INSERTs, since SQLite computes them; CSV and JSON
exports include their values, and JSON names them in `generatedColumns`.

An export is not a point-in-time snapshot: each piece reads the database as
it is then, so writes between pieces can show up in later pieces only. For a
consistent copy, turn Site SQL off (`app_sql_enable` with `enabled: false`;
export keeps working) before a full export and back on afterwards.

To restore a SQL export into the same or another Site, reset with `schema:
"drop"` (or start from a Site without a database), then import the pieces in
order: the first piece's `CREATE TABLE` statements become a migration and
would fail against tables that already exist. After a keep-reset, which
rebuilds the schema, import only the data (`INSERT`) statements.

SQL imports record their schema statements as a migration before the data
(so a rebuild keeps them), run the data statements in batches, and record
triggers as a second migration after the data, so triggers do not fire on
imported rows. CSV and JSON imports insert in chunks. Batches that ran stay
when a later one fails; the error reports `details.imported` and the
migrations recorded (`details.migrations`).

### Limits and metering

`siteSqlLimits` derives the effective limits from the Site's limit profile:

| Setting (`OPENGENI_SITES_SQL_*`)    | Default      | Meaning                              |
| ----------------------------------- | ------------ | ------------------------------------ |
| `FREE_STORAGE_BYTES`                | 5 GiB        | database size per Site               |
| `FREE_ROWS_READ_PER_MONTH`          | unset (none) | optional rows read per Site per month |
| `FREE_ROWS_WRITTEN_PER_MONTH`       | unset (none) | optional rows written per Site per month |
| `FREE_CALLS_PER_MINUTE_PER_VIEWER`  | 60           | Site page calls per viewer           |
| `FREE_CALLS_PER_MINUTE_PER_SITE`    | 600          | Site page calls per Site             |
| `MAX_ROWS_PER_CALL`                 | 1,000        | rows one call returns (hard cap 5,000) |
| `MAX_RESPONSE_BYTES`                | 1 MiB        | response size per call (hard cap 4 MiB) |
| `TIMEOUT_MS`                        | 15,000       | API to gateway request timeout       |

Rows and storage are metered per workspace as platform usage against the
monthly allowance instead (see published-sites.md "Platform usage"); in
credits mode a used-up allowance the workspace can't pay for refuses calls
with 402 `site_platform_quota_exhausted`, and the Opengeni-wide platform
brake refuses writes with 503 `site_platform_brake_engaged`.

`credits` multiplies the standard numbers by
`OPENGENI_SITES_CREDITS_LIMIT_MULTIPLIER` (default 10),
`unlimited` lifts the monthly caps (5 GB storage, 600 calls per viewer and
6,000 per Site per minute still apply), and `custom` profiles use the
standard Site SQL numbers. Managers share one window of 600 calls per minute per Site.
On published hosts, guests' write queries also count against the Site's
guest write limit shared with Site Data
(`OPENGENI_SITES_FREE_GUEST_WRITES_PER_MINUTE`).
Monthly caps count only Site page calls (named queries) and are checked
before each call, so the last call of a month can overshoot by its own rows.
Management (export, inspect, migrations, resets, imports and ad hoc
statements) is metered but neither counts toward nor stops at the monthly
caps; the managers' call window and the storage cap bound it. Every call
records `site_sql.rows_read`, `site_sql.rows_written` and
`site_sql.storage_growth_bytes` usage events (source resource `site`) in
`usage_only` mode like Site Data, and adds the rows and storage to the
workspace's platform usage. Metering runs after the Durable Object
answered; a metering failure is logged and does not fail the call.

## Tests

- `apps/api/test/site-data-postgres.test.ts`: real routes on Postgres as the
  application role. Each access mode for viewers and managers, private
  records, Site frames, cross-Site, cross-tenant and RLS isolation, Only me
  Sites, archived Sites, batch atomicity, schema validation, unique
  constraints, optimistic concurrency, filters, sorting, cursors, increments,
  quotas, rate limits, files and the agent tools as a schedule would use them;
  plus regression tests for prototype paths, schema isolation, the framed
  clamp, counters and the per-record charge, tampered cursors, the workspace
  total, attempt counting, upload ordering and streaming caps, CSV import and
  export, Site-started agents and their fail-closed lineage, the schedule
  principal, the manager write window, worst-case validation cost under the
  schema cost model, validation-time charging, the per-Site and workspace
  validation windows (only validating requests are refused; schema-less writes
  touch no window row), reservation under concurrent admission,
  request-sized reservations (25 concurrent small writes succeed),
  reservations for the stored records patches and increments merge into
  (refused once the window is reserved; small patches unaffected), patches
  admitted before a large write lands refused as `record_grew` (deterministic
  and concurrent, keeping the windows within their bound), no `record_grew`
  for concurrent increments on a 120 KB record or for CSV imports into a
  collection with a schema (1,000 rows × 8 columns and 200 columns), refunds
  only within the reserved minute, non-retryable partial imports, compile-only
  operations on the budget, the retryable schema-changed conflict, the budget
  order, CSV import counting, and the lineage under the production session
  RLS context. Budgets and charges use an injected validation clock, never
  wall-clock timing.
- `packages/db/test/site-data-postgres.test.ts`: FORCE RLS,
  the application role without context, a mismatched tenant context with no
  tenant filter, the record-to-collection Site key, and workspace cascade.
- `packages/contracts/test/site-session-http.test.ts`: only `current` Site
  Data paths pass the Site HTTP channel.
- `packages/sdk/test/site-data.test.ts`,
  `packages/react/test/published-html-artifact-frame.test.ts`: the bridge
  routing, capability negotiation and binary uploads.
- `packages/react/src/app/components/artifacts/site-data.test.tsx`: the Data tab.
- Site SQL: `packages/contracts/test/site-sql.test.ts` (the statement
  checker and its refusals), `apps/site-gateway/test/site-db.miniflare.test.ts`
  (the `SiteDatabase` Durable Object in workerd: signatures, previous secret,
  skew, replay, refusals, limits, migrations, rebuild, export and import),
  `apps/site-gateway/test/site-database.test.ts` (request-id expiry and
  pruning, repeated column names),
  `packages/sdk/test/site-sql.test.ts` (`site.sql.run` over the bridge),
  `packages/db/test/site-sql-postgres.test.ts` (FORCE RLS and
  cascades) and `apps/api/test/site-sql-postgres.test.ts` (routes and tools on
  Postgres against the real gateway Worker in Miniflare: audiences, guests,
  principal parameters, limits and metering, export and import round trips).

## Follow-ups

- Forward Site Data through `createOpenGeniSessionProxy` for embedded hosts
  that render Sites behind the session proxy (it is GET-only for Sites today).
- `shadow`/`paid` billing with a reviewed rate; public, guest and anonymous
  principals.
- App change events for imports, resets and file uploads; Site SQL change
  events that name the tables a statement wrote; a durable outbox for Site
  SQL change events instead of the best-effort write after the call.


- Site SQL: per-call CPU time is bounded only by the Durable Object's own
  limits (rows and bytes are bounded, recursive CTEs are refused in named
  queries); custom limit profiles have no Site SQL fields; a Postgres commit
  failure after a migration applied leaves the database one migration ahead
  until the next reset; blobs cannot be imported from JSON; a console view
  of the database.
