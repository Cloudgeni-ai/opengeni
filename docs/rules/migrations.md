# Database migrations: rules

Read this before you change this area. Background: `docs/migrations-expand-contract.md` and `docs/force-rls-migration-backfills.md`.

## Every migration

Every new SQL migration must declare its reviewed production path on line 1: `-- deployment-mode: rolling` for online-compatible expand-and-contract work, or `-- deployment-mode: maintenance` for an incompatible one-way cutover. Rolling is the default: one maintenance migration drains every API, control and turn worker for its whole release. A new maintenance migration must carry `-- maintenance-justification: <why no expand/contract sequence works>` in its leading comment block, and a rolling migration that drops, renames, retypes or sets NOT NULL on an existing table must carry `-- contract-step: <migration or PR after which nothing uses the old shape, or why the previous release is unaffected>`; `bun run check:migration-deployment-mode` is the CI guard. A rolling migration runs while earlier releases still serve, so it must never revoke, drop or rename a routine grant, table privilege or schema USAGE that their runtime posture requires (definer, capability and public-predicate routines, `RUNTIME_TABLE_PRIVILEGES`); stop needing it in one release and remove it in a later one. `bun run check:migration-previous-release` judges added migrations against the posture of the pinned production baseline, the main merge base and every posture revision between them. Follow [`docs/migrations-expand-contract.md`](../migrations-expand-contract.md). Shipped migrations are immutable: `bun run check:migration-immutability` (a CI guard) fails when a head edits, renames or deletes one; add a new migration instead.

A migration that gives, changes or takes a runtime right on a table or routine
calls `opengeni_private.declare_runtime_access`, which grants and records it
(`docs/migrations-expand-contract.md#declaring-runtime-access`). Runtime posture
accepts an object newer than the binary only when its rights are declared and its
shape is safe; it accepts no change to a known contract.
Such a migration needs a number above 2151, where the contract starts.
Run the pinned previous-binary readiness test for schema changes and keep its
production baseline advancement separate from migration PRs. The initial pin
is bootstrap evidence until this compatibility binary ships; see
`docs/migrations-expand-contract.md#pinned-previous-binary-readiness`.

Session tenancy uses a workspace advisory fence: database triggers reject
every hot-table mutation unless the acting backend already holds that
workspace's fence.

**A migration never waits for an advisory lock after taking a table lock.** Application transactions take the workspace fence before they lock rows, and `ALTER TABLE` (including `NO FORCE ROW LEVEL SECURITY`), `LOCK TABLE`, plain `CREATE INDEX` and `CREATE TRIGGER` hold their lock until the migration commits. Taking a fence after one of them deadlocks with live traffic during a rolling deploy, and PostgreSQL aborts the application transactions in the cycle. Take every fence before the first table lock, or rely on the table locks you hold (they already exclude every other reader and writer of those tables) and take no fence; if a fence-checking trigger fires on the migration's own write, disable it inside that window. `bun run check:migration-lock-order` is the CI guard; never add to its grandfathered list.

**A migration takes its strongest lock on a hot table first.** A foreign key, trigger or plain index on a table every session or turn writes (`HOT_TABLES` in `scripts/migration-online-safety.ts`) blocks its writers until commit; a policy, `ALTER TABLE`, `DROP TRIGGER`, or a drop of a foreign key to it or an index on it later in the same file then waits for ACCESS EXCLUSIVE behind readers that will write, and PostgreSQL aborts either the application's write or the migration (row changes followed by a SHARE or stronger lock do the same). Put the strongest statement first or split the file. The ordinary runner bounds each lock wait at 300 ms and reruns a file that timed out or lost a deadlock (the last attempt waits up to 5 s); a file that sets its own `lock_timeout` gets one wait of that length after a lock timeout, so prefer leaving it to the runner, and never set a `lock_timeout` above 5 s, unlimited or reset on a hot table. `hot-table-lock-upgrade` and `hot-table-lock-timeout` in `bun run check:migration-online-safety` are the CI guard. `DROP TRIGGER` or `DROP POLICY … IF EXISTS` takes no lock when the object is missing, so for a new trigger or policy it does not count as the strongest statement. Shipped files with the old shape (1890 and 1941) are listed in `LOCK_FIRST_MIGRATIONS`, which makes the runner lock the table first; never add an unshipped file there.

