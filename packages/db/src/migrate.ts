import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { databaseServiceName, plainApplicationName } from "./application-name";
import {
  assertDatabaseUrl,
  assertSandboxBackendNotRetired,
  assertUpgradeWorkloadsSandboxBackendNotRetired,
} from "@opengeni/config";
import { databaseBootConnectOptions } from "./boot-connect";
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as databaseSchema from "./schema";
import { BASELINE_MIGRATIONS, SQUASHED_MIGRATIONS } from "./migration-baseline";
import {
  LOCK_FIRST_MIGRATIONS,
  ORDINARY_MIGRATION_LOCK_ATTEMPTS,
  ORDINARY_MIGRATION_FINAL_LOCK_TIMEOUT,
  ORDINARY_MIGRATION_LOCK_RETRY_MS,
  ORDINARY_MIGRATION_LOCK_TIMEOUT,
} from "./migration-lock-plans";
import { stripComments } from "./migration-sql";
import { acquireUpgradeLock, assertUpgradeLockHeld } from "./migration-upgrade-lock";
import {
  RELEASE_DIRECTIVE,
  compareExtensionVersions,
  isExtensionRequirementLine,
  migrationExtensionRequirement,
  migrationDeploymentMode,
  migrationPhaseFromArgs,
  migrationReleaseDirectives,
  ordinaryMigrationIsPostureInert,
  parseMigrationPhase,
  partitionMigrationPhases,
  type MigrationDeploymentMode,
  type MigrationExtensionRequirement,
  type MigrationPhase,
  type MigrationPhases,
} from "./migration-phases";
import { assertEarlierReleasesRan, missingEarlierReleases } from "./migration-earlier-releases";
export { migrationDeploymentMode } from "./migration-phases";
export type { MigrationDeploymentMode } from "./migration-phases";
import {
  migrateInterruptedTurnRetirement,
  parseInterruptedTurnRetirementManifest,
  type InterruptedTurnRetirementManifest,
} from "./interrupted-turn-retirement-migration";

const DEFAULT_DATABASE_URL = "postgres://opengeni:opengeni@127.0.0.1:5432/opengeni";
const DEFAULT_MAX_NESTED_AGENT_DEPTH = 3;
const MAX_NESTED_AGENT_DEPTH = 2_147_483_647;
const DEFAULT_APPLICATION_DATABASE_ROLE = "opengeni_app";
const MIGRATION_APPLICATION_ROLES_SETTING = "opengeni.migration_application_roles";
/** The database function that declares and grants runtime access reads the setting itself. */
const RUNTIME_ACCESS_WRITER = "opengeni_private.declare_runtime_access";
const MAX_MIGRATION_APPLICATION_ROLES = 16;
const batchedBackfillDirective =
  /^-- opengeni:batched-backfill batch-size=(\d+) lock-timeout=(\d+(?:ms|s|min)) statement-timeout=(\d+(?:ms|s|min))$/;
/**
 * Transaction-local settings a batched backfill over a FORCE-RLS table needs
 * to see its rows as the migration owner (docs/force-rls-migration-backfills.md).
 * Closed per file: each value opens only that file's own owner policy arm.
 */
const BATCHED_BACKFILL_SETTINGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // organization_memberships' organization_tenancy_lifecycle policy arm.
  "1232_personal_workspace_owner_membership_backfill.sql": {
    "opengeni.organization_tenancy_lifecycle": "organization_membership_lifecycle",
  },
  "1242_billing_credit_recipients_backfill.sql": {
    "opengeni.organization_tenancy_lifecycle": "organization_membership_lifecycle",
  },
  // credit_ledger_entries' credit_spend_source_backfill_* owner policy arms (1881).
  "1883_credit_spend_source_backfill.sql": {
    "opengeni.credit_spend_source_backfill": "1883_credit_spend_source_backfill.sql",
  },
  "1891_session_opening_search_backfill.sql": {
    "opengeni.session_opening_search_backfill": "1",
  },
  // sessions' owner-only sessions_scheduled_task_id_backfill policy (1924-1927).
  "1926_sessions_scheduled_task_id_backfill.sql": {
    "opengeni.sessions_scheduled_task_id_backfill": "1",
  },
  // session_events' and sessions' owner-only notification origin policies
  // (2029-2030); the origin it adds holds only plain identifiers, so each row
  // keeps its payload codec version.
  "2032_session_notification_origin_backfill.sql": {
    "opengeni.session_notification_origin_backfill": "1",
    "opengeni.lossless_content_writer": "1",
  },
  // sessions' and session_skill_sets' owner-only inline Skill backfill arms (2035-2039).
  "2043_sessions_inline_skills_backfill.sql": {
    "opengeni.sessions_inline_skills_backfill": "1",
  },
  // session_attempt_tool_catalogs' owner-only entry set backfill policy (2065)
  // and sessions' read arm (2066), which its restrictive session visibility
  // policy reads through; 2069 and 2070 drop them.
  "2068_session_attempt_tool_catalogs_entry_set_backfill.sql": {
    "opengeni.tool_catalog_entry_set_backfill": "1",
  },
  // The app data tables', schedules' and apps' owner-only
  // app_data_audience_backfill policies (2093-2099); 2102-2108 drop them.
  "2100_app_data_audience_backfill.sql": {
    "opengeni.app_data_audience_backfill": "1",
  },
  // sessions' and session_event_cursors' owner-only
  // session_project_list_key_backfill policies (2175, 2176).
  "2177_session_event_cursors_project_list_key_backfill.sql": {
    "opengeni.session_project_list_key_backfill": "1",
  },
};
/**
 * Shipped files whose own body must not run on a database that has not
 * applied them yet, each mapped to the later shipped file that replaces it.
 * Migration files never change once merged (migration-immutability), so a
 * defect such as a long lock in a file that already shipped cannot be fixed in
 * place, and a later migration alone comes too late for a database still
 * about to apply it. When such a file is pending and its replacement ships in
 * the same directory, the runner executes the replacement's body in its
 * place, at its position, and records it under its own name; the
 * replacement then runs again at its own position. A replacement is
 * therefore idempotent and reproduces the superseded file's schema, so files
 * between the two find what they expect and a database that applied the
 * original converges to the same state. A directory without the replacement
 * (an older chain) runs the original. See docs/migrations-expand-contract.md,
 * "Superseded migrations".
 */
export const SUPERSEDED_MIGRATIONS: Readonly<Record<string, string>> = {
  // Its backfill held ACCESS EXCLUSIVE on seven FORCE-RLS tables, including
  // scheduled_tasks and workspace_artifacts, for the whole scan; 2092 is its
  // schema alone and 2093-2108 backfill in batches.
  "2088_app_data_audience_and_server_grants.sql": "2092_app_data_audience_schema.sql",
};

