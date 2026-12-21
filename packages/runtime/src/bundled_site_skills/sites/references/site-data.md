# App data

## Save data with app data

Every published app can keep persistent JSON records and files in the workspace.
Data belongs to the app, not a version: it survives new versions and
rollbacks. An archived app keeps its data but its page cannot reach it. Read
on load, and use `site.data.onChange` (or `collection.onChange`) to read again
when another viewer, agent or schedule changes data. The listener gets one
object, `{ collections, seq }`: `collections` is an array of the changed
collection names, or `null` when anything may have changed, so reload
everything then. It never carries the records. Hints are best effort, so keep
a refresh button or a slow timer where missing one would matter.

`onChange` runs only while someone has the app open. Anything that must
happen whether or not the page is open (start a chat with an agent for each
new record, notify someone, update another tool) belongs in an automation,
not in page code: see "React to changes without the page open" below.

Define collections with agent tools, never from app HTML. Use
`opengeni__app_data_define_collection` after the first publish (it needs the
app id), choosing an access mode for viewers (people who can open the app):

| Access mode | Viewers can | Use for |
| --- | --- | --- |
| `shared` | read and write every record | a team CRM, a shared board |
| `shared_read` | read; only managers and agents write | dashboards fed by a schedule |
| `per_viewer` | read and write only their own records | personal trackers, settings |
| `append_only` | add records, read only their own | forms, feedback, sign-ups |