**A migration-time backfill over a FORCE-RLS table must open the owner-only posture window.** `FORCE ROW LEVEL SECURITY` binds the table _owner_, and Opengeni migrates as a NON-superuser owner without `BYPASSRLS`, with no tenant GUC set. A bare `UPDATE`/`DELETE`/`INSERT ... SELECT`/`DO $$` backfill therefore matches **zero rows and reports success**, and an `IF EXISTS ... RAISE EXCEPTION` preflight certifies a cutover it cannot see. Wrap the statement in `ALTER TABLE "t" NO FORCE ROW LEVEL SECURITY; ... ALTER TABLE "t" FORCE ROW LEVEL SECURITY;` (relaxes only the owner; the app role stays policy-bound; the file is one implicit transaction), set the tenant GUC around it, or use an RLS-immune `ADD COLUMN ... NOT NULL DEFAULT`. `VALIDATE CONSTRAINT`, `SET NOT NULL`, unique-index builds, and RI checks _do_ see every row — which is why a CHECK that evaluates to NULL (and therefore passes) is the trap. `bun run check:migration-rls-backfills` is the CI guard; migration bytes are frozen, so never add to its grandfathered lists. Drive `migrate()` through `acquireOwnerMigratedTestDatabase` to test this boundary. See [`docs/force-rls-migration-backfills.md`](../force-rls-migration-backfills.md).

**Declare an owner-only policy `TO` the owner.** A permissive policy that starts with `CURRENT_USER = <owner> AND` admits nobody else, but declared for `PUBLIC` it is copied into every stored plan of the application role that touches the table, in every connection. `sessions` policies cost most: the visibility probe copies them into the plans of about 90 child tables. Keep the owner condition in the expression as well. One such policy of `sessions` (`session_ownership_capability_write`) stays declared for everyone on purpose: with only the tenant policy left, the account and workspace become index conditions in every read of the table, and PostgreSQL then picks plans that read a whole workspace. `packages/db/test/sessions-owner-policies-postgres.test.ts` guards `sessions`.

A migration that adds runtime tables records how many fall into each privilege class in its own `packages/db/test/runtime-posture-migrations/<slug>.ts` entry (the migration's file name without ordinal and `.sql`), never by appending to the counts in `runtime-posture.test.ts`, so parallel migration PRs do not conflict there.

## Ordinals

Migration ordinals are taken from a shared linear ledger, so two candidates that each add the next free ordinal collide when the first one merges. The migrator orders by full file name and tolerates that, but harness stamps and docs pin the ordinal, so a colliding candidate must move to the next free ordinal as one source revision. Do it mechanically: `bun run migration:renumber <ordinal|basename> --next` (add `--also <path>` for docs/changesets that name the migration by number only; `--dry-run` shows the plan) renames the SQL and its `packages/db/test/migration-<ordinal>-*.test.ts` companions and rewrites every reference; `bun run check:migration-ordinals` (a CI guard) fails with that exact command when a head migration reuses an ordinal already on `main`.

Already-published duplicate ordinals are immutable history, not renumber
candidates: `schema_migrations.name` is the full SQL filename. The ordinal
guard accepts a duplicate group only when all its names already coexist on
one checked protected base (`origin/main` or `origin/production`, never a custom
`--base`). New migrations must still take the next free ordinal, and
unpublished collisions must still be renumbered before merge.

## Past cutovers

- **Document authority migration 0165 is a drained protocol cutover.** Stop every API and worker, close all `document-index-*` Temporal workflows, and settle every queued/indexing document before migrating; the migration rejects both live `opengeni_app` sessions and an undrained document queue. After it commits, never start an old image. Every new direct or Temporal indexing input carries the exact immutable authority tuple, while rolling migration 0167 permits only bounded historical three-field Temporal replay: resolve the stored immutable tuple under exact account/workspace RLS before any write, and reject every partial or mismatched supplied tuple. Publishing organization-authority content requires an exact account-admin grant rather than workspace-admin expansion.
