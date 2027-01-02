# Expand/contract migrations

Rolling is the default deployment mode for an Opengeni migration. Write
`-- deployment-mode: rolling` on line 1 and shape the change so the previous
release keeps working against the new schema. Use
`-- deployment-mode: maintenance` only when no expand/contract sequence works,
and say why in the file.

## Immutable migration files

Published migration files remain byte-for-byte immutable: the
`migration-immutability` guard (`scripts/check-migration-immutability.ts`)
fails any change to an existing file under `packages/db/drizzle/` other than
adding a new one. Fix a shipped migration with a new forward migration.

### Superseded migrations

A forward migration comes too late when the defect is in what the shipped file
itself does on a database that has not applied it yet, such as a long lock. For
that case `SUPERSEDED_MIGRATIONS` in `packages/db/src/migrate.ts` maps the
shipped file to a later shipped replacement. When the superseded file is
pending and its replacement ships in the same directory, the runner (and
`planMigrations`) uses the replacement's body in its place, at its position,
and records it under the superseded name; the replacement then runs again at
its own position. A directory without the replacement, such as an older
release's package, still runs the original.

The replacement must therefore:

- reproduce the superseded file's schema, so files between the two find what
  they expect, and be idempotent, so its second run changes nothing;
- leave a database that applied the original and one that ran the replacement
  in its place in the same end state, with the data work done by later files
  that are safe on both (normally a batched backfill and a separate check);
- be tested on both paths, including an interrupted backfill.

Use it only for a shipped file whose own body is the problem; everything else
is a forward migration. `2088_app_data_audience_and_server_grants.sql`
(replaced by `2092_app_data_audience_schema.sql`, backfilled by 2100 and checked
by 2101) is the first entry.

## Why rolling is the default

Rolling migrations can run while the previous release's API, control workers
and turn workers serve traffic. The legacy deployment runs all pending work in
one job, parking the fleet if any migration needs maintenance. On 2026-10-15
one release carried 135 migrations as a single maintenance batch and production
was down for 1 h 47 min. Phase-aware orchestration can instead keep only the
necessary middle span parked (the runner itself never parks or restores pods).

A rolling migration therefore has one rule: **every binary from the previous
release must keep reading, writing and passing readiness after it commits.**

## Release phases

Most authors need no new annotations: posture-inert rolling migrations run before parking,
and non-unique concurrent indexes run after traffic returns, subject to file
order. The runner never skips dependencies by moving files across each other.
From the database's currently pending files, in file order, it partitions:

1. **post**: the maximal suffix of post-release-eligible migrations.
2. **pre**: the longest prefix of the rest that is both rolling and
   posture-inert, stopping at the first other file.
3. **maintenance**: everything between them, including any intervening rolling
   work. Even an all-rolling release can have a nonempty maintenance span.

These phase names describe safety classes, not deployment-mode headers. Until
the old production binary has forward-compatible readiness, a rolling header
alone cannot prove its continuously checked posture stays ready. Concurrent
indexes and batched backfills are inert. Ordinary SQL is admitted only when it
has no table/function/procedure creation, grants/revokes, ownership changes,
row-level security or policies, schema creation, default privileges, views,
`SECURITY DEFINER`, or table/function drops. Unknown/dynamic statement forms
(including `DO`, `CALL`, and nonliteral `SELECT`/CTEs), table renames/moves/
inheritance/partition changes, and role switches stay out of pre. Historical/unclassified files also
stay out. Comments do not count as SQL; uncertainty conservatively moves work
into the middle span rather than rejecting execution.

For a maintenance deployment, run pre while live, then run maintenance while
parked. For a rolling deployment, run **maintenance**, not just pre, before
rolling the fleet, as the legacy workflow did; `requiresDrain` retains its
existing meaning and is not recomputed from the phase name. Post always follows
the rollout. TODO: relax the inert prefix only after forward-compatible
readiness is already running in production, not when first deploying that fix.

Only rolling migrations accepted by the concurrent-index or batched-backfill
parser can be eligible. Non-unique concurrent indexes, and concurrent drops, are eligible automatically.
A unique concurrent index or batched backfill needs `-- opengeni:post-release`;
add it **only when the new code tolerates the index being absent or the backfill
being incomplete**. Never mark ordinary DDL, tables, columns, grants, functions,
maintenance or unclassified migrations. Use `-- opengeni:pre-release` to keep an
automatically eligible index out of post (it still follows file order and may
therefore land in the maintenance span). Never combine both markers.

Keep the execution directive on line 2 and the release marker immediately below
it, before SQL. For example:

```sql
-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:post-release
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS widgets_external_id ON widgets (external_id);
```

The same marker placement works with `-- opengeni:batched-backfill ...`.
Do not edit shipped migrations to add markers; their hashes remain immutable.

**Extension requirements.** A rolling migration that needs a newer extension
than a self-hosted database may have declares it in the leading comment block:
on line 2 of an ordinary file, or below the execution directive of a
concurrent-index or batched-backfill file.

```sql
-- deployment-mode: rolling
-- opengeni:requires-extension vector>=0.8.0
```

Before it splits the pending files into phases, the runner leaves out a file
whose extension is installed at an older version (`pg_extension.extversion`,
compared as dotted numbers), and with it every later file guarded on the same
extension, even one a migration earlier in the same run would satisfy by
upgrading the extension: a later guarded file may build on the waiting one.
`--plan` applies the same rule, so the phases it lists are the phases the
runner applies. A file whose extension is not installed yet is checked again
when the runner reaches it, since an earlier pending file (the baseline) may
install it; if the extension is still missing or older then, that file and
every later file guarded on the extension wait the same way. A waiting file
stays out of `schema_migrations`, the runner prints a notice on stderr, and the
first run after the upgrade applies it, in its phase. The phase receipt and
`--plan` list waiting files in `waitingForExtension`, present only when there
are any, and leave them out of `remaining`, `pending` and `phases`. Only
rolling migrations may carry a requirement, because the file can run in any
later release, after files with higher ordinals: it may depend only on objects
that earlier files create, and a later file that depends on it carries the same
requirement.
`check:migration-deployment-mode` rejects a malformed, repeated or non-rolling
requirement.

From `packages/db`, the ops contract is:

| Command | Work applied |
| --- | --- |
| `bun src/migrate.ts --phase=pre` | pre only, before parking |
| `bun src/migrate.ts --phase=maintenance` | pre + maintenance, parked for maintenance releases or before a rolling rollout |
| `bun src/migrate.ts --phase=post` | all remaining work, after restoring traffic |
| `bun src/migrate.ts` | all remaining work, unchanged default |

