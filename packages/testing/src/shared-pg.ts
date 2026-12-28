import postgres from "postgres";
import { ensureContainerAndAcquire, releaseContainer } from "./shared-pg/container";
import {
  cloneFromTemplate,
  createDatabase,
  dropDatabaseAndRelease,
  recordDatabaseOwner,
  uniqueDbName,
} from "./shared-pg/databases";
import { reapSharedTestDatabases } from "./shared-pg/reaper-pass";
import { ADMIN_URL, APP_PASSWORD, databaseUrl } from "./shared-pg/server";
import { reaperNote } from "./shared-pg/state-files";

// ---------------------------------------------------------------------------
// Shared single-container postgres harness for the DB/API/worker integration
// tests.
//
// WHY THIS EXISTS
// ---------------
// CI runs the whole suite as one parallel `bun test` from the repo root: every
// `*.test.ts` is launched in its own process, all at once. The sandbox/BYO-compute
// integration tests each used to `docker run` their OWN pgvector container on a
// fixed host port. Under full parallelism ~15+ heavy postgres containers spun up
// simultaneously and exhausted the runner (CPU/mem/docker-daemon) — DB ops went
// slow/failed, producing wrong state and flaky assertion failures. (Some fixed
// ports also collided across files, so the second `-p PORT:5432` bind failed.)
//
// THE FIX
// -------
// All of these files now share ONE pgvector container (deterministic name +
// port), started exactly once across the parallel worker processes via a
// filesystem lock, and each test FILE gets its own freshly-created DATABASE
// inside that container. Per-database isolation preserves the previous
// per-container data isolation (separate schema + rows) while collapsing the
// concurrent-container count from ~15 to 1. A lock-guarded holder set tracks
// exact acquisitions against the current container id. The container stays up
// for the test command (and can be reused by the next command); removing and
// immediately rebinding its fixed port is racy on Docker Desktop/OrbStack.
//
// Tests connect as the NON-superuser `opengeni_app` login role (so FORCE RLS is
// genuinely enforced, exactly as before), with a separate superuser `admin`
// handle used to seed accounts/workspaces (bypassing RLS).
//
// OPENGENI_TEST_PG_URL explicitly selects an existing native PostgreSQL cluster
// with pgvector installed. It must name a superuser maintenance connection:
// this harness creates isolated test databases and restricted roles there, but
// never starts/stops the server or changes the supplied maintenance database.
//
// REAPING ORPHANS
// ---------------
// A test process that is killed or crashes never drops its database, and the
// server outlives every run, so orphans used to pile up until the disk filled.
// Every database the harness creates now carries its owner (host, boot id, pid
// namespace, pid, process start time) as its database comment. Cleanup is part
// of every run's own lifecycle: a test process's acquisition starts one
// cleanup pass inside that process (at most one pass at a time per state
// directory; logic in reapOrphanedTestDatabases), and its last release waits
// for the pass for up to REAPER_RELEASE_GRACE_MS before asking it to stop at
// its next step. A stopped or killed pass resumes with the next run's
// acquisition. It never runs as a separate process, which `bun test
// --no-orphans` would kill as soon as the test file finishes. It drops,
// without FORCE:
//   - per-test `og_<label>_<12 hex>` databases with no connections whose owner
//     provably died on this machine (also any owner from before the machine's
//     last reboot, for the loopback Docker fixture);
//   - unowned ones (older checkouts) idle with no connections and no new
//     client sessions across a 15-minute window of reaper passes, and ones whose
//     owner it cannot check (another host or pid namespace) across 6 hours;
//   - migrated templates no run has used for 6 hours beyond the 10 most
//     recently used, any template unused for 7 days, and templates only older
//     checkouts use after 2 days, a few per pass, never this checkout's own.
//     Every clone stamps its template with a last-used time (at most hourly).
//     OPENGENI_TEST_PG_PRUNE_TEMPLATES=0 leaves templates untouched. A clone
//     whose template vanished rebuilds it under the lock either way.
// A database with any other comment is kept: retainTestDatabase() marks one a
// caller deliberately leaves behind. Reaping is best effort: it never blocks
// or fails a test, and its notes go to `reaper.log` in the state directory.
// `bun packages/testing/src/shared-pg.ts --reap [--dry-run]` runs one pass by
// hand. OPENGENI_TEST_PG_REAP=0 turns it off; it is off under CI (fresh
// machines) unless OPENGENI_TEST_PG_REAP=1.
// ---------------------------------------------------------------------------