/** The body the runner executes for a pending `file` of `migrationsDir`. */
async function pendingMigrationSource(
  migrationsDir: string,
  file: string,
  shipped: ReadonlySet<string>,
): Promise<string> {
  const replacement = SUPERSEDED_MIGRATIONS[file];
  const source = replacement !== undefined && shipped.has(replacement) ? replacement : file;
  return await readFile(join(migrationsDir, source), "utf8");
}
const concurrentIndexDirective =
  /^-- opengeni:concurrent-index lock-timeout=(\d+(?:ms|s|min))(?: maintenance-work-mem=(\d+(?:kB|MB|GB)))?$/;
const concurrentIndexStatement =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:(IF\s+NOT\s+EXISTS)\s+)?(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_]*))\s+ON\s+(?:ONLY\s+)?(?:(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_]*))\s*\.\s*)?/is;
const concurrentIndexDropStatement =
  /^DROP\s+INDEX\s+CONCURRENTLY\s+(?:(IF\s+EXISTS)\s+)?(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_]*))$/is;
export interface ConcurrentIndexMigration {
  action: "create" | "drop";
  indexName: string;
  /**
   * The schema the table is qualified with (an index lives in its table's
   * schema); null for an unqualified table, which is in the current schema.
   * A drop names no table and is always in the current schema.
   */
  tableSchema: string | null;
  /** Historical directive metadata; concurrent builds must wait for old snapshots. */
  lockTimeout: string;
  /**
   * `maintenance_work_mem` for this build only, when the directive sets it; the
   * connection's own value otherwise.
   */
  maintenanceWorkMem: string | null;
  statement: string;
}

export type MigrationRuntimeOptions = {
  /** Read migration files from this directory instead of the shipped ones. */
  migrationsDirectory?: string;
  /** Cumulative execution: pre; pre + maintenance; or everything (default). */
  phase?: MigrationPhase;
  /** Called after successful execution and policy reconciliation, under the lock. */
  onPhaseComplete?: (result: MigrationPhaseResult) => void;
  /** Explicit historical retirement of interrupted turns, never inferred from
   * Pause or row age. The exact version/sequence-fenced manifest runs before
   * pending migrations and needs an existing Opengeni database. */
  interruptedTurnRetirement?: InterruptedTurnRetirementManifest;
  maxNestedAgentDepth?: number;
  /**
   * For managed Postgres where an administrator preinstalls pgvector but the
   * migration owner cannot execute CREATE EXTENSION, verify the public vector
   * type and omit only the baseline's exact vector installation statement. The
   * default executes the shipped baseline verbatim.
   */
  preinstalledVector?: boolean;
  /**
   * The operator has stopped every Opengeni service on this database, so a
   * migration that needs an earlier release to have run first may apply. Only
   * needed when something else stays connected to the database: without other
   * connections the runner sees by itself that nothing runs.
   */
  servicesStopped?: boolean;
  /**
   * Exact database login roles that may run an Opengeni API or worker against
   * this target. Maintenance cutovers use this list to reject a live mixed-
   * version fleet, and rolling ACL migrations use it to preserve old-binary
   * readiness until later role provisioning converges. Dedicated-schema and
   * custom-role deployments must supply it.
   */
  applicationDatabaseRoles?: string[];
};

type DeploymentDepthPolicy = {
  maxNestedAgentDepth: number;
  source: "deployment" | "default";
};

const baselineParts = new Set(BASELINE_MIGRATIONS);
const SHIPPED_MIGRATIONS_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");

/**
 * How a ledger relates to the baseline (see migration-baseline.ts): `started`
 * lists at least one part (the rest, if any, apply as pending migrations),
 * `adopt` lists every file the baseline replaced, and `fresh` lists none of
 * them, so the parts run.
 */
function baselineState(applied: ReadonlySet<string>): "started" | "adopt" | "fresh" {
  if (BASELINE_MIGRATIONS.some((name) => applied.has(name))) return "started";
  const missing = SQUASHED_MIGRATIONS.filter((name) => !applied.has(name));
  if (missing.length === 0) return "adopt";
  if (missing.length === SQUASHED_MIGRATIONS.length) return "fresh";
  throw new Error(
    `This database applied only part of migrations 0000-0977 (missing ${missing[0]} and ` +
      `${missing.length - 1} more). Upgrade it with the last Opengeni release that ships ` +
      `those files individually, then run this release's migrations.`,
  );
}

/** A bare Postgres identifier (schema/role name) safe to interpolate into DDL. */
function assertIdentifier(name: string, value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`${name} is not a valid Postgres identifier: ${value}`);
  }
  return value;
}

/**
 * Most migration files intentionally execute as one implicit transaction.
 * PostgreSQL forbids CREATE and DROP INDEX CONCURRENTLY there, so a migration
 * may opt into one narrowly validated transactionless statement with:
 *
 *   -- opengeni:concurrent-index lock-timeout=5s
 *   CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS ...;
 *
 * or, instead of the CREATE:
 *
 *   DROP INDEX CONCURRENTLY IF EXISTS ...;
 *
 * An optional ` maintenance-work-mem=<n>kB|MB|GB` after the lock timeout sets
 * maintenance_work_mem for that build only (an HNSW build is fast only while
 * its graph fits in it). A drop builds nothing, so it may not carry one.
 *
 * The directive is deliberately not a generic "no transaction" escape hatch:
 * only one idempotent concurrent-index statement is accepted, and an invalid
 * artifact left by a failed concurrent build or drop
 * is removed on retry. This keeps additive large-table indexes online
 * without making arbitrary partially-applied migration scripts possible.
 * The historical lock-timeout directive is parsed without rewriting shipped
 * files, but is no longer applied: PostgreSQL also uses lock_timeout for its
 * safe wait for old snapshots, including readers of unrelated tables when the
 * index is partial or has expressions. Ordinary DDL keeps its short timeout.
 */
export function parseConcurrentIndexMigration(
  file: string,
  sqlText: string,
): ConcurrentIndexMigration | null {
  const lines = sqlText.replaceAll("\r\n", "\n").split("\n");
  const firstLine = lines[0]?.trim() ?? "";
  const deploymentPrefixed = /^-- deployment-mode: (?:rolling|maintenance)$/.test(firstLine);
  const directiveIndex = deploymentPrefixed ? 1 : 0;
  const directiveLine = lines[directiveIndex]?.trim() ?? "";
  const directive = concurrentIndexDirective.exec(directiveLine);
  if (!directive) {
    if (directiveLine.startsWith("-- opengeni:") && !isExtensionRequirementLine(directiveLine)) {
      throw new Error(`Unsupported Opengeni migration directive in ${file}`);
    }
    return null;
  }

  const lockTimeout = directive[1]!;
  let inLeadingComments = true;
  const statement = lines
    .slice(directiveIndex + 1)
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("--")) inLeadingComments = false;
      return !(
        inLeadingComments &&
        (RELEASE_DIRECTIVE.test(trimmed) || isExtensionRequirementLine(trimmed))
      );
    })
    .join("\n")
    .trim();
  const withoutTrailingSemicolon = statement.endsWith(";")
    ? statement.slice(0, -1).trimEnd()
    : statement;
  const drop = concurrentIndexDropStatement.exec(withoutTrailingSemicolon);
  if (drop) {
    if (drop[1] === undefined) {
      throw new Error(`${file}: opengeni:concurrent-index requires IF EXISTS for a drop`);
    }
    if (directive[2] !== undefined) {
      throw new Error(`${file}: maintenance-work-mem applies to an index build, not a drop`);
    }
    return {
      action: "drop",
      indexName: drop[2]?.replaceAll('""', '"') ?? drop[3]!.toLowerCase(),
      tableSchema: null,
      lockTimeout,
      maintenanceWorkMem: null,
      statement,
    };
  }
  const parsedStatement = concurrentIndexStatement.exec(withoutTrailingSemicolon);
  if (!parsedStatement || withoutTrailingSemicolon.includes(";")) {
    throw new Error(
      `${file}: opengeni:concurrent-index requires exactly one CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS or DROP INDEX CONCURRENTLY IF EXISTS statement with an unqualified index name`,
    );
  }
  if (parsedStatement[1] === undefined) {
    throw new Error(`${file}: opengeni:concurrent-index requires IF NOT EXISTS`);
  }
  return {
    action: "create",
    indexName: (parsedStatement[2] ?? parsedStatement[3]!).replaceAll('""', '"'),
    tableSchema:
      parsedStatement[4] !== undefined
        ? parsedStatement[4].replaceAll('""', '"')
        : (parsedStatement[5]?.toLowerCase() ?? null),
    lockTimeout,
    maintenanceWorkMem: directive[2] ?? null,
    statement,
  };
}