Managers (the app's owner, workspace admins, and agents acting for them) read,
change and delete every record through the Data tab and agent tools; set
`privateRecords: true` on a `per_viewer` collection to keep records private
even from managers. The app page itself always acts as a viewer, even for its
owner: it sees only that person's `per_viewer` records and cannot write
`shared_read` collections, so feed those with agent tools. Add `uniqueFields`
(for example `[["email"]]`) to reject duplicates, `jsonSchema` to validate
writes, and `indexedFields` for numeric range filters you use often. Schemas
use only `type`, `properties`, `required`, `additionalProperties`, `items` (one
schema), `enum` (up to 100 scalars), `const`, numeric and length bounds
(`minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`,
`minLength`, `maxLength`, `minItems`, `maxItems`, `minProperties`,
`maxProperties`), `format`, `title`, `description`, `allOf`/`anyOf`/`oneOf`,
and `uniqueItems` when `items` has a scalar `type`; no `$ref`, `$defs`,
`pattern`, `default` or conditionals; at most 1,000 properties per object, 16
levels, 16 branches per `anyOf`/`oneOf`/`allOf` and 500 `enum` values in
total. Wide objects are fine; keep schemas under `items` and
`additionalProperties` simple (few branches and enum values), since they run
on every element: a schema too costly per element is refused at definition.
Expect `rate_limited` if writes spend too long validating (each app has 5 s
of schema checking a minute); removing the schema always works. Field
paths cannot use `__proto__`, `prototype` or `constructor`. An Only me app's data is reachable only by its owner.

On an app published to the public, anonymous guests reach a collection only
through its `guestAccess` rule, set with `app_data_define_collection`:
`none` (default), `read`, `append` (add and read their own) or `own` (add,
read, change and delete their own). Grant guests the least the page needs.

To show a badge on the app's sidebar row, give a collection a `badge`:
`{count: {where: [...]}}` counts matching records that need the person (the
`list` filters, without `$now`, `$owner: "me"`, `$version` or `$updatedAt`), and `dot: true` marks
changes since they last opened the app. The server counts only what each
person can read, so badges stay current while the app is closed.

In the app, use the same client:

```ts
import { createOpenGeniSiteClient, OpenGeniSiteDataError } from "@opengeni/sdk/site";

const site = createOpenGeniSiteClient();
const contacts = site.data.collection<{ name: string; email: string }>("contacts");
const page = await contacts.list({
  where: [{ field: "name", op: "contains", value: "acme" }],
  sort: [{ field: "$updatedAt", direction: "desc" }],
  limit: 50,
});
const created = await contacts.insert({ name: "Ada", email: "ada@example.com" });
try {
  await contacts.patch({ id: created.id }, { name: "Ada L." }, { expectedVersion: created.version });
} catch (error) {
  if (error instanceof OpenGeniSiteDataError && error.code === "conflict") {
    // Someone else changed it: reload and let the viewer retry.
  }
}
await site.data.batch([...]); // up to 100 operations, all or nothing
const file = await site.files.upload(input.files[0], { scope: "private" });
const { url } = await site.files.url(file.id); // short-lived; fetch a new one when needed
```

Pass `{ idempotencyKey }` to `insert` when a retry must not add a second
record (a flaky network, a resubmitted form): the same key from the same
viewer returns the original record for a day.

To claim work (a ticket, a job) across viewers and schedules, write a lease
with the server's clock: list with `{ field: "leaseUntil", op: "lt", value:
"$now" }`, then `patch` with `{ expectedVersion }` and a new `leaseUntil`
(an ISO time from the page's own clock, so keep leases minutes long;
`"$now+5m"` style values work in filters, with `s`, `m`, `h` or `d`). The record's `version` is the fencing token: a holder whose lease
lapsed fails its next `expectedVersion` write with `conflict` and must stop.

Also available: `get` (by id or key; resolves null when missing), `put` (create
or replace by key), `delete`, `increment` (atomic numeric add), `count`, and
`list({ cursor })` with `nextCursor` for paging (up to 200 a page). Filters:
`eq`, `ne`, `in`, `gt`, `gte`, `lt`, `lte`, `contains`, `exists` on dotted
data paths or `$id`, `$key`, `$owner` (`"me"`), `$createdAt`, `$updatedAt`,
`$version`. An owner is an opaque id: for a person, `user:` followed by their
subject id, such as `user:user:4f0c2a9e-7b1d-4c3a-9e5f-2a6b8c1d0e3f`. Compare
it whole and use `"me"` instead of building one. Files accept images, PDF,
text, CSV, JSON, audio, video, Office and zip files up to 10 MB;
`private` files are visible only to the uploader and managers.

Collections that grow over time (daily measurements, logs, history) have no
fixed size. Load only what a view shows: filter, sort newest first and page with
`limit` and `nextCursor`, and use `count` for totals. Never fail the whole page
once a collection passes a fixed number of records; show what loaded and say
that older records are not shown.

Media for the page itself can live in files instead of the HTML. Every viewer
can open `shared` files, including anonymous guests of a public app; guests
cannot upload or delete files or see `private` ones. Upload each file (at most 10 MB) from a
sandbox Codemode script that reads it and calls `app_files_upload` with its
base64, then set the element's `src` to `(await site.files.url(id)).url` when
the page loads. The URL lasts 5 minutes: fetch a fresh one before reusing it.

Stored records and file names are untrusted input written by any viewer.
Render them with `textContent` or React text, never `innerHTML`,
`dangerouslySetInnerHTML`, or string-built HTML, and never `eval` them.

Handle `OpenGeniSiteDataError` codes in the UI: `validation` (bad input or
schema), `conflict` (stale `expectedVersion`, a duplicate unique value, or a
schema changed or record grew mid-request: send it again),
`not_found`, `forbidden` (the access mode does not allow it),
`not_available_for_viewer` (this viewer of a published app may not do it:
show a friendly state, such as a sign-in button for guests),
`quota_exceeded` (records 256 KB each, charged plus 512 bytes, 100 MB per app
and 100,000 per collection; at most 4 MB of records per request; files 10 MB
each and 1 GB per app, by default), `rate_limited` (retry later), and
`site_data_unsupported` (a host or local preview without app data). Local
sandbox previews have no app data; test the published app.

**React to changes without the page open.** Every record write sends an
event automations can start on: `app.record.added`, `app.record.changed` and
`app.record.removed` (`app.sql.changed` for app SQL writes), from the "This
workspace" source. To start a chat with an agent for each new record:

1. `event_sources_list`: use the This workspace source, from `readyToAdd` if
   it isn't added yet.
2. `scheduled_tasks_create` with `runMode: "new_session_per_run"`, `events` on
   that source with type `app.record.added` and conditions `data.appId`
   equals the app's id and `data.collection` equals the collection, and
   `agentConfig` with the agent's name as `agentName` (for example
   `"Triage"`) and a prompt saying what to do with the record. The run sees
   the event, including `data.record` (up to 4 KB).
3. Add one test record with `app_data_write` and check
   `scheduled_task_runs_list` shows a run.

Never do this from page code (`onChange`, a timer or `site.ai.run` on load):
it runs only while someone has the app open, and once per open page. Keep
`onChange` for refreshing what the page shows.

**Data sync: refresh data without a model run.** When the app only needs data
copied in from a connected tool (orders, tickets, calendar events, rows of a
sheet), save a sync instead of a scheduled agent task: `app_sync_save` calls
one tool with fixed arguments on a schedule or event, keeps the fields you
name and upserts each record by its key into one collection. Nothing reasons,
so it is cheaper, faster and gives the same result every run. Steps:

1. Call the tool once yourself and look at its result to pick `recordsPath`
   (dot path to the list, e.g. `data.items`; omit when the result is the list),
   `key` (e.g. `id`) and `fields` (omit to keep whole records).
2. Define the collection: `shared_read` for a shared sync, `per_viewer` with
   `privateRecords: true` for a personal one. A shared sync of a connected
   tool fills only a target for workspace members: its first run makes a
   target whose audience was never set members-only, and it refuses one set
   to app. To settle it up front, call `app_data_set_audience` with
   `target: "collection:<name>"` (or `"sql"` for a table) and
   `audience: "members"`.
3. `app_sync_save` with `siteId`, `name`, `collection`, `tool`
   (`{serverId, toolName}`), `arguments`, `key` and `schedule` (interval of at
   least 300 seconds, a calendar time, or `{"type":"manual"}` with `events`).
4. `app_sync_run` to try it; fix settings from its error. `app_sync_list`,
   `app_sync_delete` manage them.

When the tool returns one page at a time, add `paging`:
`{"mode":"cursor","cursorPath":"nextCursor","cursorArgument":"cursor"}` or
`{"mode":"page","pageArgument":"page"}` (`maxPages` defaults to 10;
`maxRecords` caps a run). `removeMissing: true` deletes records the sync wrote
that a complete run no longer returns. A shared sync can fill an app SQL table
instead of a collection: `target: {table, keyColumn, columns: {column:
"dot.path"}}`, where `keyColumn` is the table's primary key or unique. If you
have several accounts of the tool's connector, `account` picks one (else your
first own account is used). `events` may use workspace event sources or your own;
on a personal sync, a trigger on your own Gmail or GitHub source also fires for
each opted-in person's own one, for them only.

`mode: "shared"` (default) runs on the saving person's connection (the
sync's owner) and fills one copy for its members-only target; of those
members, only the ones who may use that connector themselves see it, never
guests or invited people. A shared sync of the app's own server code runs as
the app (`server:<appId>`) on the workspace's shared accounts; when the code
has tools or vault secrets its target must be members-only too, and the same
connector check applies when people read it. `mode: "personal"` fills only each opted-in person's own
records from their own account. In the page, `await
site.data.syncs.optIn(id)` asks Opengeni to confirm with the person (tool,
account, collection) and resolves `{ optedIn }`; `optOut(id)` leaves. The page
can't opt anyone in by itself, and Opengeni also offers members the personal
syncs they haven't joined. Agents use `app_sync_opt_in` only when the person
asks. Changing a personal sync's tool, arguments, collection or mode
clears the opt-ins, so people opt in again. Tools that ask for approval first can't run unattended, so
their runs fail with a readable error. In the page, `await site.data.syncs()`
returns each sync's `lastRun` (`at`, `status`, `error`) and, for personal
syncs, whether the viewer `optedIn`: show "Updated 5 minutes ago" or the error
near the data. Use a scheduled agent task only when a run needs judgment
(summaries, classification, several tools combined).

**Webhooks: data pushed in by another service.** When a service can call a
URL on events (payments, forms, alerts), save a webhook instead of polling:
`app_webhook_save` with `siteId`, `name`, a shared `collection` (not
`per_viewer`), and optionally `recordsPath`, `key` (put by key; without one,
each delivery inserts) and `fields`. It returns the `url` and a `secret`
shown once: give both to the user for the sending service (`Authorization:
Bearer <secret>`, or the `X-Opengeni-Signature` HMAC). `rotateSecret: true`
replaces it; `status: "paused"` stops deliveries. Pages see the records
through `onChange` like any other write. It writes on the saving person's
authority: deliveries are refused once they can no longer manage the app,
until a manager saves it again.

Agents and scheduled tasks use the tools: `opengeni__app_data_describe`,
`app_data_query`, `app_data_write` (batches of up to 100), `app_data_import`
and `app_data_export` (JSON or CSV), `app_data_reset` (needs
`confirm: true`), and `app_files_list` / `app_files_upload` /
`app_files_delete`. For a dashboard fed on a schedule, define a `shared_read`
collection, then have the scheduled task upsert records with `put` keyed by a
stable id, so reruns replace instead of duplicating. A person-less scheduled
task owns `per_viewer` records as the schedule, so each run sees the last
run's. An agent session started from an app uses the person's ordinary chat
permissions, just like a console turn. Only outside-workspace visitor agents
use the app's viewer-bound service identity. The app page's Data tab
lets the app's managers browse, export and delete records.