export {
  sharedTestContainerSpec,
  sharedTestContainerRunArgs,
  sharedTestContainerNeedsReplacement,
} from "./shared-pg/container";
export { retainTestDatabase } from "./shared-pg/databases";
export {
  DB_OWNER_COMMENT_PREFIX,
  DB_RETAINED_COMMENT,
  TEMPLATE_COMMENT_PREFIX,
  type ProcessIdentity,
  type DatabaseOwner,
  currentProcessIdentity,
  processStartTime,
  currentDatabaseOwner,
  databaseOwnerComment,
  parseDatabaseOwnerComment,
  type OwnerStatus,
  ownerStatus,
  type TemplateStamp,
  templateStampComment,
  parseTemplateStamp,
  quoteIdent,
  quoteLiteral,
  isPerTestDatabaseName,
} from "./shared-pg/ownership";
export {
  type ReapOptions,
  type ReapResult,
  DEFAULT_IDLE_WINDOW_MS,
  DEFAULT_TEMPLATE_RETENTION_MS,
  DEFAULT_TEMPLATE_KEEP,
  DEFAULT_TEMPLATE_REAPER_STAMP_RETENTION_MS,
  DEFAULT_MAX_TEMPLATE_DROPS,
  DEFAULT_FOREIGN_IDLE_WINDOW_MS,
  DEFAULT_TEMPLATE_MIN_IDLE_MS,
  DEFAULT_UNOWNED_ROLE_IDLE_WINDOW_MS,
} from "./shared-pg/reap-options";
export * from "./shared-pg/reaper";
export { reapSharedTestDatabases } from "./shared-pg/reaper-pass";
export {
  SCRATCH_ROLE_PATTERN,
  scratchRolePattern,
  isScratchTestRoleName,
  scrubScratchRoleGrants,
  detachDeadScratchRoles,
  recordTestRoleOwner,
  isTemplateDatabaseName,
} from "./shared-pg/scratch-roles";
export { SHARED_TEST_PG_IMAGE } from "./shared-pg/server";
export {
  sharedTestTemplateName,
  checkoutTemplateDbName,
  templateSourceFiles,
  templatePruningEnabled,
} from "./shared-pg/template";

export type SharedTestDatabase = {
  /** Superuser connection scoped to this file's own database (bypasses RLS). */
  admin: postgres.Sql;
  /** Superuser URL for this file's database (e.g. to pass to migrate()). */
  adminUrl: string;
  /** opengeni_app (non-superuser) URL for createDb() — FORCE RLS applies. */
  appUrl: string;
  /** Release this file's exact holder and close its admin pool. */
  release: () => Promise<void>;
};

export type BlankTestDatabase = {
  /** Superuser URL for this file's pristine (un-migrated) database. */
  databaseUrl: string;
  /**
   * The shared cluster's real app-role password. Pass this to `provisionRoles`
   * instead of rotating the cluster-wide `opengeni_app` role from one test.
   */
  appPassword?: string;
  /** Release this file's handle: drops the database + decrements the refcount. */
  release: () => Promise<void>;
};

export type OwnerMigratedTestDatabase = {
  /**
   * URL of the NOSUPERUSER NOBYPASSRLS role that OWNS this database. Drive
   * `migrate()` through this URL to reproduce Opengeni's production migration
   * principal, for whom `FORCE ROW LEVEL SECURITY` genuinely engages.
   */
  ownerUrl: string;
  /** Name of that owner role (useful for catalog assertions). */
  ownerRole: string;
  /** Superuser URL for the same database — seeding + RLS-free ground truth. */
  adminUrl: string;
  /** Superuser pool scoped to the same database. */
  admin: postgres.Sql;
  /**
   * The password the shared container's `opengeni_app` role actually has.
   *
   * PostgreSQL roles are CLUSTER-wide, not per-database, so `provisionRoles`
   * with `rlsStrategy: "force"` issues `ALTER ROLE opengeni_app … PASSWORD` that
   * takes effect for EVERY database in the container - including the shared
   * template every other test file connects to. Passing a fresh password there
   * makes concurrent shared-harness tests fail `28P01`, and passes in isolation,
   * so pass this value instead and keep the ALTER an idempotent re-assertion.
   */
  appPassword: string;
  /** Drops the database, then the owner role, and decrements the refcount. */
  release: () => Promise<void>;
};