export function parseBatchedBackfillMigration(
  file: string,
  sqlText: string,
): {
  batchSize: number;
  lockTimeout: string;
  statementTimeout: string;
  statement: string;
} | null {
  const lines = sqlText.replaceAll("\r\n", "\n").split("\n");
  const directiveIndex = /^-- deployment-mode: (?:rolling|maintenance)$/.test(
    lines[0]?.trim() ?? "",
  )
    ? 1
    : 0;
  const directive = batchedBackfillDirective.exec(lines[directiveIndex]?.trim() ?? "");
  if (!directive) return null;
  const statement = lines
    .slice(directiveIndex + 1)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .trim();
  const withoutTrailingSemicolon = statement.endsWith(";")
    ? statement.slice(0, -1).trimEnd()
    : statement;
  const batchSize = Number(directive[1]!);
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 10_000 ||
    !/^WITH\b/is.test(withoutTrailingSemicolon) ||
    !/\b(?:UPDATE|INSERT\s+INTO)\b/is.test(withoutTrailingSemicolon) ||
    !/\bRETURNING\b/is.test(withoutTrailingSemicolon) ||
    !new RegExp(`\\bLIMIT\\s+${batchSize}\\b`, "i").test(withoutTrailingSemicolon) ||
    withoutTrailingSemicolon.includes(";")
  ) {
    throw new Error(
      `${file}: opengeni:batched-backfill requires one bounded WITH ... UPDATE/INSERT ... RETURNING statement whose LIMIT matches batch-size`,
    );
  }
  return {
    batchSize,
    lockTimeout: directive[2]!,
    statementTimeout: directive[3]!,
    statement,
  };
}

/** PostgreSQL rolled the whole implicit transaction back for these. */
const RETRYABLE_LOCK_FAILURES = new Set(["55P03", "40P01"]);

function isRetryableLockFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && RETRYABLE_LOCK_FAILURES.has(code);
}

/**
 * Run `work`, then undo its session settings, also after a statement error.
 * After a lost connection there is no session to restore: another statement
 * would make the driver open a new one, and hide the original error.
 */
async function withSessionSettings(
  work: () => Promise<void>,
  restore: () => Promise<unknown>,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    const sessionAlive =
      error instanceof postgres.PostgresError &&
      error.severity !== "FATAL" &&
      error.severity !== "PANIC";
    if (sessionAlive) await restore();
    throw error;
  }
  await restore();
}