`--phase pre` also works. `OPENGENI_MIGRATION_PHASE` selects the CLI phase when
no flag is present; a flag wins, and invalid values fail before connecting.
Programmatic `migrate`/`runMigrations` callers may pass `phase` in runtime
options; without it they continue applying everything, independent of the CLI
phase environment variable. Every invocation recomputes from committed receipts
under the existing advisory lock, preserves depth-policy reconciliation, and is
safe to retry after partial progress. A later phase catches up earlier work.
Each phase opens a fresh connection with the database URL's startup settings.
For example, 0874's `RESET statement_timeout` restores a URL-configured 35-minute
timeout after 0867's backfill, and 0875/0879 inherit it whether executed in that
same invocation or a fresh post phase. Concurrent builds temporarily use
`lock_timeout=0` and do not override `statement_timeout`.

`--plan` / `planMigrations` retain `pending` and `requiresDrain` unchanged and
add `phaseProtocol: 1` and `phases: {pre: string[], maintenance: string[], post:
string[]}`. Planning remains read-only; its snapshot is not execution authority.
Ops must fall back to the legacy single job when `phaseProtocol` is absent.

Every successful CLI phase prints the exact legacy success line:

```text
Applied Drizzle SQL migrations.
```

It also prints one compact JSON line (other existing runner logs remain):

```json
{"schemaVersion":"opengeni/migration-phase/v1","phase":"pre","applied":["0900_example.sql"],"remaining":["0901_example.sql"]}
```

Names are full SQL filenames in file order. `applied` means newly applied by
this invocation, not the cumulative ledger; `remaining` is pending after it.
No-phase runs report `"phase":"post"`. Failed runs do not print a success
receipt; already committed migration receipts are used on retry.

## The sequence

1. **Expand** (rolling). Add the new shape next to the old one: nullable
   columns or columns with a `DEFAULT`, indexes (`-- opengeni:concurrent-index`
   on hot tables), and triggers that fill or sync the new shape from old
   writers' rows. New ungranted tables and securely shaped FORCE-RLS tables with
   runtime grants can be additive, once the previous release contains the
   forward-compatible posture evaluator. Follow the posture recipe below.
2. **Migrate** (code plus rolling backfill). Ship code that writes both shapes
   and reads the new one, falling back to the old one where it is still empty.
   Backfill existing rows with a `-- opengeni:batched-backfill` migration on
   large tables, then validate constraints in a separate migration.
3. **Contract** (rolling, annotated). Once no binary that might still run uses
   the old shape, remove or narrow it. Mark the file with
   `-- contract-step: <migration or PR after which nothing uses it>`, or say
   why the previous release is unaffected (for example a fill trigger covers
   its writes).

When skipping releases would break the one still running, also name the last
migration it must have applied, in the leading comment block:

```sql
-- requires-earlier-release: 2207_history_readers_use_ordered_item.sql
```

If that migration is still pending when the run starts, the release in use is
older than it. The runner then refuses before it applies anything, and
`--plan` reports `requiresDrain: true`. It goes ahead when the database has no
chats, when nothing else has been connected to the database for ten seconds, or
when `OPENGENI_MIGRATION_SERVICES_STOPPED=true` (`servicesStopped` for a
programmatic run) says that every service is stopped. The named migration must
not be pre-release eligible, or a phased upgrade would count it as run.

A step that only adds is safe in the same release as the code that uses it. A
contract step must ship in a release **after** the release whose code stopped
using the old shape: the release that drops a column can only follow a release
that already ignores it. Count on two to three releases for a full sequence:

| Change                         | Release N                                                     | Release N+1                                                  | Release N+2                |
| ------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------- |
| Add a column                   | expand + code                                                 | -                                                            | -                          |
| Drop a column/table            | code stops reading and writing it                             | drop (`contract-step`)                                       | -                          |
| Rename a column                | new column, sync trigger, dual-write, backfill                | read new only, stop writing old                              | drop old (`contract-step`) |
| Change a column type           | same as rename, with the new type                             | read new only                                                | drop old (`contract-step`) |
| Make a column NOT NULL         | code always writes it; fill trigger or `DEFAULT`; backfill    | `CHECK ... NOT VALID`, validate, `SET NOT NULL` (`contract-step`) | -                     |
| New writer protocol (fences)   | code follows old **and** new protocol                         | enforce new protocol (`contract-step`)                       | drop old protocol          |
| New FORCE-RLS table + grants   | ship forward-compatible evaluator once                       | add securely shaped table + its code                         | -                          |
| Change a known posture        | evaluator accepts both exact postures                        | apply the new posture                                        | evaluator requires it      |

Steps marked for a later release can wait longer; they cannot go sooner.

## Recipes

**Concurrent indexes and readers.** The concurrent-index runner lets PostgreSQL
finish its safe wait for older snapshots (also needed for partial/expression
indexes when the reader uses another table). It temporarily disables
`lock_timeout` for `CREATE/DROP INDEX CONCURRENTLY` and restores the caller's
setting afterwards. Historical `lock-timeout=5s` directive text remains immutable
and parseable, but does not bound these waits. Ordinary migration DDL uses the
runner's short lock waits (below). A failed or interrupted concurrent build is never
treated as applied: the next attempt drops an invalid index concurrently and
rebuilds it before the migration receipt is written. No reader is cancelled.
To drop an index of a hot table, put `DROP INDEX CONCURRENTLY IF EXISTS` for that
one index, without a schema, under the same directive. An ordinary `DROP INDEX`
takes `ACCESS EXCLUSIVE` on the table, so traffic queues behind it while it waits
for open transactions.

**Concurrent-index settings.** More settings apply to the concurrent
statement only, and the runner restores them, with `lock_timeout`, before the
next file:

- `search_path`: an index statement may name pgvector's types and operator
  classes (`halfvec`, `halfvec_cosine_ops`), and a file cannot know which schema
  holds the extension. When that schema is not already on the path, which
  happens only after `ALTER EXTENSION vector SET SCHEMA`, the runner appends it,
  quoted, as the last entry, so it never shadows a name the path resolves.
  Ordinary files keep the runner's path unchanged.
- `maintenance_work_mem`: an optional `maintenance-work-mem=<n>kB|MB|GB` after
  the lock timeout (`-- opengeni:concurrent-index lock-timeout=5s
  maintenance-work-mem=2GB`) sets it for that build. Without it, the build uses
  the migration connection's value, which an operator can raise for one release
  through the connection's startup options. An HNSW build is fast only while
  its graph fits in this memory, and pgvector's parallel build allocates it as
  shared memory.