/**
 * Acquire a fresh, fully-migrated database in the shared container for the
 * calling test file. Returns `null` if docker is unavailable so the caller can
 * skip, unless OPENGENI_REQUIRE_REAL_DB=1 makes missing PostgreSQL fatal.
 * OPENGENI_TEST_PG_URL opts into an existing PostgreSQL test cluster instead;
 * an unavailable native fixture throws rather than falling back to Docker.
 *
 * The returned database has: the full migration chain applied, the
 * `opengeni_app` role GRANTed on its public/opengeni_private schemas, and a
 * superuser `admin` handle scoped to it. Call `release()` in afterAll.
 */
export async function acquireSharedTestDatabase(
  label = "test",
): Promise<SharedTestDatabase | null> {
  const acquired = await ensureContainerAndAcquire();
  if (!acquired) {
    return null;
  }
  const dbName = uniqueDbName(label);
  const adminUrl = databaseUrl(dbName);
  const appUrl = databaseUrl(dbName, "opengeni_app", APP_PASSWORD);

  try {
    // Clone this file's database from the once-migrated template. Postgres does a
    // file-level copy, so the fully-migrated schema + opengeni_app grants land in
    // ~100ms instead of replaying the whole migration chain per file.
    await cloneFromTemplate(dbName);

    const admin = postgres(adminUrl, { max: 4 });

    let released = false;
    return {
      admin,
      adminUrl,
      appUrl,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        await admin.end().catch(() => undefined);
        await dropDatabaseAndRelease(dbName, acquired);
      },
    };
  } catch (err) {
    await releaseContainer(acquired).catch(() => undefined);
    throw err;
  }
}

/**
 * Grant the runtime role what a migration withholds until the previous
 * release knows it (runtime-posture DEFERRED_RUNTIME_PRIVATE_ROUTINES):
 * EXECUTE on the personal-machine owner lookup (0978), the held browser
 * routines (1002), the secret history scrub's reader and cell writer (1091),
 * the agent call and native push v2 routines (1107), the lock-free external
 * identity read (1172), the names-only member list (1211) and the inventory
 * of meeting tracks not yet kept compact (1240, withheld again by 1283; 1361 grants it). Tests that
 * exercise them run as they will once they are granted.
 */
export async function grantDeferredRuntimeAccess(
  admin: postgres.Sql,
  role = "opengeni_app",
): Promise<void> {
  const grantee = `"${role.replaceAll('"', '""')}"`;
  await admin.unsafe(`
    GRANT EXECUTE ON FUNCTION opengeni_private.session_machine_owner_subject_v1(uuid, uuid, uuid)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.redact_session_secret_cells_v1(uuid, text, jsonb)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.read_external_identity_v1(uuid, text, text)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION
      opengeni_private.native_push_device_v2(text),
      opengeni_private.register_native_push_device_v2(text, text, text, text, text, text[], text),
      opengeni_private.claim_native_push_deliveries_v2(uuid, integer, integer),
      opengeni_private.agent_call_device_count_v1(text, boolean),
      opengeni_private.agent_call_ringing_v1(text),
      opengeni_private.ring_agent_call_v1(uuid, boolean)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.list_organization_member_names_v1(uuid)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.list_uncompacted_recording_tracks_v1(integer, text)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION opengeni_private.end_agent_call_rings_v1(uuid)
      TO ${grantee};
    GRANT EXECUTE ON FUNCTION
      opengeni_private.cold_sandboxes_of_archived_chats_v1(integer, uuid, uuid, integer)
      TO ${grantee};
  `);
}

/**
 * Applies a workspace's queued allowance debits and unbilled usage (2020) to
 * the private counters, grants and video allocations, as the worker's fold
 * does, so a test can read those tables directly. Allowance reads through
 * usage_allowance_command include the queue already.
 */
export async function foldUsageAllowances(admin: postgres.Sql, workspaceId: string): Promise<void> {
  await admin.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${workspaceId}`}, 0))`;
    await tx`select fold_usage_allowance_pending(w.account_id, w.id, null)
      from workspaces w where w.id = ${workspaceId}::uuid`;
  });
}

