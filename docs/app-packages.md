# App packages

An app (a Site) can be exported as one package file and installed into another
workspace as a new app. The installed app is a working copy: same version,
same data definitions, empty data (or the author's demo data). Installing
again makes another copy; [upgrading](#upgrade) an app from a newer package
keeps the app and its data and applies only what changed.

Code: `packages/contracts/src/app-package.ts` (format and lenient parser),
`apps/api/src/app-packages/` (export, install, `upgrade.ts`, `skills.ts`,
`automations.ts`, `status.ts`, `exports.ts` for export file cleanup,
`server.ts` for server code, and the syncs hook), `apps/api/src/routes/app-packages.ts`,
`apps/api/src/mcp/app-package-tools.ts`, `packages/db/src/app-package-installs.ts`,
`packages/react/src/app/routes/apps.tsx` (the Apps page) and
`packages/react/src/app/components/artifacts/app-package.tsx` (dialogs).

## Format (version 1)

One JSON file, named `<title>.opengeni-app.json`:

| Field | Contents |
| --- | --- |
| `format`, `version` | `"opengeni.app-package"`, `1` |
| `packageId` | The app's id across its packages (see [Provenance](#provenance)) |
| `packageVersion` | Optional version label, numbers only (`1.2.0`); compared number by number to offer [updates](#updates-and-going-back) |
| `exportedAt` | ISO time of the export |
| `app` | `title`, `description`, `avatar` (the app's icon, when it has one; an upgrade keeps the icon the app has), `html` of the current version, its retained editable `source` when it has one, a [multi-file](published-sites.md) build's `assets` (`{ files: [{ path, base64 }] }`, the same shape as an asset upload), and its [server code](#server-code) as `server` |
| `tools` | The tools the version requests ([requested tools](published-sites.md)), as connector-level entries: the author's account routes become their connector (`connectorToolIdentities` in `apps/api/src/site-tool-routing.ts`) |
| `data.collections` | Site Data collection definitions (name, access mode, schema, `audience`), no records |
| `sql.audience` | Who the app's database is for (`app` or `members`; see [Who data is for](#who-data-is-for)) |
| `sql.migrations` | Site SQL migrations in applied order (`name`, `sql`) |
| `sql.queries` | Site SQL named queries (`name`, `sql`, access, parameters) |
| `syncs` | Data sync definitions, as plain objects (see [Syncs](#syncs)) |
| `skills` | [Skills](#skills) the app comes with: each `{ files: [{ path, content }] }`, a SKILL.md folder; name and description come from its SKILL.md. At most 10 |
| `automations` | [Automations](#automations) it comes with: each `{ name, prompt, schedule }`. At most 5 |
| `sidebar` | The app's links in the workspace's default [sidebar](sidebar-layout.md): each link's `path` and `label`, and the `group` label it sits in. Absent when it has none |
| `demoData` | Only when the author asked: `records` of shared collections (`shared`, `shared_read`), `sqlRows` per table and `files` (the app's shared Site files, see [Files](#files-and-blob-values)). Per-person (`per_viewer`) and submission (`append_only`) collections, and private files, belong to the people who wrote them and are listed in `notExported` |

Limits: 24 MiB per package; demo data at most 1,000 records per collection,
5,000 rows per table, 200 files and 8 MiB in total (files count with their
base64 size); 50 syncs; 10 sidebar links. Parts over a limit are left
out and listed in the export's `notExported`, not a failed export.

Every addition since the first release is optional (`packageId`,
`packageVersion`, `skills`, `automations`, `app.assets`, `app.server`,
`demoData.files`, blob values), so older version 1 packages stay readable and
the version stays 1.

Install validates leniently: unknown fields are ignored, a newer `version` is
read as far as version 1 goes, and an invalid collection, migration, query,
sync or record is skipped and reported. Only a file that isn't a package at all
(wrong `format`, or no app HTML) is refused, and so is a package whose asset
files are invalid: its HTML loads them, so the copy would be broken. An
invalid `packageId` is ignored.

Asset files count toward the 24 MiB package limit with their base64 size,
before demo data; export checks this from the version's manifest before it
reads any file, and refuses an app whose files don't fit with 413. Install
and upgrade refuse a package over the same 24 MiB, so every installed copy
can be exported again.

## Export

`POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/package`
(`artifacts:read` and manager of the app, the same check as reading its data
definitions). Body `{ demoData?: true | { collections?, tables?, files? } }`;
without `demoData` the package carries no data, and `true` includes every
shared collection, table and shared file. Returns `{ package, filename, notExported }`.

### Files and blob values

- **Files.** Demo data carries the app's shared Site files (`site.files` with
  `scope: "shared"`), oldest first while they fit the demo budget, as
  `{ id, name, contentType, base64 }`. Private (per-person) files are never
  exported; their count is listed in `notExported`. Install uploads them as
  shared files only into an app with no files yet (so a replay loads nothing
  twice), gives each a new id, and rewrites demo record and row values that
  are exactly an old file id to the new id.
- **Blob values.** A SQL blob in a demo row is the tagged value
  `{ "$base64": "…" }`, the same tag Site SQL JSON exports use. Install loads
  tables with blob values through SQL `INSERT` statements with `X'…'`
  literals, in calls under the import size limit; a row the import refuses is
  reported in `notInstalled`.
- **Generated columns.** Demo rows leave them out; the installed app's database
  computes them again.

## Install

`POST /v1/workspaces/:workspaceId/app-packages/install` (`artifacts:publish`,
like creating an app). Body `{ package, title?, visibility?, demoData?, idempotencyKey }`.
Returns 201 with `{ app, packageId, replayed, installed, notInstalled }`, or 200 with
`replayed: true` when the same key installed it before.

Steps, each reported rather than failing the install:

1. Store the asset files (content-addressed, like an upload; a bad file
   refuses the install before anything exists), then create the app from the
   package's version, with the person as owner. The copy's files get their
   own token. Record the package's `packageId` on the app.
2. Define the collections.
3. If the package has migrations, queries or demo rows and Site SQL is available: turn
   the database on with the package's audience, apply the migrations in order
   (an existing migration name is skipped; the first failure stops the rest),
   then define the queries. Otherwise every SQL part is listed in
   `notInstalled`. An audience alone creates no database.
4. Create the syncs, paused, through the syncs hook.
5. Add the sidebar links for the new app: to the workspace default when the
   installer is a workspace admin and the app is shared with the workspace,
   otherwise to their own sidebar. A link
   goes into the group of the same label when there is one, else into a new
   group. Nothing is added when the app already has a link (a replay).
6. Add its [Skills](#skills) and [automations](#automations), and record the
   install (`app_package_installs`: package version, the app version it
   wrote, linked Skills and automations).
7. Load demo data (default on when the package has some; `demoData: false`
   declines), only into empty collections and tables.

The idempotency key, together with the package's content, makes the app
creation replay: the same key with a different package installs a different
app and never changes the first. The later steps are
idempotent themselves (upserts, skipped existing migrations, demo data only
into empty targets), so a retried install completes a partial one.

The installed app asks each viewer to connect its tools with their own
accounts; nothing from the author's connections is packaged.

## Upgrade

`POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/package/upgrade`
(`artifacts:publish` and manager of the app). Body
`{ package | previous: <saved state id> | true | skipPrevious: <saved state id>, dryRun?, allowDestructive?, idempotencyKey? }`
(exactly one of `package`, `previous` and `skipPrevious`; see [Updates and going
back](#updates-and-going-back)). Returns 200 with
`{ app, dryRun, applied, plan, upgraded, notUpgraded }`. Code:
`apps/api/src/app-packages/upgrade.ts`.

A dry run returns only the plan. Applying needs an `idempotencyKey` and
publishes the package's version as a new version of the same app through the
ordinary publish path (the same scans and checks as any publish; the app's
title, sharing and publication stay), and runs only what is new. The plan:

| Part | Lists |
| --- | --- |
| `version` | Whether the HTML, source, tools, asset files or server code differ (`changed` when any does) |
| `package` | `id` (the package's `packageId`) and `current` (the one the app came from), null when unknown |
| `tools` | Tools `added` and `removed`, compared as connector-level entries |
| `collections` | `added`, `changed`, `unchanged`, and `kept`: the app's collections the package doesn't have |
| `migrations` | `applied` (same name and SQL), `new`, `conflicting` (a known name with different SQL) |
| `queries` | `added`, `changed`, `removed` (named queries hold no data), `unchanged` |
| `syncs` | `added`, `changed`, `unchanged`, `kept`, by name |
| `destructive` | Changes that could hide or delete existing data |
| `conflicts` | What stops the upgrade |
| `problems` | Parts that won't apply, and why |

Rules:

- **Another app's package** (its `packageId` differs from the app's) is
  listed in `destructive` and needs `allowDestructive`, like other risky
  changes; the 409 names it. After an applied upgrade the app comes from the
  package.
- **Asset files are checked first.** An invalid file is a conflict in the
  plan (a dry run shows it), so nothing runs.
- **Nothing is deleted.** Collections and syncs missing from the package are
  kept and listed. Records, rows and files stay.
- **Destructive changes need `allowDestructive: true`.** New migrations whose
  SQL could delete, overwrite or rename data (`DROP` of a table or column,
  `ALTER … DROP` or `RENAME`, `DELETE`, `UPDATE`, `REPLACE`, `TRUNCATE`;
  `siteSqlDestructiveChanges` in `packages/contracts/src/site-sql.ts`),
  changes to what guests of a public app can do, and limiting a collection or
  the database to workspace members ([Who data is for](#who-data-is-for)). Without it the request is
  refused with 409 and the plan in `error.details.plan`, before anything runs.
- **Conflicts stop it.** A known migration name with different SQL, a change
  of who can read and write a collection that has records (Site Data allows
  that only while it is empty), an archived app, or database changes where
  Site SQL isn't available (a change of the database's audience counts), or
  opening a members-only collection or database that holds data. The request
  is refused with 409 and nothing is applied, even with `allowDestructive`.
- **Order.** The app is saved to go back to when the upgrade changes
  anything (not when going back). Then the database's audience, before any other write (when it fails,
  nothing else runs), new and changed collections, then the database (turned
  on only when new migrations or queries need it; new migrations in order,
  stopping at the first failure, which also skips the queries and the new
  version), new and changed queries, the new version, removed queries, then
  syncs.
- **Retries.** The same key publishes the version once, and every step skips
  what is already done, so retrying completes a partial upgrade. A retry plans
  against the upgraded app, so its `upgraded` lists only what was still left.
- **Syncs** go through the syncs hook (`planUpgrade`, `applyUpgrade`), compared
  by name as stable JSON. New ones are added paused, owned by the upgrader;
  changed ones are saved with only the settings that differ, so each keeps its
  owner, status and event triggers, and the usual rule clears personal
  opt-ins when the tool, arguments, collection or mode change. Saving a sync
  makes the saver its owner, so a changed sync someone else owns stays as it
  is and is listed in `problems`. Both need `scheduled_tasks:manage`.
- **Agents** may only declare tools their chat has: added tools it lacks are
  left out and reported; when it lacks a tool the app already uses, the
  upgrade is refused (upgrade from the console instead).

## Who data is for

Each collection and the app's database carry an `audience`: `app` (everyone
the app reaches) or `members` (only signed-in workspace members); see [Data
from shared accounts](app-server-code.md#data-from-shared-accounts). Export
writes each audience that was set; a target whose audience was never set
(read as `app`) is exported without one, so installing it infers as below.
Code: `apps/api/src/app-packages/audience.ts` and
`sql-audience.ts`.

- **Packages from before audiences** state none. Their shared-account data was
  kept to members who may use its connector by stored marks, whatever the
  target said, so install and upgrade make each target the package fills with
  such data `members`: the target of a shared sync of a connected tool, and the
  target of a sync of server code with tools or vault secrets. Syncs are read
  as install reads them (`readAppSyncDefinition`: shared mode by default, a
  table target's collection), and a sync that can't be read limits nothing,
  since it isn't installed. Collections the code writes directly, such as a
  guest form it never writes, keep none set (read as `app`): the code's first
  write makes the one it writes `members`. An audience the package states is
  set as stated, so a stated `app` is an explicit choice that a shared sync
  can't fill (such a sync is listed in `notInstalled`).
- **One plan.** Install, an upgrade's dry run and its apply follow the same
  plan, so what a dry run shows is what runs.
- **An audience is a setting, never a reason to have a database.** A package
  without migrations or queries creates no database, and a database that is
  turned off stays off; its audience is set on the row that exists. A
  database the package's migrations or queries create gets the package's
  audience in the same change that turns it on.
- **Narrowing** (to `members`) hides records or rows from people who see
  them now: in an upgrade it is destructive and needs `allowDestructive`, and
  the app is saved to go back to first. It needs no database gateway, but
  an upgrade still stops (409) where app databases aren't offered.
- **Widening** (to `app`) works only while the target is empty. With records
  or rows, or a database that can't be checked, an upgrade stops before
  anything is written (a conflict); an empty target widens as a plain change.
- **Stating `app`** for a target never set opens nothing, but a shared sync
  can no longer fill it, so it is a change like any other: listed in the plan
  (`plan.sqlAudience` with `current: null` for the database), and the app is
  saved to go back to first.
- **Going back** (`previous`) restores the audiences the saved state set,
  except that a members-only target that holds data stays members-only,
  listed in `problems`, so going back restores the rest and opens nothing.
  A saved state that set none (from before audiences, or before one was
  chosen) can't restore "never set": going back keeps the choice made since,
  in either direction, and says so in `problems`. When that leaves nothing to
  restore from a saved state, the dialog says so and offers **Move past it**,
  an explicit step (`skipPrevious`, below) that only marks that saved state
  so going back again reaches the one before; a package or update the app
  already matches has nothing to do.
- **Order.** The database's audience goes before every other write, and
  where app databases aren't offered a change of it stops the upgrade (409)
  before anything runs.

## Server code

A package carries the version's [server code](app-server-code.md) as
`app.server`, in the shape of a server upload: `{ main, files: [{ path,
content }], tools?, egress?, secrets?, toolResults }`. `secrets` are vault
references (the names of vault items), never their values; the code never
holds one (publishing refuses it). Code: `apps/api/src/app-packages/server.ts`.

- **Export** writes it when the version has code. It counts toward the 24 MiB
  limit (the code is at most 1 MiB). Code that can't be read (a missing or
  changed module, or a storage read that fails) is left out and listed in
  `notExported`; the rest of the app still exports. A tool the code names by
  an account route (`account-<hex>`, one workspace's own connection) gets
  the connector behind that route declared beside it, so another workspace
  routes the code's unchanged call to its own shared account of that
  connector. A route whose connection the exporter can't see, or whose tool
  name the code also declares for another connector, is never paired by
  name: it is listed in `notExported`, and dropped from the bundle's tools
  when the destination would otherwise route it to that other connector.
  The connector behind a route of the workspace an app was installed from
  is the one its version's `accountRoutes` names (below), so an app
  installed from another workspace exports again with the same code and
  tools, and the next workspace routes it the same way (A to B to C).
- **Install** keeps the code and its declared tools exactly as the package
  has them; the code is never rewritten. A declared account route that
  isn't one of the installer's accounts here (one from the workspace the
  package came from) is bound to the one connector the code declares the
  same tool for (`appServerAccountRouteBindings` in
  `apps/api/src/app-server/`), and the binding is stored on the
  version's server manifest as `accountRoutes` (`{ "account-<hex>":
  "<connector>" }`; the digest still covers only the code). Runs route the
  route's calls through that connector's shared account
  (`routeAppServerTool`, also when the code builds the tool name at run
  time), and export uses it to name the connector. A route the installer
  has runs as itself; one whose tools don't pair with one connector gets no
  binding and the check reports it, including a route whose tools would each
  pair with a different connector (the code is refused rather than installed
  with each tool paired on its own, which an export couldn't name). A
  package can't supply `accountRoutes`: they are derived here, and a
  bundle's other fields are ignored. Versions published from an upload carry
  no binding and keep pairing by name; one that keeps a version's code (a
  page-only publish) keeps its binding.
  It then publishes the code with the new app after the same checks as a
  publish (`requireAppServerPublishable`), as the installer: the installer
  is a live workspace member (each run acts with the authority of the
  person who published it, so a workspace API key, or an agent turn without
  a person, installs the app without its code, tools or not), the
  deployment runs server code, the tools exist here, and vault secrets, or tools with
  outside hosts, need a workspace integration admin whose secrets resolve
  here; every tool must route here, including one named by an account route
  and one whose connector has no shared account here (an ordinary publish
  lets a route the publisher can't see go ahead). When a check fails the
  app installs without its code and `notInstalled` lists `{ part: "version",
  name: "server" }` with the reason (`app_server_unavailable` when the
  deployment can't run server code). A check that couldn't run (the vault
  didn't answer or is rate limited, or the installer's tools couldn't be
  read) fails the install with a retryable 503 instead.
  `installed.server` says whether the installed version has code: a replay
  with the same idempotency key reports what the first attempt installed,
  and once that attempt has created the app it runs no checks (so a vault or
  tool outage doesn't stop it).
  Install again where it can run, or publish the code to the app.
- **Upgrade** compares it with the app's code (by digest and
  `toolResults`, without reading anything else) as `plan.version.server`,
  and publishes changed code, with the account routes bound as an install
  binds them, with the new version. Unchanged code keeps the bindings
  checked when it was installed, so a retry of an upgrade that already
  published the code finds it unchanged and completes its remaining steps
  even while the tools can't be read. Changed code that fails a check is a
  conflict when the app has code, so nothing runs; an app without code (say an install left it
  out where server code can't run) upgrades without it, with the reason in
  `plan.problems`, as an install would. Unchanged code needs no check. A
  package without `app.server` (older ones, and apps without code) keeps the
  app's code; `{ "files": [] }` removes it. Only an absent field keeps it:
  `"server": null`, like any other value that isn't a bundle, is invalid.
  Going back restores the saved version's code, or removes code added since,
  and checks it against that version's own `accountRoutes` (deriving only
  routes they don't bind), so a route stays on the connector it ran on even
  where deriving it again would now be ambiguous. Code the same as the app's
  is compared with those bindings too, and published again when they differ.
  Saved code that fails its check is a conflict even when the app has no code
  now, so going back never restores the page without its code, and the saved
  state stays to go back to later.
- An invalid bundle (including files over the 1 MiB combined limit) is left
  out and reported, and the app installs; an upgrade stops with a conflict
  instead, even of an app without code, since it isn't an older package
  without code. Fields the bundle has that this Opengeni doesn't know are
  ignored. The API parses the bundle (`parseAppPackageWithServer`); the
  shared lenient `parseAppPackage`, which the browser also runs, leaves it out.

## Provenance

`workspace_artifacts.package_id` (migration 1548) records the package an app
was installed or last upgraded from. Export writes it as `packageId`; an app
made here exports, and is compared by, a fixed id derived from its own id (a
version 8 UUID), so every export of one app, and of every copy installed from
it, carries the same id. Upgrade compares it (see the rule above); packages
without one aren't checked. The id is a claim the package makes, not a
signature: it guards against mistakes, not a crafted package. A duplicated
app starts without one. A copy installed before migration 1548 has no
recorded id, so its next upgrade asks once to confirm; the upgrade then
records the package's id. The ids are in the install and upgrade responses;
in the console, another app's package shows as a note to confirm.

## Syncs

Packages carry syncs ([App data sync](app-sync.md)) as plain definitions.
`apps/api/src/app-packages/syncs.ts` holds the hook, and
`apps/api/src/app-sync/package-hooks.ts` plugs data sync into it at API
startup:

- Export lists the app's syncs: name, collection, shared or personal, tool,
  fixed arguments, key, kept fields, schedule and event triggers.
- Install needs `scheduled_tasks:manage` (like managing syncs); without it
  each sync is listed in `notInstalled`.
- Install creates each one on the new app **paused**, owned by the installer,
  who confirms the account it runs on by turning it on. Event triggers name
  sources in the exporting workspace, so an installed sync keeps only its
  schedule; add triggers after install. A replayed install finds syncs the
  app already has by name instead of creating them twice. A definition the
  deployment can't read, or one that fails to save, is listed in
  `notInstalled`.

## Agent tools

- `app_export { appId, demoData? }` (`artifacts:read`): stores the package and
  returns a short-lived download link, its filename and a summary of contents.
- `app_upgrade { appId, fileId | package | previous, dryRun?, allowDestructive?, idempotencyKey }`
  (`artifacts:publish`; `files:read` to read `fileId`): plans and applies an
  [upgrade](#upgrade), or with `previous: true` [goes back](#updates-and-going-back). Agents dry-run first, tell the person the plan, and pass
  `allowDestructive` only with their explicit agreement.
- `app_install { fileId | package, title?, visibility?, demoData?, idempotencyKey }`
  (`artifacts:publish`; `files:read` to read `fileId`): installs and returns
  the app with an `[Open app](artifact:…)` reference and `notInstalled`.
  An agent can only declare tools its chat has (directly, or through its own
  account for the tool's connector); each other packaged tool is left out and
  reported by name. Installing from the Apps page keeps them all.

## Skills

A package can carry Skills: the instructions that tell agents how to use the
app (what goes in it, when to update it). They use the workspace's ordinary
Skills (`saveSkill`), not a separate store.

- **Install** adds each one as a workspace Skill (its `stableKey` is the
  Skill's name) and links it to the app in `app_package_installs.skills`
  (`skillId`, `name`, and the `revisionId` the package wrote, or
  `pendingRevisionId` while it waits for review). Copies of one package share
  their Skills: installing another copy links the shared Skill as it is here
  and only an upgrade, after its plan,
  replaces it. A different Skill with the same name already here stays as it
  is and is reported. Writing workspace Skills needs the same permission as
  the Skills page (`documents:manage`); without it the app installs and each
  Skill is listed in `notInstalled`. Skills are written as the caller: a
  person, a key (as a service) or an agent, under the workspace's Agent
  learning setting (Review first leaves them pending).
- **Upgrade** plans them like the rest (`plan.skills`: `added`, `changed`,
  `unchanged`, and `kept`, Skills the app came with that the package no
  longer has, which stay) and writes only changed ones.
- **Export** writes the linked Skills' current files, so an edited Skill
  travels with the app.
- **Archiving or deleting the app keeps its Skills.** They are ordinary
  workspace Skills; while the app is archived they show "From app <title>"
  on the Skills page (deleting the app drops the link and the label). Remove
  one there when it's no longer wanted.

## Automations

A package can carry automations (scheduled agent runs): `name`, `prompt` and
an automation `schedule`. Install adds each one **switched off**, owned by
the installer; `{{appId}}` in the prompt becomes the new app's id (and back
on export). Adding them needs `scheduled_tasks:manage`, otherwise each is
listed in `notInstalled`. Upgrades add new ones (also off) and keep the
app's existing ones as they are (`plan.automations`: `added`, `kept`). They
are matched by the name they came with, so renaming one here doesn't add it
again. Archiving the app leaves its automations as they are; switch them off
on the Automations page if they shouldn't run.

## Updates and going back

`GET /v1/workspaces/:workspaceId/app-packages/status` (`artifacts:read`;
SDK `listAppPackageStatus`) lists the installed apps the caller can see
(also ones installed before installs were recorded, which show no version
until their first update), each
with its `packageVersion`, `archived`, `customized`, its Skills (each with
`modified`), its automations, `previous` (a saved earlier state) and `update`
(a ready-made app with the same `packageId` and a later `packageVersion`).

- **Customized**: the app's current version isn't the one the package wrote,
  or a linked Skill's live revision is neither the one the package wrote nor
  one it saved for review. Apps stay editable (no lock), but a customized app
  is forked for good: an update could break or drop the fields its changes
  rely on. It shows **Customized** ("Customized apps don't get updates."),
  never **Update available** or **Restore previous version** (`update` and
  `previous` are null), and the API refuses its package upgrades and going
  back with 409 (`details.reason: "customized"`), for the console, the API
  and `app_upgrade` alike. Undoing the changes doesn't bring updates back:
  any change publishes a new version. A newer ready-made version shows under
  Ready-made again, to add as a separate app. A Skill shared by copies of one
  package is workspace state: editing it customizes every copy.
- **Update**: the Apps page shows **Update available**; it opens the
  ordinary upgrade with the ready-made app's package, dry run first.
- **Going back**: before applying an upgrade that changes something, the API
  saves the app as it is in `app_package_snapshots`, keeping the last 3 per
  app: the app version it was at (its files stay in the app's version
  history) and its definitions and Skills as a package without those files.
  `previous` upgrades the app from one the same way (plan first): its id
  (`status.previous.id`, so the plan and a retry apply the same one) or
  `true` for the latest. Once applied it is marked gone back to, with the
  request's key, so going back again reaches the one before and a retry of
  the same request (same `idempotencyKey`) applies the same one once. With
  none it answers 409. Data is never rolled back: migrations already run
  stay, and so do Skills and automations added since. A saved state without
  a package version takes the app's away; the plan's `packageVersion` shows
  it (the dialog: "Version 1.0.0 → without a number"), while a package
  without one keeps the app's.
- **Moving past** a saved state (`skipPrevious: <saved state id>` instead of
  `previous`, with an `idempotencyKey`): the API plans going back to it again
  and, only when that would change nothing now (no change, conflict or
  destructive entry), marks it gone back to by this request. It applies
  nothing: no version, files, package version or data. When it would change
  something, for example because the app changed since the dialog planned
  it, it answers 409 with the plan and marks nothing. Every attempt plans
  again: a retry with the same key succeeds while going back still changes
  nothing, and answers 409 once the app has changed so that it would; one
  another request already went back to or moved past answers 409. The
  dialog offers **Move past it** only for such a plan: one with a conflict
  keeps Restore disabled, and one with a destructive entry (such as another
  app's package) is an ordinary Restore behind its confirmation. Older
  servers refuse the field (422).

## Console

The rail's **Apps** page lists the apps here, with their version and
**Customized** or **Update available**, and below them the ready-made apps not
added yet. Header actions: **New app**, and a ⋯ menu with **Install from file**
(for people who can publish). Nothing installs on a click: choosing a ready-made app or a
file opens one page or dialog first. A ready-made app opens its Enable page
(`/workspaces/<id>/enable?app=<key>`, docs/agents.md#enable), the one place it
is added, also from the first-run sidebar: the app's
description and a [preview](#preview), what it adds (the app, each Skill with
its one line, automations added off), demo data when the package has some,
and **Turn on**, which installs it with `installAppPackage` under the
ready-made key. When an active app from the same package is already here,
the page shows it as on with **Open app** instead of adding another. A
ready-made app keeps one tile hue, seeded from its package id, in
Ready-made, on Enable and once added. A host that embeds the Apps page without Enable (no
`onChooseReadyMade`) gets the install dialog instead. A file opens the install
dialog: installing adds the app and its Skills for agents, names each Skill,
lists automations (added off), offers demo data, and has one **Install**
button. The new app opens.

An app's "…" menu on the Apps page has **Update to x** and **Restore previous
version** when they apply; its settings' More has **Export**, **Upgrade**
(from a package file) and **Previous version**. Each shows the plan first.
Destructive changes need an explicit confirm; conflicts can't be upgraded.

Apps aren't listed on Artifacts; links to its old Apps tab
(`/artifacts?kind=site`) open the Apps page.

## Export file cleanup

`app_export` stores each package file in object storage for the agent to
download. Before storing it, the API records it in `app_package_exports`
(migration 1542) with an expiry of 24 hours. An API pump
(`startAppPackageExportSweepPump` in `apps/api/src/app-packages/exports.ts`,
every 60 seconds on each replica) finds expired rows, claims each one under
its workspace's row-level security, deletes the object, then the row. A
failed delete keeps the row with its error and retries later with backoff
(from a minute, doubling, up to a day). Deleting a workspace deletes its
recorded export objects.

## Ready-made apps

`GET /v1/workspaces/:workspaceId/app-templates` (`artifacts:read`; SDK
`listAppTemplates`) lists ready-made apps: content files in
`packages/core/src/app-templates/*.app.json` (schema `AppTemplate`: `key`,
`name`, `description`, `team`, a `package` and `preview` sample records). A file that isn't a valid
package, or whose package has problems, is skipped. One ships: Work summary
(generic issue, incident, feedback and decision logs were removed; copies
already added stay as ordinary apps and get no more updates). Each has a fixed
`packageId` and a `packageVersion`; raising the version
in the file offers the update to every app installed from it. Each keeps its
records in Site Data, so it works right after it is added. **Work summary** comes with a
`work-summary` Skill (what agents add and how) and a weekday "Update the work
summary" automation, added off. The Apps page lists them under **Ready-made**, above **Your apps** and under the search bar (which filters both); it installs one
through the ordinary install above, keyed `ready-made:<key>`. Install keys belong to the person and the package, so the
same person adding the same template version again gets the app they added
(an archived one is added fresh); a teammate, or a newer template version,
adds a separate copy with its own data. Then the app opens, and asks to
connect any tool it uses.
Ready-made apps built on a connected tool (a Linear or GitHub board) come
later, with app server code.

### Preview

Before installing, Enable (or the dialog) shows the ready-made app's own page running on
its template's `preview.records` (sample records per collection; `{{today}}`
or `{{today-N}}` in a string is that day's date). It runs in the usual
sandboxed app frame, drawn scaled down and inert (no clicks or focus), with a
read-only in-memory Site Data (`packages/react/src/app/lib/app-template-preview.ts`):
reads list the sample, every write and tool call is refused, and nothing
reaches the server. The sample records are not demo data: installing never
adds them.

## Self-hosting

- Site SQL needs the Cloudflare Sites gateway. Without it, exports have no SQL
  demo rows and installs skip migrations and queries, reported in `notInstalled`.
- Server code needs [its runtime](app-server-code.md#setup). Without it,
  installs skip the code and report it in `notInstalled`.
- `app_export` needs object storage to hand the file to the agent; the API
  sweeps those files after 24 hours. The HTTP export returns the package
  directly. Upgrades need object storage to read the app's current version.
- Not packaged anywhere: private files, records and files past the demo
  limits, publication settings, sharing and tool allowances. Upgrades never
  change these.
- An app installed before migration 1669 has no install record: it is
  listed with no version or Customized, and a ready-made one offers its update.
- A shared Skill's update saved for review (Review first) is linked as
  pending on every copy that shares it, so approving it customizes none.