- `max_parallel_maintenance_workers`: unchanged for the first try. If PostgreSQL
  can't get shared memory for the parallel build (`could not resize shared
  memory segment`, common in a container with the default 64 MB `/dev/shm`), the
  runner drops the invalid index and builds it once more with `0`, which needs no
  shared memory but can take longer. It logs this to stderr. Any other error
  fails the file, also a full disk, which has the same code (`53100`). To keep a
  large build parallel, give the database a `/dev/shm` larger than
  `maintenance_work_mem`.

**Ordinary migrations retry short lock waits.** An ordinary file runs as one
transaction with its ledger row. Each lock waits at most 300 ms; a file that
times out on a lock (`55P03`) or is aborted as a deadlock victim (`40P01`) has
rolled back entirely, so the runner pauses briefly and reruns it, like the
in-file loops of 1624 and 1807. The last attempt (the 30th, or the first to
start 20 s after the first) waits up to 5 s, the single wait the runner used
before. Traffic queued behind a waiting `ACCESS EXCLUSIVE` request therefore
stalls for at most 300 ms per attempt. A file that sets its own `lock_timeout`
chose how long one wait may stall traffic, so it runs as before retries: one
attempt, waiting up to 5 s until it sets its own timeout, that fails on a lock
timeout (rerunning would multiply the stall); it is still rerun after a
deadlock. A mention in a comment does not count. Prefer leaving `lock_timeout` to the runner; on hot
tables the guard accepts at most 5 s. A final failure names the file, the
attempts and the time spent, and keeps the PostgreSQL error code; each retry
logs the file, code, attempt and elapsed time to stderr.

**Take the strongest lock on a hot table first.** A file that holds a lock that
blocks writers (a foreign key or trigger, SHARE ROW EXCLUSIVE; a plain index,
SHARE) and then waits for EXCLUSIVE or ACCESS EXCLUSIVE on the same table (a
policy, most `ALTER TABLE` forms, `DROP`/`ALTER TRIGGER`, `CREATE RULE`, or dropping a
foreign key to it or an index on it) deadlocks with any transaction that read
the table and then writes it. After row changes (UPDATE, DELETE, upsert,
`SELECT … FOR UPDATE`), waiting for SHARE or stronger does the same with a
transaction that wrote another row. PostgreSQL aborts whichever transaction
closes the cycle: the application's write or the migration. Order the strongest
statement before the foreign key, trigger or row change, or split them into
separate files. `DROP TRIGGER` or `DROP POLICY … IF EXISTS` takes no lock on
the table when the object is missing, so putting it before a new trigger does
not take the strongest lock first. Shipped 1890 has this shape on `sessions`
and 1941 on `session_turns`; their bytes are frozen, so `LOCK_FIRST_MIGRATIONS`
in `packages/db/src/migration-lock-plans.ts` makes the runner take `ACCESS
EXCLUSIVE` on the table first. Never add an unshipped file there.

**Rename a column or table.** Prefer not to: names are cheap, outages are not.
If you must, add the new column (or table), keep both in sync with a trigger or
dual writes, backfill, move every reader to the new name, and drop the old one
in a later release. Never `RENAME` in place: the previous release's queries
fail the moment it commits.

**Change a column type.** Add a column with the new type, dual-write or sync it
with a trigger, backfill, switch readers, drop the old column later. A
metadata-only widening that previous binaries read and write unchanged (for
example `varchar(n)` to `text`) may ship as one rolling step; annotate it with
`-- contract-step:` saying why the previous release is unaffected.

**Add NOT NULL.** For a new column use `ADD COLUMN ... NOT NULL DEFAULT ...`:
old writers get the default. For an existing column, release N ships code that
always writes it plus a `DEFAULT` or a `BEFORE INSERT` fill trigger so the
previous release's writes are filled too, then backfills. Only then add
`CHECK (col IS NOT NULL) NOT VALID`: PostgreSQL enforces it on every new write
immediately, so it must not land while an old writer can still write NULL.
`VALIDATE CONSTRAINT` in its own migration, then `SET NOT NULL`, which
PostgreSQL proves from the validated check without a rescan. Migrations
0110-0114 are the reference (0110's fill triggers made the rest rolling).

**Drop a column or table.** Release N removes every read and write, and, if
the column is `NOT NULL` without a default, drops that constraint or adds a
default so release N's inserts succeed. Release N+1 drops it with
`-- contract-step:`.

**New FORCE-RLS tables and routines.** API and worker startup and worker readiness
use `packages/db/src/runtime-posture.ts`. Once this forward-compatible binary
is the **previous production release**, an entirely unknown table in the data
schema or `opengeni_private` may have SELECT, INSERT, UPDATE and DELETE grants when RLS is enabled,
forced, active for the runtime role, has at least one policy, and the runtime
does not own it, and it has no inheritance or partition relationship. Parent
queries use the parent's ACL/RLS rather than a known child's contract, so these
relationships require explicit compatibility review, even when the unknown
child has no direct grants (a known parent still exposes it). TRUNCATE, REFERENCES,
TRIGGER, MAINTAIN and other non-row privileges are never tolerated on unknown
tables. Ungranted unknown non-RLS tables are harmless; runtime grants
(including column-only grants) on them still fail readiness. A data-schema
table declaring RLS but not meeting the secure shape also fails. Private
owner-only tables without grants remain inert. Existing default privileges can
grant DML automatically on new tables; inspect effective grants, not merely the
presence of GRANT statements in a migration.

Unknown routines may be SECURITY INVOKER, or SECURITY DEFINER only when neither
runtime nor PUBLIC can execute them and they are not trigger/event-trigger
functions or bound in `pg_trigger`. PostgreSQL does not check EXECUTE when a
trigger fires: owner-only trigger definers still require a prior explicit binary
contract. Definers must also have no catalog dependents in `pg_depend`: aggregates
and other support-function callers can invoke them without checking the support
function's EXECUTE grant. Missing dependency metadata fails closed. Runtime ownership always fails. A fixed
search path and a non-runtime owner cannot prove an unknown definer's body
safe: it could expose an owner capability or disable owner RLS. Introduce an
explicit, reviewed compatibility-binary contract before granting EXECUTE on
such a definer. The old private-routine catalog's implicit EXECUTE contract is
now frozen in `packages/db/src/runtime-posture-legacy-routines.json`; it is an
inventory, not a provisioning grant list. Never regenerate it from a live
database to silence findings. New named private capabilities need explicit
registration and their own authority tests.

**A missing required EXECUTE grant degrades; it doesn't take pods out.**
The strict posture check (`db:assert-runtime-posture` in the Helm migration
job, the runtime-posture compatibility workflow and the previous-binary
tests) still rejects every finding, including a required runtime EXECUTE
grant that is missing. Running API and worker processes classify findings
first (`classifyRuntimeDatabasePosture`). A finding that goes away once the
contract-required EXECUTE grants are present (and raises nothing else) is
degraded. It is logged as `Runtime database posture is degraded`, counted
in `opengeni_runtime_database_degraded_findings`, and alerted as
`OpenGeniRuntimeDatabaseGrantMissing`. Startup and readiness still pass,
and only the calls to those routines fail. Every other finding stays fatal
for startup and readiness, except runtime or PUBLIC EXECUTE on an owner
trigger function, which is degraded too: the owner check every owner
SECURITY DEFINER trigger function starts with (1968) means it lends no owner
rights, and a new trigger function holds PUBLIC's default grant from its
migration until role provisioning revokes it. Still revoke that grant in
the migration that creates the function. So a migration that revokes a
grant the previous binary still requires no longer takes the fleet out, but
the release gates still catch it. Withhold and defer grants as described
below.

**A new definer the runtime must call takes two releases.** Create it without
runtime EXECUTE, and register it in `RUNTIME_DEFINER_ROUTINES` and
`DEFERRED_RUNTIME_PRIVATE_ROUTINES` so readiness accepts it with or without
the grant. Code that calls it treats `insufficient_privilege` as "not yet".
Once a binary that knows it is the previous release (the pinned baseline
below), grant it in a rolling migration, drop it from
`DEFERRED_RUNTIME_PRIVATE_ROUTINES` so the posture contract requires it, and remove the
"not yet" handling. A new non-RLS table the runtime writes needs the same two
steps, with readiness accepting no runtime DML or all four. 0929, 0930, 0932
and 0935 granted on creation instead; 0937 withheld those grants and the
`event_ingress_routes` DML again, and 0947 restored them. 0946 created the
recording retention inventory withheld, and 0950 granted it. 0978 created the
personal-machine owner lookup withheld; its callers check
`has_function_privilege` first, because they run inside transactions that a
permission error would abort. 0984 created the connected-command re-arm
withheld the same way, with the same caller check, and 1101 granted it and
removed that check. 0988 created the queued-turn hold summary withheld, with
the same caller check, and 1274 granted it and removed the check. 1002 created the
held-browser inventory withheld, with the same caller check, and 1093 granted
it and removed the check. 1060 created the EU-only
inference change function withheld the same way, and 1210 granted it. 1091
created the secret history scrub's reader and cell
writer withheld; the scrub checks the grant once per run and reports the
cells only they reach as pending until then. 1103 created the subscription
account-administrator grant withheld, with the same caller check, and 1149
granted it and removed the check. 1107 created the agent-call and native push
v2 functions withheld; 1239 grants all six to every configured application
role and removes the privilege probes and v1 caller fallbacks. The v1 SQL
functions and grants stay intact for rolling binaries. 1239 follows the
production baseline pin that contains 1107 (`d91058a8b8` or later). 1218
created the organization vault list and 1224 the organization machine and rig
list withheld, with the same caller check, and 1272 granted both and removed
the check. 1211 created the names-only organization member list
withheld, with the same caller check; until it is granted the API reports the
list as unavailable. 1240 created the inventory of meeting tracks not yet
kept compact withheld, with the same caller check. 1282 granted it and removed
the check, citing a baseline pin (`2a02889ffe`) that production never ran:
production still ran `6327db2c`, which predates 1240 and rejects the grant.
1283 withholds it again and the caller check is back; 1283 takes the free
ordinal after 1282 so a database that has not applied 1282 runs the two back
to back. 1361 grants it again and removes the check, now that a release containing
1283 is the pinned previous production binary. 1475 created the organization-wide
sandbox counts withheld, with the same caller check, and 1479 granted them and
removed the check; 1479 ships in the release after the one that contains 1475.
1486 created the unpaid sandbox fleet counts withheld and 1490 grants them; 1490
ships in the release after the one that contains 1486.
1492 created the managed warm box count withheld and 1575 grants it; both
the pinned previous release and production already contain 1492.
1599 created the setup connection request withheld and 1679 grants it; both
the pinned previous release and production already contain 1599.
1359 created the session content collector and its inventory withheld and
1697 grants them; both the pinned previous release and production already
contain 1359.
1711 created the Slack open-thread check and 1714 the idle pumps' due-time
reader withheld, and 1715 grants both; both the pinned previous release and
production already contain 1711 and 1714.
1982 created the organization-wide large compute box count withheld, with the
same caller check and a per-workspace count in its place. 1996 only grants it;
the same release's application change removes the caller check and the
per-workspace count. Both the pinned previous release (a7626732) and
production already contain 1982.

1972 withheld the Spend charge fold. The pinned release contains the day
rollups (1977) and the additional Spend levels (2002). Migration 2318 first
updates the owner-only charge backfill helper and the worker's handling of
skipped scopes, then grants only the
maintenance function to the configured application roles (default
`opengeni_app`). Supply the complete role list for a custom installation.
Run migrations before provisioning and starting the new images, even if a
previous provisioner ran first. The migration does not backfill data itself.

Reconciliation needs both complete charge queues for its scope in one
snapshot. If either has more than 5,000 rows, the step yields without
advancing readiness or backing off folds. Skipped candidates release their
scope locks before the worker tries another scope. Once
folds reduce both queues to at most 5,000 rows, backfill can proceed even
with live writes. Sustained arrivals above fold capacity can keep a scope
on raw reads; check that each queue is shrinking. Even then a single dense
hour is indivisible and can exceed the statement timeout.

Existing control workers can start as soon as the grant commits. Every five
seconds the `insights-usage-charge-fold` job checks for access and alternates
folds (a 5,000-row target per queue, not a combined cap; 20,000 for a workspace
with more than 20,000 queued charge or call-change rows) with backfill
steps. The three-second budget is checked between pairs, not a deadline:
each statement has a 60-second timeout. Overlapping ticks on one worker
skip. A successful tick can hide a timeout caught inside a scope. Check
oldest pending age, backfill progress, unready scopes and
`opengeni_private.insights_usage_fold_backoff` as the backlog drains.
Spend reads raw charges until the scope is ready, then includes
pending changes alongside the rollups. Higher levels have their own readiness.

Rolling back the binaries to the preceding release does **not** disable a
granted fold. Never run an older provisioner to roll back: it can expose
unrelated definers and remove required table privileges. Do not run pre-1972
binaries against the granted routine. Keep the guard, schema, queues and
rollups intact.

**Emergency stop.** The fold reads an owner-only switch before anything else,
so every worker version obeys it, also after a restart or a FORCE provisioning
run. While it is off, the queues keep every change and Spend stays exact, but
its reads get slower as the queue grows. Use it for short emergencies only.
Run it as the fold's owner, outside a transaction, with `statement_timeout`
off or at least 300 seconds:

```sql
CALL opengeni_insights_internal.set_spend_fold('paused', 'why');
SELECT * FROM opengeni_insights_internal.spend_fold_status();
CALL opengeni_insights_internal.set_spend_fold('active', 'why');
```

- A returned row confirms the change: no fold is still running. New calls do
  nothing from the moment the CALL starts; it waits for the running ones.
- `NOT CHANGED` means the previous state still applies. `NOT CONFIRMED` means
  the switch was set, but an older transaction may still fold or someone else
  changed it. After either, a lost connection or a database failover, check
  the status before you repeat the CALL.
- The first CALL after 2318, or after a repaired guard, also waits up to 90
  seconds for transactions that were already open, because they may still run
  the older fold. After the upgrade, check the status and repeat the state it
  shows once (`active`, or `paused` if someone paused it), so that a real
  emergency does not have to wait for them.
- `needs_attention` in the status says when to act: paused for more than an
  hour, a missing or changed guard, or more than 45,000 queued calls in one
  workspace, about where its current-hour Spend reads reach their time limit.
- A safe pause is about 45,000 divided by the busiest workspace's calls per
  second: roughly 12 hours at 1 call a second, 75 minutes at 10 and 7 minutes
  at 100. After that its Spend pages can time out until the fold catches up;
  the charges themselves are kept however long the pause lasts.
- If one workspace's reads get too slow during a pause,
  `SELECT opengeni_insights_internal.read_spend_raw_while_paused('<account>', '<workspace>')`
  makes it read raw charges. Resuming then backfills that workspace again.
- Before resuming a large queue, end sessions in `pg_stat_activity` that have
  been in a transaction for long: they keep folded rows from being cleaned up,
  and each fold then rereads them. Then `VACUUM (ANALYZE)` the queues:
  `insights_usage_charge_pending`, `insights_usage_charge_call_changes`,
  `insights_usage_call_deltas` and `insights_usage_attr_changes` in
  `opengeni_private`.
- After a restore or a major PostgreSQL upgrade, also run `ANALYZE` on
  `credit_ledger_entries` and `model_call_facts`. Without their statistics even
  a small batch can take close to the 60-second limit.
- If the status says `NOT PROTECTED`, run
  `SELECT opengeni_insights_internal.install_spend_fold_pause_guard()`. It
  repairs the guard and leaves the switch as it is. If it reports code it does
  not recognize, find out who added it. If the fold itself was damaged, copy
  it with `pg_get_functiondef` from another database on the same release and
  with the same data schema, then run the same function again. The fold names
  its schema, so a copy made for another one fails on every call. An older
  release's fold also accepts the guard but folds long queues slower.
  A later migration that replaces the fold must call this function before it
  ends.
- The status cannot see a worker that is not allowed to fold. If it stays at
  `active, work queued` and the queue does not shrink, check that the
  application role has EXECUTE on the fold and does not default to
  `repeatable read` or `serializable`: the fold only runs in `read committed`.
- A host whose app connects as the owner can change the switch itself.

If the guard itself cannot be trusted, revoke only EXECUTE on
`opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)`
from each configured application role, verify that access is gone and restart
older workers that cached it. This release's FORCE provisioning grants it
again; the previous release's revokes it. The previous
release stays ready without the grant; this one reports degraded readiness and
fails strict posture. Scoped hosts must check access directly, because scoped
provisioning skips the application role. To resume, grant EXECUTE on that
signature to the same roles; the ledger will not replay 2318.

1991 created the workspace content collector and its inventory withheld and
2064 grants them; the same release stores tool catalog entries as references,
which the previous release already resolves. It ships once the pinned
previous release contains 1991; production already does.
Activity registered its three private routines in #9017 before creating them:
an older provisioner would otherwise grant them on rollback. Migration 2086
creates and grants them together, only after both production and the pin
contain #9017. The previous binary reads the original facts. New readers
also use those facts for uncovered, dirty and partial hours. To roll back,
return to the compatible binary and leave the tables and invalidation
triggers in place. If the previous provisioner withholds all three grants
again, mixed replicas use original readers and pause folding. Re-run the
new provisioner on upgrade. Verify the three grants together and check
activity_scopes.retry_after and activity_dirty_hours before judging latency.
The worker seeds existing workspaces by primary key after DDL commits. A
failed replacement rolls back before the worker records a per-workspace
cooldown; all affected intervals still use source data.
The Knowledge search window prune routine,
`opengeni_private.prune_knowledge_search_windows_v1(integer)`, is registered and
deferred the same way before anything creates it, and the control worker's sweep
ships with it, dormant: it checks the grant on every tick, because a migration
grants it, and a rolled-back provisioner revokes it, under a running worker. A
later migration creates the window table and the routine and grants it, once
production and the pin contain the registration; another release after that
writes windows.
1482 and 1487 created the Nango in-use check and live owner listing withheld
and 1499 grants them; 1499 ships in the release after the one that contains 1487.
2036 created the six workspace archive retirement definers withheld and 2081
grants them; 2081 merges only once the pinned previous release and
production contain 2036 (2050, which replaces the observing definer in place,
keeps it withheld and shipped before).
2174 created the list of agents' unused browsers withheld, with the same
caller check: until a later migration grants it, the browser clean-up removes
nothing, also where it is turned on. That migration must first mark every
browser created before it as a person's, because processes of the release before
2174 did not record a person's use while 2174 rolled out.
2246 created the list of organizations automatic top-up has work for withheld,
with the same caller check: until a later migration grants it, every
organization is checked in turn, 50 a minute, as before. Where the runtime role
owns the function, the list is used at once.
2322 created the owner's list and stop of automations in a chat hidden from them
withheld, with the same caller check: until a later migration grants both, the
list is empty and these automations stay hidden, as before. Where the runtime
role owns the functions, both are used at once.
Pin only the binary production really runs
(its healthz `deploymentRevision`), never one that merely reached staging.

**If `migrate` stops anywhere between 0929 and 0937, fix it and rerun it
immediately.** Until 0937 commits, the previous release's readiness rejects
those grants, so the old fleet stays unready. The gap is normally only the
seconds the migrations before rollout (`--phase=maintenance`) take.

**The same holds between 1282 and 1283.** On a database that has not applied
1282 yet, the two run back to back. If `migrate` stops after 1282 commits and
before 1283 does (a lock timeout, for example), a previous release that
predates 1240, such as `6327db2c`, rejects the grant and its fleet stays
unready until `migrate` is rerun. Hosted production applied both in the 6.14.0
release (`1396c6d3`).

Every existing check for **known** objects remains exact: missing objects and
privileges, excess grants, owner relationships, RLS, capability predicates,
search paths and cutover receipts. Caller-specific contract overrides cannot
turn a binary-known table or routine into an unknown one. A known table's
column grants do not satisfy its required table-level privileges.

This is structural readiness, not policy/body verification. Migration review
must still establish tenant isolation and the appropriateness of every grant;
always-true policies remain outside this structural check. Non-row privileges
and unknown trigger definers fail readiness rather than relying on review alone.

The 0796/0797 headers describe a **historical** previous binary that rejected
all new protected tables. Leave their bytes and maintenance markers unchanged.
For future changes of that shape, do not copy that blanket maintenance
justification once the compatible binary is in production. A new FORCE-RLS
table and DML grants can then be rolling in one release; new callable definers
or changes to known-object contracts can still need a prior compatibility
release. Cite the actual incompatible operation, the pinned old-binary test
failure and why an expand/contract sequence cannot work if maintenance is
necessary. The presence of a new table alone is no longer a justification.

**Changes to a known posture.** Ship an evaluator accepting both specific
postures, change the schema in a later release, then tighten it. Forward
compatibility never permits relaxing an old object's RLS or widening its grants.

**Writer-protocol changes** (for example a trigger that rejects writes without
a new advisory fence, as in 0345). First ship binaries that follow the old and
the new protocol together, taking locks in application order (see the lock-order
rule in `docs/rules/migrations.md`). Install the enforcing trigger in a later release, marked
`-- contract-step:` with the release that first followed the new protocol. A
trigger that rejects old writers in the same release as the code that satisfies
it is a maintenance migration.

**Backfills over FORCE-RLS tables.** A bare `UPDATE` matches zero rows for the
migration owner; see [force-rls-migration-backfills.md](force-rls-migration-backfills.md).
`ALTER TABLE ... NO FORCE ROW LEVEL SECURITY` holds an `ACCESS EXCLUSIVE` lock
until commit, so use that window only for small tables. For large or hot tables,
add a GUC-gated owner policy arm in the expand migration, run the backfill with
`-- opengeni:batched-backfill` and give it a closed, per-file transaction-local setting in the batched-backfill
path of `packages/db/src/migrate.ts`, then validate in a separate migration.

**Routines in an installation's own schema.** The application's tables are in
`public` only by default; an installation can keep them in a schema of its own.
Never write `public` in a routine's `search_path` or body. Build the routine in a
`DO` block from `current_schema()`, with `format()` and `%I`, and leave everything
else pinned: `SET search_path = pg_catalog, %I, pg_temp`. The check in
`packages/db/test/schema-isolation.test.ts` migrates into a schema of its own and
fails for a routine that looks in `public` instead.

## When maintenance is justified

Only when old and new binaries cannot both be correct against any intermediate
schema, and the release must not run mixed even briefly: for example a one-way
security cutover where any window with old writers is itself the
vulnerability, or a change the previous release cannot be taught to tolerate
because it is already shipped and its behavior is wrong. "It is more work" or
"it is a small table" is not a justification.

Put the justification in the leading comment block: the comment lines before
the first SQL statement or `/* */` comment. An execution `-- opengeni:` directive must
stay on line 2, so the justification goes below it. Wrap long text onto
continuation lines indented as `--   `; the value ends at a blank line or an
unindented comment:

```sql
-- deployment-mode: maintenance
-- maintenance-justification: revokes a credential path that pre-NNNN binaries
--   still serve; any window where an old API runs is the exposure itself.
```

It needs at least 40 characters and six words, and placeholders such as `TODO`,
`TBD`, `n/a` or `<...>` fail. A `-- opengeni:concurrent-index` migration cannot
carry other comment lines except the release markers and is always rolling. Also document the operator
steps (drain, roles, image pinning) in `docs/deployment.md` or a note under
`docs/maintenance-migrations/`.

## The CI guard

### Retiring removed-feature schema

`RETIRING_FEATURE_TABLES` in `packages/db/src/runtime-posture.ts` is the explicit
release-N inventory for the removed Variable Sets, subscription pools, first
automation API, PR Review and resumable-transcription features, for
migration 2011's GitHub webhook delivery state (`github_webhook_delivery_states`,
replaced by 2023), and for the first Knowledge store (`scopedKnowledge`, unread
since 2152). (The agents
legacy drop removed `bot_templates` and `slack_agents`, and with them their
`agentsLegacy` entry.) Readiness permits
those tables to be absent but retains their exact ownership, grants and RLS
checks while present. No prefix rule makes other tables optional. Modern
subscription-core tables, vaults, automation templates, event sources and meeting
recordings are not retired.

The inspector checks the data schema in `pg_catalog`, not tenant-filtered rows.
Cutover receipts remain required while any table of the corresponding legacy
feature exists. Their absence is accepted only after its entire table group is
gone, including in scoped/embedded mode. Surviving routines keep their existing
execution, ownership and search-path contracts.

This is not a drop migration or permission-snapshot rewrite. Before release N+1:

- Deploy this compatibility binary everywhere; record exact source ancestry and
  advance the previous-production readiness pin in a separate change.
- Replace every surviving SQL lifecycle/retention caller, remove unused ORM
  fields from live projections, and preserve outstanding blob-deletion work.
- Migrate mutable legacy permission grants without rewriting model history or
  invalidating frozen execution identities; reconcile old tokens and workflows.
- Use an explicit `contract-step` migration with reviewed dependency removals,
  not blanket `DROP ... CASCADE`, and test it as the non-superuser migration owner.

`retiring-feature-posture-postgres.test.ts` physically removes the named objects
in a disposable database to prove readiness compatibility. Its test-only cascade
is deliberately not a production migration or proof that remaining SQL callers
can already run without those objects.

### Pinned previous-binary readiness

`scripts/runtime-posture-baseline.json` pins a full immutable source commit,
not a moving branch or tag. `runtime-posture-compatibility.yml` runs on database
PRs (including main PRs, whose broad CI is otherwise post-merge only) and pushes.
It migrates a fresh PostgreSQL database as a NOSUPERUSER/NOBYPASSRLS owner,
runs the current `provision-roles`, then calls **both the inspector and evaluator
from the pin** as the restricted runtime login. The checked-out source's full
named-object contracts are used, not a reconstructed subset of tables.
This is the deterministic readiness-code equivalent of starting the old API
and workers; it does not test their other queries or writer protocols.

The job also reads the revision production reports from its public `/healthz`.
When that differs from the pin, it warns that the pin is stale and runs the same
readiness check with that live revision's inspector and evaluator, in addition
to the pin. An unreadable live revision only warns. The release operator in
opengeni-ops independently repeats this check against the revisions the live
production workloads run before any production migration, so a stale pin can no
longer let an incompatible rolling release through.

The test also adds safe unknown objects and deliberately weakens RLS, adds
unsafe grants/definers and revokes known EXECUTE privileges. Both the current
and pinned binary must reject the negative controls. Missing PostgreSQL, pin
objects or extraction dependencies fail the dedicated job; there is no green
fallback to current code. Per-feature old-reader harnesses remain necessary
for non-readiness compatibility. The release-schema hash tests and historical maintenance notes
are complementary, not evidence that an old readiness probe passes.

The historical production source `bcc60cd80f2fd557e9f64beee38c1562d629de8c`
also runs as a negative control. Against the schema through 0887 it produces
42 violations: undeclared RLS plus grants for `session_title_operations` and
`site_session_access`, and 39 private helper EXECUTE expectations. The test
replays the two safe table shapes and 19 non-trigger owner-only helpers under
future names, preserving all current known objects, and requires both
compatibility evaluators to accept them without granting EXECUTE. The other
20 helpers are SECURITY DEFINER triggers: renamed unknown copies must still
fail, even with EXECUTE revoked. Treating all 39 as inert would introduce an
RLS-bypass path. Existing named trigger contracts remain unchanged. Later additions may add historical violations;
intentional retirement of this witness needs an explicit test update.

**Bootstrap:** the initial pin is explicitly `status: "bootstrap"`, pointing
at the compatibility implementation commit in this PR. It is not a claim
about today's production binary, which predates the fix. No additive rollout
may rely on this tolerance until the fix has shipped. After this PR is merged
and released, make a pin-only PR setting `sourceCommit` to the full released
merge/source SHA, `status` to `production`, and `release` to its immutable
production release receipt/tag. Repeat after each successful production
release. Resolve tags to their source commit before recording them; do not
follow "latest" at test time or advance the baseline in a migration PR to
make an incompatibility disappear. Retain/fetch the exact pin commit when
checking out shallow history. A legitimate incompatible maintenance change
will fail this rolling-readiness proof and needs an explicitly coordinated
compatibility release, not an automatic pin refresh or a skipped test.

### Migration declaration checks

`bun run check:migration-deployment-mode` (`scripts/check-migration-deployment-mode.ts`)
runs in CI on every migration change. For every migration from ordinal 0786 on
it fails when:

- line 1 is not exactly `-- deployment-mode: rolling` or
  `-- deployment-mode: maintenance`;
- an execution `-- opengeni:` directive sits anywhere but line 2 (release
  markers and `requires-extension` may follow it), or a concurrent-index
  migration is declared maintenance;
- a `requires-extension` is malformed, repeated or in a non-rolling migration;
- `post-release` marks anything other than a valid rolling concurrent-index or
  batched-backfill migration, or both release markers appear together;
- `pre-release` appears without a valid concurrent-index or batched-backfill
  execution directive (ordinary migrations cannot carry this marker);
- a maintenance migration has no meaningful `-- maintenance-justification:`;
- a rolling migration runs `DROP COLUMN`, `DROP TABLE`, `RENAME COLUMN`,
  `RENAME TO`, `ALTER COLUMN ... TYPE` or `SET NOT NULL` on a table it did not
  create earlier in the same file, without `-- contract-step:`.

The contract-step check is deliberately narrow. It ignores comments, string
literals, function bodies, `DROP INDEX`/`TRIGGER`/`POLICY`/`FUNCTION`/
`CONSTRAINT`, and DDL built dynamically in strings. It also does not catch other
changes that break old binaries, such as dropping a unique constraint an
`ON CONFLICT` relies on, `SET SCHEMA`, `DROP DEFAULT`, `ADD COLUMN ... NOT NULL`
without a default, `ADD CHECK ... NOT VALID`, `DROP VIEW`, `DROP TYPE` or
`RENAME VALUE`. Passing the guard does not make a change backward compatible;
the review still has to. Shipped migrations are frozen and exempt; never raise
the threshold to exempt a new file. Revokes, routine, view and type removals,
`SET SCHEMA` and dynamic DDL are the previous-release guard's, below.

### Previous-release dependencies

`bun run check:migration-previous-release`
(`scripts/check-migration-previous-release.ts`) runs in CI on every migration
change. A rolling migration runs before the rollout, while earlier releases
still serve, so it must not remove anything their readiness requires. The guard
reads the runtime posture of **every release that may still be serving** from
that release's own source: `packages/db/src/runtime-posture.ts` (with
`runtime-posture-legacy-routines.json` and `role-relationships.ts`) at the
pinned production baseline, at the merge base with `origin/main`, and at every
main commit between them that changed those files, because staging and canaries
can run any main commit. Today's posture is not the judge: a change that defers
a routine and revokes it in the same PR, or in the next PR, still breaks the
releases before it. Every migration the head adds is checked; this rule has no
ordinal floor and no annotation. The guard needs the git history from the pin to
the merge base and fails in a shallow clone (`git fetch --unshallow origin`).

A rolling migration fails with `previous-release-dependency` when, after it
commits, any of those releases would lose:

- the runtime's EXECUTE on a routine its readiness requires:
  `RUNTIME_DEFINER_ROUTINES` not in `DEFERRED_RUNTIME_PRIVATE_ROUTINES`,
  `RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES`, and the other
  `*_RUNTIME_ROUTINES` and `*_CAPABILITY_ROUTINES` lists, exported or read
  from the release's source, less its `OWNER_INTERNAL_PRIVATE_ROUTINES`
  (revoked, dropped, renamed or moved, including `ALL FUNCTIONS IN SCHEMA` for
  that schema);
- the runtime's EXECUTE on a routine in its frozen legacy private inventory
  (`DECLARED_PRIVATE_ROUTINES`, less owner-internal, retired and deferred
  routines). Readiness checks these only while they exist, so revoking fails
  and dropping is left to the annotation rule below;
- PUBLIC's EXECUTE on a `RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINES`
  routine;
- a table-level privilege its `RUNTIME_TABLE_PRIVILEGES` requires, or the table
  itself (dropped, renamed or moved), unless its `RETIRING_FEATURE_TABLES` lets
  the table be absent;
- USAGE on `public` or `opengeni_private`.

SQL in DO blocks, `EXECUTE` strings (including `'...' || '...'` and
`format('%I.name ...')`) and helper routines the migration creates and calls
counts. A removal the guard cannot parse counts as dynamic (below). A revoke
the same file undoes counts as undone only when it grants the privilege back to
the same role or to PUBLIC (a `%I` role only with the same `format()`
arguments); a dropped and recreated object counts as kept only with every
required privilege granted after the create to PUBLIC or the runtime role
(`opengeni_app` or a placeholder). Revoking only from
PUBLIC is allowed except for the shared-policy predicates and schema USAGE (the
runtime holds explicit grants on everything else). An object the file itself
creates with an unconditional top-level `CREATE` (not `CREATE OR REPLACE`), and
`pg_temp` relations and routines, are new. A routine in one of the release's
`RETIRING_*_ROUTINES` sets may be dropped (not revoked) when every table of its
`RETIRING_FEATURE_TABLES` feature is gone once the migration commits, counting
tables that earlier migrations of the same change drop: readiness skips it then.
Maintenance migrations run with the fleet stopped and are exempt. The guard
fails closed when a release's posture module no longer has the exports it
reads, or when it cannot read `OWNER_INTERNAL_PRIVATE_ROUTINES` in full.

The fix is the contract phase. Release N stops needing the object: for a
definer, add it to `DEFERRED_RUNTIME_PRIVATE_ROUTINES` and make its callers
treat `insufficient_privilege` as "not yet"; for a table, stop using it and
list it in `RETIRING_FEATURE_TABLES`. A later migration removes it once no
release from the pinned production baseline to main still needs it, which in
practice means after the production pin has advanced past release N. If no
such sequence works, use maintenance with a justification.

This would have caught 1283. 1282 had granted
`opengeni_private.list_uncompacted_recording_tracks_v1(integer, text)` and
removed it from `DEFERRED_RUNTIME_PRIVATE_ROUTINES`, so the 6.13.0 binary
serving staging required its EXECUTE. 1283 put it back on the deferred list and
revoked the grant in the same change; the guard judges the revoke against the
merge base (and the posture revisions since 1282), which still required it.
Applied before the rollout, the revoke took every 6.13.0 API and worker pod
unready on staging on 10 November 2026, from 15:32 to 16:05 UTC.

From 1359, the same guard also asks for `-- contract-step:` (as for dropped
columns) on other removals static analysis cannot judge: revoking privileges
from a role other than PUBLIC on a routine the previous release's posture names
in any other contract, dropping or renaming a routine, view, materialized view,
type, domain, sequence or schema the file did not create (`RENAME VALUE`,
`RENAME ATTRIBUTE` and `DROP ATTRIBUTE` on types too), and revokes, drops or
renames the guard cannot read or whose target is built at run time. Table drops
and renames stay with the deployment-mode guard's contract-step rule.

What the guard does not model: column-level privileges, grants the previous
release rejects (its readiness also fails on excess runtime privileges and
unknown callable definers), CONNECT on the database, `DROP OWNED BY`, routines
readiness checks only through an inline list or a single constant (for example
the Site cancellation predicate PUBLIC must execute), and grants inside a
branch that never runs or inside a string that is not executed, which it still
counts as grants back. Words inside string literals (a `COMMENT` or `RAISE`
mentioning a revoke) can trigger the annotation rule. The runtime posture compatibility workflow, which runs the
pinned release's own inspector against a migrated database, remains the
end-to-end check; review is still required.

## Online-safety guard

`bun run check:migration-online-safety` checks **0888 and later**. This separate
boundary leaves the already-shipped 0786–0887 deployment-mode range frozen;
never raise it to admit a new migration. The impact-selected CI guard runs with
the other migration checks. Ordinary main PRs use targeted local tests before
merge; the full CI impact plan runs after merge, following repository policy.
`bun scripts/check-migration-online-safety.ts --audit-existing` reports the older
0786+ range without failing CI or modifying SQL.

| Rule ID | Rolling migration rule / fix |
| --- | --- |
| `nonconcurrent-index` | Existing-table indexes need `CONCURRENTLY` in a separate file with the runner's line-2 `-- opengeni:concurrent-index lock-timeout=5s` directive. |
| `constraint-validation` | Add FOREIGN KEY/CHECK constraints `NOT VALID`; validate in a separate migration. Validation after another ALTER of that table in the same file retains its strong lock through the scan and is flagged too. |
| `table-rewrite` | Flag type changes, `SET NOT NULL`, policy-listed defaults, serial/identity and stored generated columns, PRIMARY KEY/UNIQUE builds, `CLUSTER`, `VACUUM FULL`, and tablespace/access-method/logging changes. Expand/backfill/contract instead, or attach an earlier concurrent unique index with `USING INDEX`. |
| `unbatched-data` | Existing-table UPDATE/DELETE and INSERT SELECT from potentially large existing sources need a rolling or post-release batched backfill. Known single-row config changes are allowed. |
| `unannotated-contract` | DROP TABLE/COLUMN, table/column RENAME and TRUNCATE need the existing `-- contract-step:` annotation naming the earlier release that stopped using the shape, or why the previous release is unaffected. |
| `explicit-lock` | Remove explicit `LOCK [TABLE]`; explain any unavoidable lock using an exception. |
| `hot-table-lock-upgrade` | From 1890: on a hot table (`HOT_TABLES`: sessions, turns, events, credit and usage tables and similar), take EXCLUSIVE or ACCESS EXCLUSIVE before any writer-blocking lock on the same table, and SHARE or stronger before any row change, not after. Drops of foreign keys and indexes resolve through earlier files (including DO blocks and renames), and an unresolved `_fkey` drop counts as every held hot table; dynamic SQL in a DO block (quoted or dollar-quoted) is read too, and an unresolved target counts as every held hot table. |
| `hot-table-lock-timeout` | From 1890: a file that takes SHARE or stronger on a hot table must not set `lock_timeout` to 0, `DEFAULT`, `RESET` it, or above 5 s. |
| `maintenance-concurrent-index` | Move concurrent builds outside the parked window, into a rolling migration. |
| `maintenance-batched-backfill` | Move batches into a rolling or post-release migration. |
| `maintenance-unbatched-data` | Split large-table data work from the short maintenance cutover; run a rolling or post-release batched backfill. |

Every online-safety rule can be overridden with a reason of **at least six
words**, not a placeholder, in the leading comment block. Repeat the header for
each rule; it never silences other rules. Keep runner directives on line 2:

```sql
-- deployment-mode: rolling
-- contract-step: release 1.2 stopped nullable writes and installed the fill trigger.
-- online-safety-exception: table-rewrite: Migration 0888 validated the existing column's IS NOT NULL check.
ALTER TABLE example ALTER COLUMN value SET NOT NULL;
```

The lint deliberately does not infer validated NOT NULL checks; explain that
proof with `table-rewrite`. PRIMARY KEY attachment is also flagged because it
can scan nullable columns even when an index already exists. An online-safety
exception does **not** override
deployment-mode, contract-step, runner-directive validation, or other existing
guards. For example, the deployment-mode guard already disallows maintenance
concurrent-index directives. A `contract-step` proves compatibility, not cheap
locking: a type change can still require an online-safety exception.

This is a deterministic heuristic, not a planner or row-count estimate. All
existing tables are potentially large. A single-row exemption requires literal
equalities on every column of a known PRIMARY KEY/unique key from earlier SQL;
arbitrary WHERE clauses, LIMITs, procedural loops and joins do not prove it.
Partial/expression indexes do not supply that proof. New tables created earlier
in the same file are exempt; `IF NOT EXISTS` or conditional DO-block creation
does not prove a table is new. Catalog reads and constant SELECTs are allowed.
Quoted/schema-qualified names and nested comments are supported. Quoted routine
bodies and dynamic SQL strings are not analyzed; static SQL inside DO blocks is.
Phase directives are ordinary comments to this guard.

The heuristic does not model every PostgreSQL statement: MERGE, copies via
CREATE TABLE AS/SELECT INTO, partition operations, REINDEX and materialized-view
refreshes still need review. Comma joins and CTE/table name shadowing can hide
INSERT SELECT sources; SQL-standard BEGIN ATOMIC routine bodies are not reliably
distinguished from migration commands. Maintenance checks intentionally cover
only the three maintenance rules above, not every possible slow DDL operation.

The added-column default policy recognizes `now`, `random`, `gen_random_uuid`,
`uuid_generate_vN`/`uuid_generate_v1mc`, `uuidv4`/`uuidv7`, `nextval`, `setval`, `clock_timestamp` and
`timeofday`. It conservatively includes `now()` even though PostgreSQL treats
it as stable; unknown user-defined function volatility is not inferred. Passing
this lint is not a proof that arbitrary SQL is cheap or backward compatible.