/**
 * Acquire a fresh, PRISTINE (un-migrated, no app role grants) database in the
 * shared container. For tests that drive the migration chain themselves (e.g.
 * applying individual .sql files to assert a single migration's behaviour). The
 * caller owns connecting to `databaseUrl` (as the superuser) and applying
 * whatever schema it wants. Returns `null` if docker is unavailable, unless
 * OPENGENI_REQUIRE_REAL_DB=1 requires failure; an explicit
 * OPENGENI_TEST_PG_URL selects the native fixture and fails if unavailable.
 */
export async function acquireBlankTestDatabase(label = "blank"): Promise<BlankTestDatabase | null> {
  const acquired = await ensureContainerAndAcquire();
  if (!acquired) {
    return null;
  }

  // Tests of one migration start from an old prefix, seed rows and upgrade over
  // open connections. No release runs beside them, so say so to the runner.
  process.env.OPENGENI_MIGRATION_SERVICES_STOPPED ??= "true";
  const dbName = uniqueDbName(label);
  const url = databaseUrl(dbName);

  try {
    await createDatabase(dbName);
    let released = false;
    return {
      databaseUrl: url,
      appPassword: APP_PASSWORD,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        await dropDatabaseAndRelease(dbName, acquired);
      },
    };
  } catch (err) {
    await releaseContainer(acquired).catch(() => undefined);
    throw err;
  }
}

/**
 * Acquire a fresh, pristine database whose OWNER is a dedicated
 * `NOSUPERUSER NOBYPASSRLS` login role - Opengeni's documented production
 * migration principal (`docs/deployment.md`).
 *
 * Why this exists: `acquireSharedTestDatabase` and
 * `acquireBlankTestDatabase` both hand out the container SUPERUSER, for whom
 * `FORCE ROW LEVEL SECURITY` never engages. A migration-time backfill over a
 * FORCE-RLS table therefore looks correct in CI while matching ZERO rows on a
 * real deployment, because FORCE RLS binds the table owner and no tenant GUC is
 * set during a migration. Drive `migrate()` through `ownerUrl` to reproduce the
 * real boundary; seed fixtures and read ground truth through `admin`.
 *
 * The superuser pre-installs `pgcrypto` and `vector` (a non-superuser owner
 * cannot `CREATE EXTENSION`), exactly as a managed-Postgres operator does, and
 * grants the owner `CREATE, USAGE` on `public`. Returns `null` when docker is
 * unavailable so callers can skip, unless OPENGENI_REQUIRE_REAL_DB=1 requires
 * failure. OPENGENI_TEST_PG_URL uses the same role and
 * extension posture on an existing native test cluster without Docker.
 */
export async function acquireOwnerMigratedTestDatabase(
  label = "owner-migrated",
): Promise<OwnerMigratedTestDatabase | null> {
  const acquired = await ensureContainerAndAcquire();
  if (!acquired) {
    return null;
  }

  const dbName = uniqueDbName(label);
  const ownerRole = `${dbName}_owner`.slice(0, 63);
  const ownerPassword = crypto.randomUUID().replace(/-/g, "");
  const adminUrl = databaseUrl(dbName);
  const ownerUrl = databaseUrl(dbName, ownerRole, ownerPassword);

  const root = postgres(ADMIN_URL, { max: 1 });
  let admin: postgres.Sql | null = null;
  try {
    // NOCREATEROLE/NOCREATEDB/NOREPLICATION mirror `provision-roles`' posture for
    // the app role; the owner additionally needs nothing beyond object ownership
    // because the superuser creates the database and the extensions for it.
    await root.unsafe(
      `CREATE ROLE "${ownerRole}" WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE
         NOCREATEDB NOREPLICATION PASSWORD '${ownerPassword}'`,
    );
    await root.unsafe(`CREATE DATABASE "${dbName}" OWNER "${ownerRole}"`);
    await recordDatabaseOwner(root, dbName);
    await root.end().catch(() => undefined);

    admin = postgres(adminUrl, { max: 2 });
    await admin.unsafe(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
    await admin.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
    await admin.unsafe(`GRANT CREATE, USAGE ON SCHEMA public TO "${ownerRole}"`);

    let released = false;
    return {
      ownerUrl,
      ownerRole,
      adminUrl,
      admin,
      appPassword: APP_PASSWORD,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        await admin?.end().catch(() => undefined);
        // The database must go first: a role cannot be dropped while it owns one.
        await dropDatabaseAndRelease(dbName, acquired);
        const dropper = postgres(ADMIN_URL, { max: 1 });
        await dropper.unsafe(`DROP ROLE IF EXISTS "${ownerRole}"`).catch(() => undefined);
        await dropper.end().catch(() => undefined);
      },
    };
  } catch (err) {
    await admin?.end().catch(() => undefined);
    await root.end().catch(() => undefined);
    const cleanup = postgres(ADMIN_URL, { max: 1 });
    await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await cleanup.unsafe(`DROP ROLE IF EXISTS "${ownerRole}"`).catch(() => undefined);
    await cleanup.end().catch(() => undefined);
    await releaseContainer(acquired).catch(() => undefined);
    throw err;
  }
}

