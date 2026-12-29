# App server code

An app (a published Site) can carry server code: JavaScript modules that
ship with an app version and run on Opengeni when the app's page calls
`site.server.fetch`. The code runs **as the app, never as the viewer**:

- tool calls use only the workspace's shared connector accounts, never a
  viewer's (or the publisher's) personal connection;
- outbound `fetch` may carry workspace vault secrets the version lists, in
  request headers, resolved on the server;
- app data calls read and write shared collections as the app.

So a member without their own Linear connection sees the same Linear issues
as everyone else, an app can use an API key without exposing it, and writes
and rules run where the page can't skip them. Scheduled refreshes and inbound
events stay with [data syncs](app-sync.md) and [app webhooks](app-webhooks.md);
server code serves requests from the app's page, and a shared data sync can
run it on a schedule ([Server code](app-sync.md#server-code)).

Code: `packages/contracts/src/app-server.ts` (schemas, limits),
`packages/db/src/app-server.ts`, `apps/api/src/app-server/` (service, run
token), `apps/api/src/routes/app-server.ts`, the `server.fetch` operation and
host route in `apps/api/src/routes/site-runtime.ts`,
`apps/api/src/mcp/app-server-tools.ts`, `apps/site-gateway/src/app-server.ts`,
`packages/sdk/src/site-server.ts`, migration `1554_app_server_code.sql`.

## Setup

People set it up only by asking in the app's chat: the agent writes the code,
uploads it with the app and publishes (the bundled sites Skill's
`references/server-code.md`). The console shows managers one line in the app
header when there is something to act on: `Server code: 2 errors today`, or
`Server code: not available here`.

A deployment runs server code when all of these hold:

| Setting | Purpose |
| --- | --- |
| `OPENGENI_SITES_SERVER_CODE_ENABLED=true` | Turns the feature on (off by default). |
| Site gateway with a `LOADER` binding (`[[worker_loaders]]`, Workers Paid), or self-hosted the Helm chart's `appRuntime` ([self-hosted-app-runtime.md](self-hosted-app-runtime.md)) | Runs the code in Cloudflare Dynamic Workers, or self-hosted in a separate workerd runner pod. |
| `SITES_GATEWAY_INTERNAL_ORIGIN`, `SITES_GATEWAY_SECRET`, `SITES_DOMAIN` | The API reaches the gateway's signed internal route, and the gateway calls back. |
| Object storage | Stores the code by content. |

Without them, publishing a version with server code is refused, and an app
that already has code reports `app_server_unavailable`.

## Versions

The uploaded bundle is JSON `{main, files: [{path, content}], tools?,
egress?, secrets?}` (`server` upload from `artifacts_prepare_upload`).
Publishing freezes it into a manifest on the version (`workspace_artifact_versions.
server_manifest`): the main module, each file's path, SHA-256 and size,
the tools, the egress hosts, the listed secrets and a digest over all of them. Files are
stored once per workspace by content
(`workspaces/<workspace>/app-server-files/<sha256>`).

- A publish without a server upload keeps the current version's code; an
  upload of `{"files": []}` removes it.
- Rolling back the app rolls back its code: a run always uses the current
  version's manifest.
- Duplicating an app copies its code.
- `artifacts_get_source` returns the version's files as download URLs, so an
  agent edits and republishes the whole bundle. The code is not secret.
- Listing vault secrets needs a workspace integration admin with
  `secrets:use`, egress hosts, and each secret must resolve for one of them
  when publishing. Publishing refuses code that contains a listed secret's
  value (an agent sandbox fills in unescaped references in files it writes).
  A rollback or a duplicate makes its actor the deployer without a publish:
  code already granted on this app runs on its grant (see Authority), and
  other code that lists secrets is granted only if that actor is such an
  admin (`deployer_cannot_use_secrets`).
- Code that declares `tools` and lists egress hosts could send tool data
  out of the workspace, so it needs the same admin to publish, and code not
  yet granted is granted only to a deployer who is one
  (`deployer_cannot_send_tool_data_out`).
- Declared tools are `serverId/toolName` identities (as `ogtool show` lists
  them), not an agent's model-facing names. Publishing refuses a name that
  matches no tool in the publishing person's inventory and suggests the
  shared account route it most likely means. An account route id they can't
  see, or an inventory that can't be read, lets the publish go ahead, and
  runs check as usual.
- Every publish goes live for all viewers; there is no draft run. Managers
  try a version with `app_server_run` and roll back if needed. An agent's
  `app_server_run`, and its reads of run logs, act for the person whose turn
  it is (its own worker subject is never a member). A turn without a person
  runs code without tools or secrets with no viewer, is refused code with
  them, and doesn't see their run output.

[App packages](app-packages.md#server-code) carry the version's code as an
upload bundle (vault references, never their values). Install and upgrade
publish it through the same checks as a publish; where it can't be published
(no server code on the deployment, or secrets only an admin may list), an
install leaves it out and reports why, and an upgrade stops with a conflict.

## Running a request

1. The page calls `site.server.fetch(path, init)` (the `server.fetch` Site
   operation, `POST .../published-artifacts/current/server`) or a member's
   console calls `POST /v1/workspaces/:ws/published-artifacts/:id/server`.
   The caller must be able to open the app (the same check as app data);
   a Site frame may call only its own app.
2. The API starts the run under the rate limits: an `app_server_runs` row
   inserted as `running` (per app 300 a minute, per viewer 60, all guests together 150; a guest's
   runs also count against the guest write limit per visitor and client
   address). It checks the deployer's authority (below), loads the current
   version's manifest, mints a run token bound to the account, workspace,
   app, version, run id and deadline (HMAC keyed from the gateway secret),
   and posts the run to the gateway's signed internal route
   `/_og/internal/app-server/<siteId>/run`, without the code.
3. The gateway keeps the code of runs that carried it (16 MB, least recently
   used first out), keyed by app, version and digest. For a run whose code it
   doesn't hold it runs nothing and answers 409 `code_required`; the API then
   reads the version's files (checking each SHA-256) and posts the run again
   with them. A gateway that predates this refuses a run without code with
   400 `invalid_request` (before it runs anything); the API posts it again
   with the code and, once that runs, sends the code with every run for 5
   minutes. Any other refusal is the gateway's own failure and isn't sent
   again.
4. The gateway loads the code with the Worker Loader, keyed by app, version
   and digest. The isolate has `globalOutbound: null` (no network), a CPU
   limit and a wall-clock deadline. Its only binding is `HOST`, a loopback
   entrypoint pinned to that app and version. (A Worker Loader entry whose
   load failed stays failed, which is why the gateway asks the API for code
   instead of asking the loader for code it doesn't have.)
5. Inside, a setup module (evaluated before the app's modules) routes
   `console` and the global `fetch` to the request being served; a wrapper
   builds `env` for the request (`viewer`, `app`, `trigger`, `runId`,
   `syncRunId` only for [syncs](app-sync.md) to deduplicate retries,
   `tools`, `data`, `fetch`) and answers with the logs so far at the
   deadline. These in-isolate limits are advisory, since the app's code runs
   in the same isolate: the gateway and the API read the result bounded.
6. Each call goes through `HOST` to the API's
   `POST /app-server/<siteId>/<versionId>/host` on the sites apex, with the
   run token. The API checks the token matches the app and version, counts
   the call on the live run (refusing it once the run has ended or made 50
   calls), checks the version is still current and the deployer's authority
   (kept for the run on the API process that started it), then runs the call.
7. The API finishes the run's row (status, HTTP status, duration, error,
   logs), meters it ([Usage](#usage)) and returns the response to the
   page. `Set-Cookie` and hop-by-hop headers are dropped.

The viewer the code sees (`env.viewer`) is who called: `user:<subject>` for a
signed-in person or `guest:<visitor>` for a public visitor, with their kind
(`member`, `invited`, `user`, `guest`). Only their identity reaches the code;
their credentials never do.

## Usage

Server code runs on the operator's compute and its fetches leave from the
API, so every run is metered per workspace, guests' runs and a
[shared data sync's](app-sync.md#server-code) scheduled runs included, on
three [Site platform meters](published-sites.md#platform-usage):
`server_run_ms` (the wall-clock time the code may have run, from the gateway
dispatch that ran it to its answer or deadline, an upper bound on its CPU
time, which Dynamic Workers don't report per request; a run refused or failed
before the gateway ran its code adds nothing, though its own duration still
records the whole time), `server_host_calls` (its calls back to Opengeni,
refused ones included) and `server_outbound_bytes` (what its fetches sent and
received). The run is metered once, when it ends; a fetch still running then
is metered when it finishes. A failed usage write never leaves the run
`running`: the run is ended again with its usage written apart, and is never
metered twice. If that write fails too, the amounts are logged, not recorded.

These meters are recorded and shown only (in the `recorded` list of
`GET /v1/workspaces/:workspaceId/site-platform-usage`, apart from the
charged `meters`, and "Not charged" in workspace usage). They have no
allowance or price, are never charged in shadow or credits mode, never
refuse a run (or anything else), and are left out of the estimate the
Opengeni-wide platform brake compares with its limit; the brake doesn't stop
server code runs. Who may run server code is unchanged: the rate limits above
and the grant of its code below.

## Authority

Calls run on the app's own principal `server:<appId>`, owned by the
workspace, at manager level on shared data. Each version's code, named by its
digest (main, files, egress, secrets and tools), is granted to that principal
once, in `app_server_grants`:

- The first run of a version without a grant records one, made by the person
  who made the version current (its publish or rollback), while they are
  still a live member who manages the app. Code with vault secrets, or with
  tools and outside hosts, also needs that person to be a workspace admin who
  may use secrets: the same checks a publish makes, so a rollback or a
  duplicate grants nothing its actor couldn't publish.
- A granted version keeps running when that person later leaves the
  workspace or stops managing the app: staff changes don't pause apps.
- A rollback to code granted on this app before (the same digest) runs on
  that grant, whoever rolls back: the digest names the code, so it grants
  nothing new. Rolling back to, or duplicating, code without a grant needs
  the full publish checks from the person who made it current; a rollback
  gives no rights of its own.
- A version that isn't granted and can't be (its deployer is gone, or lacks
  the admin rights its code needs) is paused with `deployer_cannot_manage`,
  `deployer_cannot_use_secrets` or `deployer_cannot_send_tool_data_out`
  until a manager (or an admin) publishes it again. Runs stop before the code
  starts, and the status line says so.
- A grant also records, for each declared tool that named the granting
  person's own account route, the connector it belongs to, so runs use the
  workspace's shared account of that connector.

A grant is for one app and one digest: changed code, another app or a
duplicate needs its own. There is no separate revoke: publishing other code
or archiving the app stops the old code.

The tool gateway sees the principal as a workspace service, which gets only
accounts shared with the whole workspace, never a person's own connection and
never an account shared only with a group.

### Who may run it

Code that calls tools or uses vault secrets reaches the workspace's shared
accounts, so Opengeni enforces, from the verified viewer and whatever the
app's sharing setting:

- **At run start**, the viewer must be a signed-in, live member of the app's
  workspace. Guests, invited people, other signed-in users and API keys get
  `not_permitted` and the code doesn't start (no run is recorded).
- **On each tool call**, the shared account route the call uses must be in
  the viewer's own tool inventory (the connection reaches them as it would in
  their chats), or the account-less server must be configured for them.
- **On each fetch that carries a vault secret**, the viewer must hold
  `secrets:use`.

The run's viewer is recorded on its row at start, and calls back read it
from there, never from the code. Code without tools or secrets keeps the
app's usual access rules.

The row also records when a credential limited to selected workspaces started
the run. App data the code writes then carries that limit to the automations it
starts ([site-data.md](site-data.md#app-change-events-for-automations-and-webhooks)).

### Data from shared accounts

Each collection and the app's SQL database declare who they are for, their
`audience`, in the app's schema. Agents set it with `app_data_set_audience`
(target `sql` or `collection:<name>`), which changes nothing else; the
collection definition route and the SQL settings route take `audience` too,
and app packages carry it:

- `app`: everyone the app reaches, by its sharing setting and the
  collection's access mode and guest access.
- `members`: only signed-in, live members of the app's workspace, whatever
  the sharing setting or guest access say.

A target whose audience was never set (every one from before audiences, and
one created by a client or release that sends none) is stored without one
(`NULL`), reads as `app`, and is left out of `audience` in API responses.
Only `members` and an explicitly set `app` are choices: nothing narrows an
explicit `app` except a mark an older release writes during a rollout (see
Rollout below).

Data from the workspace's shared accounts is written only into `members`
targets. A shared app sync (into a collection or the SQL database) is refused
when its target is set to `app`: when saved (a validation error) and when it
runs (`audience_too_broad`, nothing stored). A target whose audience was
never set becomes `members` at the sync's first run, under the target's row
lock right before its first page is stored, as the release before audiences
restricted a shared sync's target; so syncs that older clients save without
any audience, and syncs older pods save during a rollout, keep working.
Saving a sync narrows nothing: a save that fails, or a sync the scheduler
refuses and removes again, leaves its target as it was. Until that first run
the saved sync already limits reads of its target to members who may use its
connector ([stored tool data](#stored-tool-data)), as before. Server code with tools or
secrets marks each collection it writes before writing, as it did before
audiences, and the mark makes that collection `members`: its first write into
an `app` collection narrows it, and its records are then read only by members
who may use the code's connectors. Collections it never writes, such as a
guest form, keep their audience. The store's check runs at write time, in the
write's own transaction:
for collections under the same row lock that changes the definition, for the
SQL database under its row lock, so no write lands between a check and an
audience change.
A [sync of the app's server code](app-sync.md#server-code) stores the code's
answer as the code's own writes are stored: into a `members` target when the
version that ran has tools or secrets, anywhere the sync may write when it
has neither. Saving one checks against the app's current code; each run
checks against the version it ran, and stores nothing when another version
was published meanwhile.

A `members` target can be widened to `app` only while it holds no data (no
records, or no rows in any table), refused with `audience_locked` otherwise;
reset the data first. Narrowing to `members` works at any time. A widening
holds even when a shared sync is running or being changed at the same moment:
a sync marks its target only while it is still `members`, checked under the
target's row lock, so a sync page that would land in a target widened during
its tool call is refused (`audience_too_broad`) and nothing is stored, and
changing or deleting a sync adds no new mark to a widened target (it would
narrow it again, migration 2088's trigger). A widening changes only the
audience. The target's existing sources still count for reads, as
[stored tool data](#stored-tool-data) describes: its marks, with their
one-minute reset grace, live shared syncs that fill it, and deleted ones until
a reset after their deletion. So a target that a shared sync filled (even
with a run that stored nothing) and that was later emptied and widened is
still read only by members who may use that connector; a manager resets the
data (or removes the collection) to clear those sources. A widening never
removes a connector's mark.

Every read of a `members` target needs a signed-in, live member of the
workspace: Site Data query, get and export, Site SQL queries, statements and
export, the published app's agent tools, and server code's own reads, which
are checked against the run's verified viewer. Writes need the same reader,
since they answer with the stored records. Guests, invited people and other
users get `members_audience`. The app's own automation (its syncs and webhook
deliveries) reads as the system. App packages leave `members` collections and
a `members` database out of their demo data. The publication readiness check
shows managers one line per `members` collection or database
(`site_data_members_only`), or per target holding a connector's data
(`tool_data_members_only`).

The audience is a limit on top of the [stored tool data](#stored-tool-data)
rule, never instead of it: a read needs both. A `members` target that holds a
connector's data is still read only by members who may use that connector,
and data from vault secrets only by members who may use secrets.

What this guarantees, and what it doesn't:

- Shared-account data never reaches guests, invited people or other users
  through Opengeni's data reads, whatever the app's sharing.
- Within the workspace, nobody sees more than before: the stored tool data
  rule still applies to every read.
- A member's own page or agent can still copy what it reads into an `app`
  target; that is their choice, like copying it anywhere else.
- Shared syncs still run on their owner's own grant, as before.

App webhooks store payloads that outside services push in, not
shared-account data, so their targets need no audience.

Rollout: migration 2088 sets `members` on every collection and database the
previous release had marked in `site_tool_data_sources`, and on every live
shared sync's target (a live sync of server code counts when the app's
current code has tools or secrets), so data stored before keeps its
protection and those syncs keep running. A release before audiences
restricts reads only by marks, so the migration also keeps one marker row
(connector `vault`, route `members`) for each `members` target, kept by
triggers whenever an audience changes, through any release's resets, and
removed with its target. Older API pods read it as data from vault secrets
and show the target only to members who may use secrets: stricter than
`members`, never looser, and only while older pods serve. This release
ignores marker rows. During a rolling deploy, a mark an older pod writes
also makes its target `members`.

### Stored tool data

Before a shared app sync run, or a run of code with tools or secrets, writes
a collection (or, for a sync, the app's SQL database), the API marks the
target in `site_tool_data_sources` with the connector and account route the
data came from (`vault` for secrets). Apps can't change marks. A live shared
sync also counts from its definition, so syncs saved by earlier releases are
covered before their next run.

Marks are sticky: once a collection or the SQL database has held
shared-account data, it stays marked when the sync that filled it is
switched to a personal account, pointed at another target or deleted
(the API marks the old target when the sync changes, and a deleted shared
sync keeps counting). Only a manager resetting the data clears it: resetting
or removing a collection, or resetting the SQL database, removes the
target's marks made more than a minute before, and records the time in
`site_tool_data_resets` so deleted syncs from before it stop counting.
Writers mark right before each write (a sync before every page, server code
before every write call), and a mark made again refreshes its time, so a run
still writing during a reset marks the target again; the minute covers a
write already past its mark. Live shared syncs always count.

Every read of a marked target needs a signed-in, live member of the
workspace. A route that is a workspace-shared account needs that same route
in the member's own tool inventory; any other route needs an account of the
same connector (or the account-less server); `vault` needs `secrets:use`.
This covers the same reads as the audience. Guests, invited people and other
users get a refusal naming the connector. A member's inventory is kept for
30 seconds per API process.

- **Tools** (`env.tools.call`): only tools the server bundle lists in
  `tools` (separate from the page's `requestedTools`, which run as the
  viewer), routed to a connector account shared with the workspace. A
  personal account route is redirected to the shared one; without a shared
  account the call fails with `shared_account_required`. Another
  workspace's account route in code installed from an app package runs on
  the connector its version's `accountRoutes` binds it to
  ([app packages](app-packages.md#server-code)). A server without
  accounts is allowed only when the workspace configures it with no
  connection at all: first-party servers (Opengeni, files, docs),
  host-authority connections and servers enabled from the capability
  catalog (which may carry a person's credentials) are refused. Tool
  arguments may not contain vault references. The tool gateway call itself
  uses the app's principal as a workspace service (see Authority).
  The call returns the tool's JSON value, read as app syncs read it: the
  structured content, else the first text part that parses as JSON, else
  the text. Text that happens to be valid JSON is parsed (`"null"` becomes
  `null`, a long numeric id becomes a number), as in syncs. A tool error
  throws with code `tool_error`.
  `env.tools.call(tool, args, { raw: true })` returns the MCP result instead.
  The bundle's `toolResults` (`"value"` by default, or `"raw"`) sets this per
  version. Code uploaded before it existed reads as `"raw"`, and
  `artifacts_get_source` reports it, so downloading and uploading the code
  again keeps what it reads. During a rollout, an upload frozen by an older
  API pod records `"raw"`. An API rolled back below this change returns the
  MCP result to every version.
- **Data** (`env.data`): shared, shared_read and append_only collections;
  `per_viewer` collections are refused, since the code isn't a viewer. Code
  with tools or secrets writes only `members` collections.
- **Fetch**: HTTPS on the default port to hosts in the version's `egress`,
  public addresses only (private networks are refused whatever integrations
  allow), no redirects followed. Vault references may appear only in header
  values and only for secrets the version lists; they resolve with the
  workspace's own reach, never a person's, and the vault's use record names
  the app and version.

## Limits

| Limit | Value |
| --- | --- |
| Run time (wall clock) | 30 s |
| CPU per run | 5 s |
| Calls to tools, data and fetch per run | 50 |
| Request body / response body | 1 MB / 4 MB |
| Outbound response body / timeout | 4 MB / 15 s |
| Code | 1 MB in at most 50 files |
| Egress hosts / secrets per version | 20 / 20 |
| Runs per app / per viewer per minute | 300 / 60; all guests together 150 (guests also meet the guest write limit) |
| Logs kept per run | 8,000 characters |
| Runs kept | 14 days |

## Managing

- `GET .../published-artifacts/:id/server/status`: has code, available,
  paused (and why), today's runs and errors, whether the newest run failed,
  last error, tools, egress and secrets (managers, not from inside the
  app's frame). The console's one line shows while the newest run fails, the
  code is paused or the deployment can't run it, and opens the app's chat.
- `GET .../published-artifacts/:id/server/runs?limit=&status=&before=`:
  recent runs with logs and errors. For a version whose code uses tools or
  secrets, a manager who can't use each of them (the stored tool data rule)
  gets the runs without logs, errors or the request's path and query.
  A run refused before its code ran keeps the refusal's message; one stopped
  by an internal failure (a database or storage error) records `The app's
  server code could not run`, and the cause goes to the server log.
- Agent tools: `app_server_runs` (status and runs) and `app_server_run`
  (one manual request as the calling manager, with its logs).
- SDK: `getAppServerStatus`, `listAppServerRuns`; in the page,
  `site.server.fetch`.

## Self-hosting

The Helm chart's `appRuntime` runs the gateway on workerd in the cluster and
loads server code in a separate runner pod with no network but the gateway,
no data and no credentials ([self-hosted-app-runtime.md](self-hosted-app-runtime.md)).
The gateway hands each verified run to the runner, which loads it as above
and passes its `HOST` calls back through the gateway's relay route
(`/_og/internal/app-server/<siteId>/host/<versionId>`, served only on the
gateway's cluster-local Service name), which signs them for the API. The
runner answers at once and sends a space each second until the result; the
gateway fails a run whose runner stays silent for 10 seconds. Self-hosted,
the CPU limit is enforced per runner, not per run: code that holds the
runner's one thread past `appRuntime.serverCode.stallSeconds` restarts it and
fails every run in flight there
([how it differs from hosted](self-hosted-app-runtime.md#how-it-differs-from-hosted)).
A deployment without either keeps every other app feature; publishing server
code is refused while the setting is off.