export async function executeMigrationFile(
  sql: postgres.Sql,
  file: string,
  sqlText: string,
  options?: Pick<MigrationRuntimeOptions, "preinstalledVector"> & {
    /** Record `file` in schema_migrations atomically with an ordinary body. */
    recordApplied?: boolean;
    /** Attempts for an ordinary body; defaults to ORDINARY_MIGRATION_LOCK_ATTEMPTS. */
    lockAttempts?: number;
    /** Tables locked ACCESS EXCLUSIVE first; defaults to LOCK_FIRST_MIGRATIONS[file]. */
    lockFirst?: readonly string[];
  },
): Promise<void> {
  if (baselineParts.has(file)) {
    sqlText = await baselineSqlForSession(
      sql,
      sqlText,
      file === BASELINE_MIGRATIONS[0] && options?.preinstalledVector === true,
    );
  }
  const batchedBackfill = parseBatchedBackfillMigration(file, sqlText);
  if (batchedBackfill) {
    const [priorSettings] = await sql<{ lock_timeout: string; statement_timeout: string }[]>`
      select current_setting('lock_timeout') as lock_timeout,
        current_setting('statement_timeout') as statement_timeout
    `;
    const work = async (): Promise<void> => {
      await sql`select set_config('lock_timeout', ${batchedBackfill.lockTimeout}, false),
        set_config('statement_timeout', ${batchedBackfill.statementTimeout}, false)`;
      for (;;) {
        const result = await sql.begin(async (transaction) => {
          await transaction`select
            pg_catalog.set_config('opengeni.sandbox_recovery_protocol_v2', '1', true),
            pg_catalog.set_config(
              'opengeni.session_variable_set_attachments_v1',
              '1',
              true
            )`;
          for (const [setting, value] of Object.entries(BATCHED_BACKFILL_SETTINGS[file] ?? {})) {
            await transaction`select pg_catalog.set_config(${setting}, ${value}, true)`;
          }
          return await transaction.unsafe(batchedBackfill.statement);
        });
        if (result.length === 0) break;
      }
    };
    // These overrides belong only to this backfill. Preserve the operator's
    // inherited deadline for later files, including concurrent index builds.
    await withSessionSettings(
      work,
      () => sql`select set_config('statement_timeout', ${priorSettings!.statement_timeout}, false),
        set_config('lock_timeout', ${priorSettings!.lock_timeout}, false)`,
    );
    return;
  }
  const concurrentIndex = parseConcurrentIndexMigration(file, sqlText);
  if (!concurrentIndex) {
    // Migration SQL is the only writer allowed to cross protocol generations.
    // Keep the authority transaction-local and inside the same PostgreSQL simple
    // query as the migration body: setting it in a prior statement would end
    // that implicit transaction and silently lose the LOCAL value, and a
    // process-global PGOPTIONS escape hatch would reach application writers.
    // Bound ordinary DDL lock acquisition in that same implicit transaction.
    // The migration body follows this preamble, so its own SET LOCAL can still
    // override the default; a lock timeout aborts the whole body before the
    // ledger row is written. The ledger row ends the same simple query, so a
    // migrator that dies after sending the body (the server still finishes and
    // commits it) never leaves an applied body without its row.
    // A lock timeout or deadlock leaves nothing behind (no file contains
    // transaction control), so the body is retried after a short random pause,
    // like the in-file loops of 1624 and 1807. See migration-lock-plans.ts.
    const receipt = options?.recordApplied
      ? `\n;\nINSERT INTO "schema_migrations" ("name") VALUES ('${file.replaceAll("'", "''")}') ON CONFLICT DO NOTHING;`
      : "";
    const lockFirst = (options?.lockFirst ?? LOCK_FIRST_MIGRATIONS[file] ?? [])
      .map(
        (table) =>
          `LOCK TABLE "${assertIdentifier("lockFirst", table)}" IN ACCESS EXCLUSIVE MODE;\n`,
      )
      .join("");
    const text = (lockTimeout: string) => `SELECT
  pg_catalog.set_config('lock_timeout', '${lockTimeout}', true),
  pg_catalog.set_config('opengeni.sandbox_recovery_protocol_v2', '1', true),
  pg_catalog.set_config('opengeni.session_variable_set_attachments_v1', '1', true);\n${lockFirst}${sqlText}${receipt}`;
    const attempts = Math.max(1, options?.lockAttempts ?? ORDINARY_MIGRATION_LOCK_ATTEMPTS);
    // A body that sets its own lock_timeout chose how long its waits may
    // stall traffic; rerunning it after a lock timeout would multiply that
    // stall, so it runs as before retries: one attempt that starts with the
    // runner's 5 s wait until the body sets its own. A deadlock is still
    // rerun, and so is a lock-first file, whose first wait is the runner's.
    const ownLockTimeout = !lockFirst && /\block_timeout\b/i.test(stripComments(sqlText));
    const started = Date.now();
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt >= attempts || Date.now() - started >= ORDINARY_MIGRATION_LOCK_RETRY_MS;
      try {
        await sql.unsafe(
          text(
            last || ownLockTimeout
              ? ORDINARY_MIGRATION_FINAL_LOCK_TIMEOUT
              : ORDINARY_MIGRATION_LOCK_TIMEOUT,
          ),
        );
        return;
      } catch (error) {
        if (!isRetryableLockFailure(error)) throw error;
        const code = (error as { code: string }).code;
        if (last || (ownLockTimeout && code === "55P03")) {
          const reason = code === "40P01" ? "deadlock" : "lock timeout";
          throw Object.assign(
            new Error(
              `Migration ${file} failed on a ${reason} after ${attempt} attempt${attempt === 1 ? "" : "s"} in ${Date.now() - started} ms: ${(error as Error).message}`,
              { cause: error },
            ),
            { code },
          );
        }
        // stderr only: release tooling reads stdout receipts.
        console.warn(
          `[migrate] ${file}: ${code} on attempt ${attempt} after ${Date.now() - started} ms; retrying`,
        );
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * Math.min(50 * attempt, 400)),
        );
      }
    }
  }

  const [priorSettings] = await sql<
    {
      lock_timeout: string;
      search_path: string;
      maintenance_work_mem: string;
      parallel_workers: string;
    }[]
  >`
    select current_setting('lock_timeout') as lock_timeout,
      current_setting('search_path') as search_path,
      current_setting('maintenance_work_mem') as maintenance_work_mem,
      current_setting('max_parallel_maintenance_workers') as parallel_workers
  `;
  // The installation's index, valid or left behind by a failed build. It lives
  // in its table's schema, which is not always the current one
  // (opengeni_private's tables).
  const findIndex = async () => {
    const [index] = await sql<Array<{ name: string; valid: boolean; ready: boolean }>>`
      select pg_catalog.format('%I.%I', n.nspname, c.relname) as name,
        i.indisvalid as valid, i.indisready as ready
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      join pg_catalog.pg_index i on i.indexrelid = c.oid
      where n.nspname = coalesce(${concurrentIndex.tableSchema}::text, current_schema())
        and c.relname = ${concurrentIndex.indexName}
    `;
    return index;
  };
  const build = async (): Promise<void> => {
    const existing = await findIndex();
    if (existing && (!existing.valid || !existing.ready)) {
      await sql.unsafe(`DROP INDEX CONCURRENTLY ${existing.name}`);
    }
    await sql.unsafe(concurrentIndex.statement);
  };
  // CONCURRENTLY is the online lock strategy. Its virtual-xid waits are part
  // of completing a valid index (or of retiring one that open transactions may
  // still read), not failure to acquire an exclusive DDL lock.
  // Aborting those waits rebuilds the same index on every deploy retry.
  const work = async (): Promise<void> => {
    await sql`select set_config('lock_timeout', '0', false)`;
    // An interrupted drop leaves an invalid index, or none if only the ledger
    // row is missing. Name the schema: once this installation's index is gone,
    // the bare name could find another one's further along the search_path.
    if (concurrentIndex.action === "drop") {
      const existing = await findIndex();
      if (existing) await sql.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${existing.name}`);
      return;
    }
    // An index statement may name pgvector's types and operator classes, and
    // a file cannot know which schema the extension is in. When that schema
    // is off the path (an extension moved with ALTER EXTENSION ... SET
    // SCHEMA), append it, last, so it never shadows a name the path resolves.
    const [vectorSchema] = await sql<{ quoted: string }[]>`
      select pg_catalog.quote_ident(n.nspname) as quoted
        from pg_catalog.pg_extension e
        join pg_catalog.pg_namespace n on n.oid = e.extnamespace
       where e.extname = 'vector'
         and n.nspname <> all (pg_catalog.current_schemas(false))
    `;
    if (vectorSchema) {
      await sql`select set_config('search_path', ${`${priorSettings!.search_path}, ${vectorSchema.quoted}`}, false)`;
    }
    if (concurrentIndex.maintenanceWorkMem !== null) {
      await sql`select set_config('maintenance_work_mem', ${concurrentIndex.maintenanceWorkMem}, false)`;
    }
    try {
      await build();
    } catch (error) {
      if (!isSharedMemoryFailure(error)) throw error;
      // stderr only: release tooling reads stdout receipts.
      console.warn(
        `[migrate] ${file}: PostgreSQL could not get shared memory for a parallel index build (${error.message}); building again without parallel workers`,
      );
      await sql`select set_config('max_parallel_maintenance_workers', '0', false)`;
      await build();
    }
  };
  await withSessionSettings(
    work,
    () => sql`select set_config('lock_timeout', ${priorSettings!.lock_timeout}, false),
      set_config('search_path', ${priorSettings!.search_path}, false),
      set_config('maintenance_work_mem', ${priorSettings!.maintenance_work_mem}, false),
      set_config('max_parallel_maintenance_workers', ${priorSettings!.parallel_workers}, false)`,
  );
}

/**
 * PostgreSQL could not create or grow a dynamic shared memory segment, which
 * only a parallel index build needs. A container often has 64 MB of it, and
 * pgvector asks for all of maintenance_work_mem at once. A full disk has the
 * same code (53100), so the server's own routine name tells them apart; the
 * message is translated.
 */
function isSharedMemoryFailure(error: unknown): error is postgres.PostgresError {
  return (
    error instanceof postgres.PostgresError &&
    (error.code === "53100" || error.code === "53200") &&
    /^dsm_impl_/.test(error.routine ?? "")
  );
}

const baselineVectorStatement = "\nCREATE EXTENSION IF NOT EXISTS vector;\n";

/**
 * The baseline writes four install-specific values as placeholders: its own
 * schema as `{{schema}}` where the session search_path does not apply (routine
 * bodies and dynamic SQL), that schema's OID as `{{schema_oid}}`, the
 * migration owner as `{{owner}}` (policies and routines that only the owner
 * may pass), and the install time as `{{migrated_at}}` (the cutoff before
 * which learning settings resolve to their earlier defaults). Substitute the
 * migration session's values; the schema and owner
 * must be bare identifiers so the unquoted text names the same objects. With a
 * preinstalled vector extension, verify the public extension and type and drop
 * only the baseline's exact vector installation statement; never trust a
 * same-named type in another schema.
 */
async function baselineSqlForSession(
  sql: postgres.Sql,
  sqlText: string,
  preinstalledVector: boolean,
): Promise<string> {
  const [session] = await sql<
    Array<{
      schema: string | null;
      schemaOid: string | null;
      owner: string;
      now: string;
    }>
  >`
    SELECT current_schema() AS schema,
      (SELECT oid::text FROM pg_catalog.pg_namespace WHERE nspname = current_schema()) AS "schemaOid",
      current_user AS owner,
      now()::text AS now
  `;
  if (!session?.schema || !session.schemaOid) {
    throw new Error("The migration baseline needs an existing target schema");
  }
  for (const [label, name] of [
    ["target schema", session.schema],
    ["migration role", session.owner],
  ] as const) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
      throw new Error(
        `The migration baseline needs a lowercase unquoted ${label}, not ${JSON.stringify(name)}`,
      );
    }
  }
  const text = sqlText
    .replaceAll("{{schema}}", session.schema)
    .replaceAll("{{schema_oid}}", session.schemaOid)
    .replaceAll("{{owner}}", session.owner)
    .replaceAll("{{migrated_at}}", session.now);
  if (!preinstalledVector) return text;
  if (text.split(baselineVectorStatement).length !== 2) {
    throw new Error("The baseline's vector statement changed; review managed Postgres admission");
  }
  const [installed] = await sql<Array<{ present: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_extension extension
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = extension.extnamespace
      JOIN pg_catalog.pg_type type ON type.typnamespace = namespace.oid AND type.typname = 'vector'
      JOIN pg_catalog.pg_depend dependency
        ON dependency.classid = 'pg_catalog.pg_type'::regclass
       AND dependency.objid = type.oid
       AND dependency.refclassid = 'pg_catalog.pg_extension'::regclass
       AND dependency.refobjid = extension.oid AND dependency.deptype = 'e'
      WHERE extension.extname = 'vector' AND namespace.nspname = 'public'
    ) AS present
  `;
  if (!installed?.present) {
    throw new Error("Preinstalled public pgvector extension and type are required");
  }
  return text.replace(baselineVectorStatement, "\n");
}

/** An explicit option wins; an option the caller left out falls back to the
 * deployment environment, as the command-line runner passes only its phase. */
export function preinstalledVectorPolicy(options: MigrationRuntimeOptions | undefined): boolean {
  if (options?.preinstalledVector !== undefined) return options.preinstalledVector;
  const configured = process.env.OPENGENI_MIGRATIONS_PREINSTALLED_VECTOR;
  if (configured === undefined || configured === "false") return false;
  if (configured === "true") return true;
  throw new Error("OPENGENI_MIGRATIONS_PREINSTALLED_VECTOR must be true or false");
}

/** An explicit option wins over the deployment environment. */
export function servicesStoppedPolicy(options: MigrationRuntimeOptions | undefined): boolean {
  if (options?.servicesStopped !== undefined) return options.servicesStopped;
  const configured = process.env.OPENGENI_MIGRATION_SERVICES_STOPPED;
  if (configured === undefined || configured === "false") return false;
  if (configured === "true") return true;
  throw new Error("OPENGENI_MIGRATION_SERVICES_STOPPED must be true or false");
}

export function deploymentDepthPolicy(
  options: MigrationRuntimeOptions | undefined,
): DeploymentDepthPolicy {
  const raw =
    options?.maxNestedAgentDepth ??
    (process.env.OPENGENI_MAX_NESTED_AGENT_DEPTH?.trim() || undefined);
  if (raw === undefined) {
    return {
      maxNestedAgentDepth: DEFAULT_MAX_NESTED_AGENT_DEPTH,
      source: "default",
    };
  }
  const value = typeof raw === "number" ? raw : Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_NESTED_AGENT_DEPTH ||
    (typeof raw === "string" && !/^(0|[1-9][0-9]*)$/.test(raw))
  ) {
    throw new Error(
      `OPENGENI_MAX_NESTED_AGENT_DEPTH must be a non-negative 32-bit integer: ${raw}`,
    );
  }
  return { maxNestedAgentDepth: value, source: "deployment" };
}

