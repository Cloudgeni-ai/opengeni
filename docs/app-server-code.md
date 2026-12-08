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
server code serves requests from the app's page.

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
  Since a rollback or a duplicate makes its actor the deployer without a
  publish, a run also requires the deployer to be such an admin while the
  version lists secrets (`deployer_cannot_use_secrets`).
- Code that declares `tools` and lists egress hosts could send tool data
  out of the workspace, so it needs the same admin to publish, and its
  deployer must stay one for it to run (`deployer_cannot_send_tool_data_out`).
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

App packages don't carry server code yet: installing one drops it, and the
installer publishes the code again.

## Running a request

1. The page calls `site.server.fetch(path, init)` (the `server.fetch` Site
   operation, `POST .../published-artifacts/current/server`) or a member's
   console calls `POST /v1/workspaces/:ws/published-artifacts/:id/server`.
   The caller must be able to open the app (the same check as app data);
   a Site frame may call only its own app.
2. The API admits the run ([Who pays](#who-pays)): the platform brake is
   released, the app's organization has paid or card-verified standing, and
   in credits mode the workspace's server code allowance isn't used up
   without credits. A refused run doesn't start and isn't recorded.
3. The API starts the run under the rate limits: an `app_server_runs` row
   inserted as `running` (per app 300 a minute, per viewer 60, all guests together 150; a guest's
   runs also count against the guest write limit per visitor and client
   address). It checks the deployer's authority (below), loads the current
   version's manifest, mints a run token bound to the account, workspace,
   app, version, run id and deadline (HMAC keyed from the gateway secret),
   and posts the run to the gateway's signed internal route
   `/_og/internal/app-server/<siteId>/run`, without the code.
4. The gateway keeps the code of runs that carried it (16 MB, least recently
   used first out), keyed by app, version and digest. For a run whose code it
   doesn't hold it runs nothing and answers 409 `code_required`; the API then
   reads the version's files (checking each SHA-256) and posts the run again
   with them. A gateway that predates this answers a run without code with
   400; the API posts it again with the code and, for 5 minutes, sends the
   code with every run.
5. The gateway loads the code with the Worker Loader, keyed by app, version
   and digest. The isolate has `globalOutbound: null` (no network), a CPU
   limit and a wall-clock deadline. Its only binding is `HOST`, a loopback
   entrypoint pinned to that app and version. (A Worker Loader entry whose
   load failed stays failed, which is why the gateway asks the API for code
   instead of asking the loader for code it doesn't have.)
6. Inside, a setup module (evaluated before the app's modules) routes
   `console` and the global `fetch` to the request being served; a wrapper
   builds `env` for the request (`viewer`, `app`, `trigger`, `runId`,
   `tools`, `data`, `fetch`) and answers with the logs so far at the
   deadline. These in-isolate limits are advisory, since the app's code runs
   in the same isolate: the gateway and the API read the result bounded.
7. Each call goes through `HOST` to the API's
   `POST /app-server/<siteId>/<versionId>/host` on the sites apex, with the
   run token. The API checks the token matches the app and version, counts
   the call on the live run (refusing it once the run has ended or made 50
   calls), checks the version is still current and the deployer's authority
   (kept for the run on the API process that started it), then runs the call.
8. The API finishes the run's row (status, HTTP status, duration, error,
   logs), meters it ([Who pays](#who-pays)) and returns the response to the
   page. `Set-Cookie` and hop-by-hop headers are dropped.

The viewer the code sees (`env.viewer`) is who called: `user:<subject>` for a
signed-in person or `guest:<visitor>` for a public visitor, with their kind
(`member`, `invited`, `user`, `guest`). Only their identity reaches the code;
their credentials never do.

## Who pays

Server code runs on the operator's compute and its fetches leave from the
API, so every run is admitted and metered per workspace, guests' runs
included:

- **Admission** (`apps/api/src/app-server/admission.ts`): the app's
  organization needs the paid or card-verified standing sandbox compute
  uses. An organization outside the unpaid bounds (a paid plan, bought
  credit or a past payment, or any organization on a deployment without
  subscription plans) runs it; an unpaid one (Free, or not yet enrolled)
  runs it once it has a verified card, whether or not the sandbox card gate
  is on; a restricted one never does. Otherwise the run is refused with 402
  `payment_required` (`details.reason` `standing_required` or
  `organization_restricted`) before it starts. Each API process trusts an
  answer for 30 seconds (10 seconds for a refusal, so a card just added
  counts soon); a failed read refuses with a retryable 503. On a deployment
  with subscription plans but without Stripe card verification, unpaid
  organizations can't run server code.
- **Metering**: three [Site platform meters](published-sites.md#platform-usage)
  count each run: `server_run_ms` (the run's wall-clock time, an upper
  bound on its CPU time, which Dynamic Workers don't report per request),
  `server_host_calls` (its calls back to Opengeni, refused ones included)
  and `server_outbound_bytes` (what its fetches sent and received). The run
  is metered once, when it ends; a fetch still running then is metered when
  it finishes.
- **Allowance and brake**: in credits mode a workspace past one of these
  allowances without spendable credits (or with overage off) gets 402
  `payment_required` (`details.reason` `app_usage_exhausted`, with the
  `meter`) for new runs, and while the Opengeni-wide platform brake is
  engaged new runs get 503 (`details.reason` `platform_brake`).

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

### Data from shared accounts

Each collection and the app's SQL database declare who they are for, their
`audience`, in the app's schema (`app_data_define_collection`, the collection
definition route, `app_sql_enable`, and app packages):

- `app` (the default): everyone the app reaches, by its sharing setting and
  the collection's access mode and guest access.
- `members`: only signed-in, live members of the app's workspace, whatever
  the sharing setting or guest access say.

Data from the workspace's shared accounts is written only into `members`
targets. A shared app sync (into a collection or the SQL database) and server
code with tools or secrets are refused with `audience_too_broad` when their
target is `app`. The check runs at write time, in the write's own transaction:
for collections under the same row lock that changes the definition, for the
SQL database under its row lock, so no write lands between a check and an
audience change. Saving a shared sync into an `app` target is refused too.

A `members` target can be widened to `app` only while it holds no data (no
records, or no rows in any table), refused with `audience_locked` otherwise;
reset the data first. Narrowing to `members` works at any time.

Every read of a `members` target needs a signed-in, live member of the
workspace: Site Data query, get and export, Site SQL queries, statements and
export, the published app's agent tools, and server code's own reads, which
are checked against the run's verified viewer. Writes need the same reader,
since they answer with the stored records. Guests, invited people and other
users get `members_audience`. The app's own automation (its syncs and webhook
deliveries) reads as the system. App packages leave `members` collections and
a `members` database out of their demo data. The publication readiness check
shows managers one line per `members` collection or database
(`site_data_members_only`). Run output (logs, errors) of code with tools or
secrets is held the same way: a live member, who may use secrets when the
code lists them.

What this guarantees, and what it doesn't:

- Shared-account data never reaches guests, invited people or other users
  through Opengeni's data reads, whatever the app's sharing.
- Any live member reads a `members` target. The earlier per-connector rule
  (the reader needed an account of the same connector) is gone: membership
  of the workspace is the boundary, as for the workspace's other shared
  resources.
- A member's own page or agent can still copy what it reads into an `app`
  target; that is their choice, like copying it anywhere else.
- Shared syncs still run on their owner's own grant, as before.

App webhooks store payloads that outside services push in, not
shared-account data, so their targets need no audience.

Rollout: migration 1896 sets `members` on every collection and database the
previous release had marked in `site_tool_data_sources`, and on every live
shared sync's target, so data stored before keeps its protection. During a
rolling deploy, a trigger turns any mark an older API pod still writes into
`members`, and newer pods record a mark for each shared-account write, so the
older pods restrict it too. A later release removes the marks tables.

- **Tools** (`env.tools.call`): only tools the server bundle lists in
  `tools` (separate from the page's `requestedTools`, which run as the
  viewer), routed to a connector account shared with the workspace. A
  personal account route is redirected to the shared one; without a shared
  account the call fails with `shared_account_required`. A server without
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