export type RestrictedRuntimeTestDatabase = {
  /** Dedicated data schema the migration owner migrated into. */
  schema: string;
  /** opengeni_app URL; pass `{ searchPath: schema }` to createDb. */
  appUrl: string;
  /** Non-superuser migration owner URL; set `search_path` to `schema`. */
  ownerUrl: string;
  /** Superuser pool on the same database with `search_path` set to the schema. */
  admin: postgres.Sql;
  /** Superuser URL for the same database (e.g. for a child process); set `search_path` to `schema`. */
  adminUrl: string;
  /** Name of the NOSUPERUSER NOBYPASSRLS migration owner. */
  ownerRole: string;
  release: () => Promise<void>;
};

/**
 * The production database posture in one call: a NOSUPERUSER NOBYPASSRLS
 * migration owner, a dedicated (non-public) data schema migrated by that
 * owner, and the restricted application role provisioned with FORCE RLS.
 * SECURITY DEFINER routines then run as a role that FORCE RLS binds, exactly
 * as deployed, unlike the superuser-owned shared template. Returns null when
 * no test PostgreSQL is available.
 */
export async function acquireRestrictedRuntimeTestDatabase(
  label = "restricted-runtime",
  schema = "og_data",
): Promise<RestrictedRuntimeTestDatabase | null> {
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(schema)) throw new Error("Invalid test schema name");
  const owner = await acquireOwnerMigratedTestDatabase(label);
  if (!owner) return null;
  let admin: postgres.Sql | null = null;
  try {
    const { migrate } = await import("@opengeni/db/migrate");
    const { provisionRoles } = await import("@opengeni/db/provision-roles");
    await owner.admin.unsafe(
      `CREATE SCHEMA IF NOT EXISTS ${schema} AUTHORIZATION "${owner.ownerRole}"`,
    );
    await owner.admin.unsafe(`ALTER EXTENSION vector SET SCHEMA ${schema}`);
    await migrate(owner.ownerUrl, schema, { applicationDatabaseRoles: ["opengeni_app"] });
    await provisionRoles(owner.adminUrl, {
      targetSchema: schema,
      appRole: "opengeni_app",
      appPassword: owner.appPassword,
      rlsStrategy: "force",
    });
    const appUrl = new URL(owner.adminUrl);
    appUrl.username = "opengeni_app";
    appUrl.password = owner.appPassword;
    admin = postgres(owner.adminUrl, { max: 4, connection: { search_path: schema } });
    const pool = admin;
    return {
      schema,
      appUrl: appUrl.toString(),
      ownerUrl: owner.ownerUrl,
      admin: pool,
      adminUrl: owner.adminUrl,
      ownerRole: owner.ownerRole,
      release: async () => {
        await pool.end().catch(() => undefined);
        await owner.release();
      },
    };
  } catch (error) {
    await admin?.end().catch(() => undefined);
    await owner.release();
    throw error;
  }
}

// Manual entry point: `bun packages/testing/src/shared-pg.ts --reap [--dry-run]`.
if (import.meta.main && process.argv.includes("--reap")) {
  const dryRun = process.argv.includes("--dry-run");
  await reapSharedTestDatabases({ dryRun }).then(
    (result) => {
      if (dryRun) console.log(JSON.stringify(result, null, 2));
    },
    (error: unknown) => reaperNote(`reaper failed: ${String(error)}`),
  );
  process.exit(0);
}