export function migrationApplicationRoles(
  schema: string | undefined,
  options: MigrationRuntimeOptions | undefined,
): string[] {
  const configured = options?.applicationDatabaseRoles;
  const environment = process.env.OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES?.trim();
  const explicit =
    configured !== undefined
      ? configured
      : environment
        ? environment.split(",").map((role) => role.trim())
        : undefined;

  if (!explicit) {
    const configuredRuntimeRoles = [
      process.env.OPENGENI_APP_DATABASE_USER?.trim(),
      process.env.OPENGENI_RUNTIME_DATABASE_ROLE?.trim(),
    ].filter((role): role is string => Boolean(role) && role !== DEFAULT_APPLICATION_DATABASE_ROLE);
    if (schema || configuredRuntimeRoles.length > 0) {
      throw new Error(
        "Pending migrations require the exact application database roles via " +
          "MigrationRuntimeOptions.applicationDatabaseRoles or " +
          "OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES for dedicated-schema or custom-role deployments",
      );
    }
    return [DEFAULT_APPLICATION_DATABASE_ROLE];
  }

  if (
    configured !== undefined &&
    configured.some((role) => typeof role !== "string" || role !== role.trim())
  ) {
    throw new Error(
      "MigrationRuntimeOptions.applicationDatabaseRoles must contain canonical Postgres role names without surrounding whitespace",
    );
  }
  if (explicit.length < 1 || explicit.length > MAX_MIGRATION_APPLICATION_ROLES) {
    throw new Error(
      `Migration application database roles must contain 1-${MAX_MIGRATION_APPLICATION_ROLES} entries`,
    );
  }
  const normalized = [...new Set(explicit)].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
  );
  if (
    normalized.length !== explicit.length ||
    normalized.some((role) => role.length === 0 || Buffer.byteLength(role, "utf8") > 63)
  ) {
    throw new Error(
      "Migration application database roles must be unique, non-empty Postgres role names of at most 63 UTF-8 bytes",
    );
  }
  return normalized;
}

async function persistDeploymentDepthPolicy(
  sql: postgres.Sql,
  policy: DeploymentDepthPolicy,
): Promise<void> {
  const [relation] = await sql<{ exists: boolean }[]>`
    select to_regclass('nested_agent_depth_configuration') is not null as exists
  `;
  if (!relation?.exists) return;
  await sql`
    insert into "nested_agent_depth_configuration" (
      "singleton", "max_nested_agent_depth", "policy_source", "updated_at"
    ) values (true, ${policy.maxNestedAgentDepth}, ${policy.source}, now())
    on conflict ("singleton") do update
    set "max_nested_agent_depth" = excluded."max_nested_agent_depth",
        "policy_source" = excluded."policy_source",
        "updated_at" = now()
    where "nested_agent_depth_configuration"."max_nested_agent_depth"
            is distinct from excluded."max_nested_agent_depth"
       or "nested_agent_depth_configuration"."policy_source"
            is distinct from excluded."policy_source"
  `;
}

/**
 * Apply the Opengeni SQL migration chain.
 *
 * STANDALONE (default): `migrate()` / `migrate(databaseUrl)` runs the whole
 * chain with NO search_path manipulation, so every unqualified
 * table/index/policy lands in the server default schema (`public`).
 *
 * EMBEDDED SCHEMA MODE: pass a `schema` (or set
 * `OPENGENI_DB_SCHEMA`). The migrate session then `CREATE SCHEMA IF NOT EXISTS`
 * for both `<schema>` and `opengeni_private`, and sets
 * `search_path = "<schema>", "opengeni_private", "public"`, so EVERY unqualified
 * DDL statement lands in the dedicated schema with NO per-statement SQL rewrite
 * (the schema-isolation contract). Migration SQL that must name the schema
 * (policy-existence guards, dynamic SQL) uses `current_schema()`, and the
 * baseline's routine bodies use a `{{schema}}` placeholder the runner fills in.
 * `public` stays LAST on the path so extensions an administrator installed
 * there still resolve. The `opengeni_private.*` helpers are always called with
 * an absolute prefix.
 * Dedicated-schema callers must also pass the exact API/worker database login
 * identities in `applicationDatabaseRoles`; maintenance cutovers cannot infer
 * host-managed or scoped runtime roles from the admin connection.
 *
 * `OPENGENI_DB_SCHEMA` defaults UNSET → `public` → standalone, so the default
 * binding never regresses.
 */
export async function migrate(
  databaseUrl = process.env.OPENGENI_MIGRATIONS_DATABASE_URL ??
    process.env.OPENGENI_DATABASE_URL ??
    DEFAULT_DATABASE_URL,
  schema: string | undefined = process.env.OPENGENI_DB_SCHEMA?.trim() || undefined,
  runtimeOptions?: MigrationRuntimeOptions,
): Promise<void> {
  assertDatabaseUrl(databaseUrl, migrationDatabaseUrlName(databaseUrl));
  const phase = parseMigrationPhase(runtimeOptions?.phase);
  const migrationsDir = runtimeOptions?.migrationsDirectory ?? SHIPPED_MIGRATIONS_DIRECTORY;
  const files = (await readdir(migrationsDir)).filter((file) => file.endsWith(".sql")).sort();
  const depthPolicy = deploymentDepthPolicy(runtimeOptions);
  const preinstalledVector = preinstalledVectorPolicy(runtimeOptions);
  const retirementPath = process.env.OPENGENI_MIGRATION_INTERRUPTED_TURN_RETIREMENT_MANIFEST;
  const retirement =
    runtimeOptions?.interruptedTurnRetirement ??
    (retirementPath
      ? parseInterruptedTurnRetirementManifest(JSON.parse(await readFile(retirementPath, "utf8")))
      : undefined);
  const sql: postgres.Sql = postgres(databaseUrl, {
    max: 1,
    ...databaseBootConnectOptions(databaseUrl),
    // The upgrade lock and the session settings below live on one connection.
    // Never replace it: not by age, and not after losing it, where the driver
    // would otherwise carry on in a new session without them.
    max_lifetime: null,
    onclose: () => void sql.end({ timeout: 0 }),
    // Named but without the writer receipt: migrations set their own
    // transaction-local markers where a backfill needs one.
    connection: {
      application_name: plainApplicationName(databaseServiceName("opengeni"), "migrate"),
    },
  });
  try {
    // Serialize concurrent migrate() runs; the session-level lock is released
    // when the connection closes.
    await acquireUpgradeLock(sql);
    if (schema) {
      assertIdentifier("OPENGENI_DB_SCHEMA", schema);
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      // The baseline also creates opengeni_private, but the session
      // search_path must already resolve it for the policy predicates and the
      // SECURITY DEFINER functions that capture the caller's path.
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "opengeni_private"`);
      await sql.unsafe(`SET search_path = "${schema}", "opengeni_private", "public"`);
    }
    await sql`select set_config('opengeni.max_nested_agent_depth', ${String(depthPolicy.maxNestedAgentDepth)}, false)`;
    await sql`select set_config('opengeni.nested_agent_depth_policy_source', ${depthPolicy.source}, false)`;
    await sql.unsafe(
      `CREATE TABLE IF NOT EXISTS "schema_migrations" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now())`,
    );
    const appliedRows = await sql`SELECT "name" FROM "schema_migrations"`;
    const applied = new Set(appliedRows.map((row) => row.name as string));
    if (baselineState(applied) === "adopt") {
      await sql`INSERT INTO "schema_migrations" ("name")
        SELECT unnest(${[...BASELINE_MIGRATIONS]}::text[]) ON CONFLICT DO NOTHING`;
      for (const name of BASELINE_MIGRATIONS) applied.add(name);
    }
    // Explicit operator retirement. Do not silently ignore supplied intent.
    // Replay proves the same terminal audit receipt; another epoch fails closed.
    if (retirement) {
      if (!BASELINE_MIGRATIONS.every((name) => applied.has(name))) {
        throw new Error(
          "An interrupted-turn retirement manifest needs an existing Opengeni database",
        );
      }
      await drizzle(sql, { schema: databaseSchema }).transaction(async (transaction) => {
        await transaction.execute(drizzleSql`select set_config('lock_timeout', '5s', true),
          set_config('statement_timeout', '10min', true)`);
        await migrateInterruptedTurnRetirement(transaction, retirement);
      });
    }
    const pendingMigrationSources = new Map<string, string>();
    const shipped = new Set(files);
    for (const file of files) {
      if (!applied.has(file)) {
        pendingMigrationSources.set(
          file,
          await pendingMigrationSource(migrationsDir, file, shipped),
        );
      }
    }
    // Decided before partitioning, by the same rule as planMigrations, so the
    // phases this run applies are the ones the plan listed.
    const waits = extensionWaits(pendingMigrationSources, await installedExtensions(sql));
    for (const [file, reason] of waits.waiting) {
      // stderr only: release tooling reads stdout receipts.
      console.warn(`[migrate] ${file}: ${reason}`);
    }
    const phases = phasesForMigrationSources(
      new Map([...pendingMigrationSources].filter(([file]) => !waits.waiting.has(file))),
    );
    const selected = new Set([
      ...phases.pre,
      ...(phase !== "pre" ? phases.maintenance : []),
      ...(phase === "post" ? phases.post : []),
    ]);
    await assertEarlierReleasesRan(sql, {
      sources: new Map([...pendingMigrationSources].filter(([file]) => selected.has(file))),
      applied,
      servicesStopped: servicesStoppedPolicy(runtimeOptions),
    });
    const appliedThisRun: string[] = [];
    const waitingForExtension = new Set(waits.waiting.keys());
    // Initialize this session GUC for every pending migration that consumes it,
    // instead of maintaining a second filename list that can silently lag the
    // shipped migration chain. The conservative source marker is intentional:
    // setting the bounded role list for a migration that only mentions the GUC
    // is harmless, while omitting it makes an otherwise valid upgrade fail.
    if (
      Array.from(pendingMigrationSources.values()).some(
        (source) =>
          source.includes(MIGRATION_APPLICATION_ROLES_SETTING) ||
          source.includes(RUNTIME_ACCESS_WRITER),
      )
    ) {
      const applicationRoles = migrationApplicationRoles(schema, runtimeOptions);
      await sql`select set_config(
        ${MIGRATION_APPLICATION_ROLES_SETTING},
        ${JSON.stringify(applicationRoles)},
        false
      )`;
    }
    for (const file of files) {
      if (!selected.has(file)) {
        continue;
      }
      const sqlText = pendingMigrationSources.get(file);
      if (sqlText === undefined) {
        throw new Error(`Pending migration source was not loaded: ${file}`);
      }
      // Checked again when the file is reached, so an extension an earlier
      // file installs (the baseline's pgvector) counts. Once a file waits on an
      // extension, later files guarded on it wait too, even if a migration in
      // between upgrades the extension: they may build on the waiting one.
      const requirement = migrationExtensionRequirement(file, sqlText);
      if (requirement) {
        const reason = extensionWaitReason(
          requirement,
          await installedExtensionVersion(sql, requirement.extension),
          waits.blocked.get(requirement.extension),
        );
        if (reason) {
          console.warn(`[migrate] ${file}: ${reason}`);
          waits.blocked.set(
            requirement.extension,
            waits.blocked.get(requirement.extension) ?? file,
          );
          waitingForExtension.add(file);
          continue;
        }
      }
      await assertUpgradeLockHeld(sql);
      // Batched backfills and concurrent index builds are resumable, so their
      // row follows them; ordinary bodies record themselves atomically.
      await executeMigrationFile(sql, file, sqlText, {
        preinstalledVector,
        recordApplied: true,
      });
      await sql`INSERT INTO "schema_migrations" ("name") VALUES (${file}) ON CONFLICT DO NOTHING`;
      appliedThisRun.push(file);
    }
    // Reconcile even when all migration names were already recorded. This is
    // the only supported way to change deployment policy in a live database.
    await persistDeploymentDepthPolicy(sql, depthPolicy);
    runtimeOptions?.onPhaseComplete?.({
      schemaVersion: "opengeni/migration-phase/v1",
      phase,
      applied: appliedThisRun,
      remaining: [...pendingMigrationSources.keys()].filter(
        (file) => !selected.has(file) && !waitingForExtension.has(file),
      ),
      ...(waitingForExtension.size > 0
        ? { waitingForExtension: files.filter((file) => waitingForExtension.has(file)) }
        : {}),
    });
  } finally {
    // Bounded: a connection that stopped answering never finishes its query.
    await sql.end({ timeout: 5 });
  }
}

/** The setting a migration URL came from; a host passes its own admin connection. */
function migrationDatabaseUrlName(databaseUrl: string): string {
  const name =
    process.env.OPENGENI_MIGRATIONS_DATABASE_URL === undefined
      ? "OPENGENI_DATABASE_URL"
      : "OPENGENI_MIGRATIONS_DATABASE_URL";
  return process.env[name] === databaseUrl ? name : "The migration database URL";
}

/**
 * SDK entry point (Step I): run the migration chain over a host-supplied admin
 * connection string against an explicit target schema. This is the embedded
 * topology's named entry — a host calls `runMigrations(adminConnection,
 * targetSchema, { applicationDatabaseRoles })` from its own provisioning code
 * instead of relying on env vars.
 * `targetSchema` undefined → `public` → standalone behavior. Thin wrapper over
 * `migrate` so there is one migration engine.
 */
export async function runMigrations(
  adminConnection: string,
  targetSchema?: string,
  runtimeOptions?: MigrationRuntimeOptions,
): Promise<void> {
  await migrate(adminConnection, targetSchema, runtimeOptions);
}

export interface MigrationPhaseResult {
  schemaVersion: "opengeni/migration-phase/v1";
  phase: MigrationPhase;
  /** Names applied by this invocation, not the cumulative database ledger. */
  applied: string[];
  remaining: string[];
  /**
   * Pending files left unapplied because their `requires-extension` is not met
   * (or an earlier file guarded on the same extension waits); present only
   * when non-empty. They stay pending in the ledger and are not in `remaining`.
   */
  waitingForExtension?: string[];
}

async function installedExtensionVersion(sql: postgres.Sql, name: string): Promise<string | null> {
  const [row] = await sql<{ version: string }[]>`
    select extversion as version from pg_catalog.pg_extension where extname = ${name}
  `;
  return row?.version ?? null;
}

async function installedExtensions(sql: postgres.Sql): Promise<Map<string, string>> {
  const rows = await sql<{ name: string; version: string }[]>`
    select extname as name, extversion as version from pg_catalog.pg_extension
  `;
  return new Map(rows.map((row) => [row.name, row.version]));
}

/** Why a guarded file waits, or null when it can run now. */
function extensionWaitReason(
  requirement: MigrationExtensionRequirement,
  installed: string | null,
  waitingBehind: string | undefined,
): string | null {
  // The blocking file may need a newer version than this one does, so this
  // notice names no version: the blocking file's own notice has the right one.
  if (waitingBehind) {
    return `left unapplied behind ${waitingBehind}; see its notice for the blocking requirement`;
  }
  if (installed !== null && compareExtensionVersions(installed, requirement.minimumVersion) >= 0) {
    return null;
  }
  const upgrade = `extension ${requirement.extension} ${requirement.minimumVersion} or later`;
  return (
    `left unapplied until ${upgrade} is installed (installed: ${installed ?? "none"}); ` +
    "the first migration run after that upgrade applies it"
  );
}

interface ExtensionWaits {
  /** Files that wait, with the reason, in file order. */
  waiting: Map<string, string>;
  /** Extension name to the first file that waits on it. */
  blocked: Map<string, string>;
}

/**
 * The pending files a run leaves for a later one because of their
 * `requires-extension`, decided from the extensions installed before the run
 * and before phases are partitioned, so planMigrations and migrate agree. A
 * file waits when its extension is installed at an older version; from then
 * on every later file guarded on that extension waits too, so an upgrade
 * later in the same run cannot apply a file ahead of one it may build on. An
 * extension that is not installed is left to the check when the file is
 * reached, because an earlier pending file (a fresh database's baseline) may
 * install it.
 */
export function extensionWaits(
  sources: ReadonlyMap<string, string>,
  installed: ReadonlyMap<string, string>,
): ExtensionWaits {
  const waits: ExtensionWaits = { waiting: new Map(), blocked: new Map() };
  for (const [file, sqlText] of sources) {
    const requirement = migrationExtensionRequirement(file, sqlText);
    if (!requirement) continue;
    const version = installed.get(requirement.extension);
    const waitingBehind = waits.blocked.get(requirement.extension);
    if (version === undefined && !waitingBehind) continue;
    const reason = extensionWaitReason(requirement, version ?? null, waitingBehind);
    if (!reason) continue;
    waits.waiting.set(file, reason);
    if (!waitingBehind) waits.blocked.set(requirement.extension, file);
  }
  return waits;
}

/** Malformed or unsupported files are never deferred; execution still reports
 * their original parser error at the original point in the default path. */
export function isPostReleaseEligible(file: string, sqlText: string): boolean {
  if (migrationDeploymentMode(sqlText) !== "rolling") return false;
  const markers = migrationReleaseDirectives(sqlText);
  if (markers.has("pre-release")) return false;
  try {
    // Check backfills first: the index parser rejects other opengeni directives.
    if (parseBatchedBackfillMigration(file, sqlText)) return markers.has("post-release");
    const index = parseConcurrentIndexMigration(file, sqlText);
    return !!index && (markers.has("post-release") || !/^CREATE\s+UNIQUE\b/i.test(index.statement));
  } catch {
    return false;
  }
}

export function isPreReleaseEligible(file: string, sqlText: string): boolean {
  if (migrationDeploymentMode(sqlText) !== "rolling") return false;
  try {
    if (parseBatchedBackfillMigration(file, sqlText)) return true;
    if (parseConcurrentIndexMigration(file, sqlText)) return true;
    return ordinaryMigrationIsPostureInert(sqlText);
  } catch {
    return false;
  }
}

function phasesForMigrationSources(sources: ReadonlyMap<string, string>): MigrationPhases {
  return partitionMigrationPhases(
    [...sources].map(([name, source]) => ({
      name,
      deploymentMode: migrationDeploymentMode(source),
      preReleaseEligible: isPreReleaseEligible(name, source),
      postReleaseEligible: isPostReleaseEligible(name, source),
    })),
  );
}

export interface MigrationPlan {
  phaseProtocol: 1;
  phases: MigrationPhases;
  /** Shipped migrations this database has not applied yet, in apply order. */
  pending: { name: string; deploymentMode: MigrationDeploymentMode }[];
  /**
   * True when any pending migration is not `rolling`, or needs an earlier
   * release that this database never ran. Rolling migrations run while the
   * previous release keeps serving; anything else needs every API/control/turn
   * process drained before the migration job runs.
   */
  requiresDrain: boolean;
  /**
   * Unapplied files whose `requires-extension` names an extension installed
   * at an older version, and later files guarded on the same extension; not
   * in `pending` or `phases`. Present only when non-empty.
   */
  waitingForExtension?: string[];
}

/**
 * Read-only: compare the shipped migration chain with the database's applied
 * list. Takes no lock and creates nothing, so it is safe to run against a live
 * deployment before deciding whether an upgrade needs a drain.
 */
export async function planMigrations(
  databaseUrl = process.env.OPENGENI_MIGRATIONS_DATABASE_URL ??
    process.env.OPENGENI_DATABASE_URL ??
    DEFAULT_DATABASE_URL,
  schema: string | undefined = process.env.OPENGENI_DB_SCHEMA?.trim() || undefined,
  migrationsDir = SHIPPED_MIGRATIONS_DIRECTORY,
): Promise<MigrationPlan> {
  assertDatabaseUrl(databaseUrl, migrationDatabaseUrlName(databaseUrl));
  const files = (await readdir(migrationsDir)).filter((file) => file.endsWith(".sql")).sort();
  const sql = postgres(databaseUrl, {
    max: 1,
    ...databaseBootConnectOptions(databaseUrl),
    connection: {
      application_name: plainApplicationName(databaseServiceName("opengeni"), "migrate"),
    },
  });
  let applied: Set<string>;
  let extensions: Map<string, string>;
  try {
    if (schema) assertIdentifier("OPENGENI_DB_SCHEMA", schema);
    const qualified = `"${schema ?? "public"}"."schema_migrations"`;
    const [table] = await sql`SELECT to_regclass(${qualified}) IS NOT NULL AS present`;
    applied = table?.present
      ? new Set(
          (await sql.unsafe(`SELECT "name" FROM ${qualified}`)).map((row) => row.name as string),
        )
      : new Set();
    extensions = await installedExtensions(sql);
  } finally {
    await sql.end();
  }
  const baseline = baselineState(applied);
  if (baseline === "adopt") {
    for (const name of BASELINE_MIGRATIONS) applied.add(name);
  }
  const pendingSources = new Map<string, string>();
  const shipped = new Set(files);
  for (const file of files) {
    if (applied.has(file)) continue;
    pendingSources.set(file, await pendingMigrationSource(migrationsDir, file, shipped));
  }
  // The same rule migrate() applies before it partitions its phases.
  const waitingForExtension = [...extensionWaits(pendingSources, extensions).waiting.keys()];
  const sources = new Map(
    [...pendingSources].filter(([file]) => !waitingForExtension.includes(file)),
  );
  const pending: MigrationPlan["pending"] = [...sources].map(([name, sqlText]) => ({
    name,
    deploymentMode: migrationDeploymentMode(sqlText),
  }));
  return {
    phaseProtocol: 1,
    phases: phasesForMigrationSources(sources),
    pending,
    requiresDrain:
      pending.some((migration) => migration.deploymentMode !== "rolling") ||
      (baseline !== "fresh" && missingEarlierReleases(sources, applied).length > 0),
    ...(waitingForExtension.length > 0 ? { waitingForExtension } : {}),
  };
}

/** Command-line entry. Bundled release images call this explicitly; see
 * scripts/assemble-server-runtime.ts. */
export async function runMigrateCli(): Promise<void> {
  // A deployment that still selects a removed sandbox backend fails here, before
  // any database change: the app would refuse to start on it anyway. The chart
  // also passes the backend each enabled workload will get, so this is the live
  // check for installs whose Helm render could not read their Secrets.
  assertSandboxBackendNotRetired(process.env.OPENGENI_SANDBOX_BACKEND);
  assertUpgradeWorkloadsSandboxBackendNotRetired(process.env);
  const phase = migrationPhaseFromArgs(process.argv, process.env.OPENGENI_MIGRATION_PHASE);
  if (process.argv.includes("--plan")) {
    console.log(JSON.stringify(await planMigrations(), null, 2));
  } else {
    let result: MigrationPhaseResult | undefined;
    await migrate(undefined, undefined, {
      phase,
      onPhaseComplete: (value) => {
        result = value;
      },
    });
    console.log("Applied Drizzle SQL migrations.");
    console.log(JSON.stringify(result));
  }
}

if (import.meta.main) await runMigrateCli();
