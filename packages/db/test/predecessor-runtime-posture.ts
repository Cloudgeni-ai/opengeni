import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTIVITY_REVISION_SEED_ROUTINE,
  evaluateRuntimeDatabasePosture,
  missingAccessViolations,
} from "../src/runtime-posture/contract";
import {
  inspectRuntimeDatabasePosture,
  RuntimeDatabasePostureError,
} from "../src/runtime-posture/inspection";
import { heldTableRights } from "../src/runtime-posture/access-contract";
import { MAINTENANCE_PROBE_OWNER_ROUTINES } from "../src/runtime-posture/maintenance-probes";
import {
  DECLARED_PRIVATE_TABLES,
  RUNTIME_ACCESS_CONTRACT_TABLE,
} from "../src/runtime-posture/private-tables";
import {
  type RuntimeDatabasePosture,
  type RuntimeDatabasePostureOptions,
  type RuntimePrivateTablePosture,
  type RuntimeRoutinePosture,
} from "../src/runtime-posture/types";

const migrationsDirectory = join(import.meta.dir, "../drizzle");
const createTablePattern =
  /\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?((?:"[^"]+"|[a-z_][a-z0-9_$]*)(?:\s*\.\s*(?:"[^"]+"|[a-z_][a-z0-9_$]*))?)/gi;
const createPrivateFunctionPattern =
  /\bcreate\s+(?:or\s+replace\s+)?function\s+"?opengeni_private"?\s*\.\s*("[^"]+"|[a-z_][a-z0-9_$]*)\s*\(/gi;
const createSubscriptionFunctionPattern =
  /\bcreate\s+(?:or\s+replace\s+)?function\s+"?opengeni_subscription_internal"?\s*\.\s*("[^"]+"|[a-z_][a-z0-9_$]*)\s*\(/gi;
// Unqualified or public-qualified: the target schema's owner-internal helpers.
const createTargetFunctionPattern =
  /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:"?public"?\s*\.\s*)?("[^"]+"|[a-z_][a-z0-9_$]*)\s*\(/gi;

function unquote(identifier: string): string {
  return identifier.startsWith('"') ? identifier.slice(1, -1) : identifier.toLowerCase();
}

function withoutComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function publicTablesCreatedBy(sql: string): string[] {
  const tables: string[] = [];
  for (const match of withoutComments(sql).matchAll(createTablePattern)) {
    const parts = match[1]!.split(/\s*\.\s*/).map(unquote);
    const [schema, name] = parts.length === 2 ? parts : ["public", parts[0]!];
    if (schema === "public") tables.push(name!);
  }
  return tables;
}

function privateTablesCreatedBy(sql: string): string[] {
  const tables: string[] = [];
  for (const match of withoutComments(sql).matchAll(createTablePattern)) {
    const parts = match[1]!.split(/\s*\.\s*/).map(unquote);
    if (parts.length === 2 && parts[0] === "opengeni_private") {
      tables.push(`opengeni_private.${parts[1]!}`);
    }
  }
  return tables;
}

function privateFunctionsCreatedBy(sql: string): string[] {
  return [...withoutComments(sql).matchAll(createPrivateFunctionPattern)].map((match) =>
    unquote(match[1]!),
  );
}

function subscriptionFunctionsCreatedBy(sql: string): string[] {
  return [...withoutComments(sql).matchAll(createSubscriptionFunctionPattern)].map((match) =>
    unquote(match[1]!),
  );
}

function targetFunctionsCreatedBy(sql: string): string[] {
  return [...withoutComments(sql).matchAll(createTargetFunctionPattern)]
    .map((match) => unquote(match[1]!))
    .filter((name) => name !== "opengeni_private");
}

function migrationFiles(): string[] {
  return readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

/**
 * Objects first created by migration files that sort after `boundary` (or at it, when
 * `inclusive`). An object some earlier file already creates is never included.
 */
function createdAfter(
  boundary: string,
  inclusive: boolean,
  createdBy: (sql: string) => string[],
): string[] {
  const files = migrationFiles();
  if (!files.includes(boundary)) throw new Error(`unknown migration ${boundary}`);
  const earlier = new Set<string>();
  const later = new Set<string>();
  for (const file of files) {
    const isLater = inclusive ? file >= boundary : file > boundary;
    for (const name of createdBy(readFileSync(join(migrationsDirectory, file), "utf8"))) {
      if (isLater) {
        if (!earlier.has(name)) later.add(name);
      } else {
        earlier.add(name);
      }
    }
  }
  return [...later].sort();
}

/** Public tables first created by migration files after `boundary` (or at it, when `inclusive`). */
export function publicTablesCreatedAfter(boundary: string, inclusive: boolean): string[] {
  return createdAfter(boundary, inclusive, publicTablesCreatedBy);
}

/**
 * `opengeni_private` tables (named `opengeni_private.<name>`) first created by migration files
 * after `boundary` (or at it, when `inclusive`).
 */
export function privateTablesCreatedAfter(boundary: string, inclusive: boolean): string[] {
  return createdAfter(boundary, inclusive, privateTablesCreatedBy);
}

/**
 * `opengeni_private` functions (names without arguments) first created by migration files after
 * `boundary` (or at it, when `inclusive`).
 */
export function privateRoutinesCreatedAfter(boundary: string, inclusive: boolean): string[] {
  return createdAfter(boundary, inclusive, privateFunctionsCreatedBy);
}

/**
 * `opengeni_subscription_internal` functions (names without arguments) first created by migration
 * files after `boundary` (or at it, when `inclusive`).
 */
export function subscriptionRoutinesCreatedAfter(boundary: string, inclusive: boolean): string[] {
  return createdAfter(boundary, inclusive, subscriptionFunctionsCreatedBy);
}

/**
 * Target-schema functions (names without arguments) first created by migration files after
 * `boundary` (or at it, when `inclusive`).
 */
export function targetRoutinesCreatedAfter(boundary: string, inclusive: boolean): string[] {
  return createdAfter(boundary, inclusive, targetFunctionsCreatedBy);
}

/**
 * Current runtime contract for a database migrated up to, but not including, `migration`.
 * Only contract tables and runtime definers that `migration` or a later file creates may be
 * absent; every one that exists at that point is still checked.
 */
export function postureBeforeMigration(
  migration: string,
  options: RuntimeDatabasePostureOptions = { rlsStrategy: "force" },
): RuntimeDatabasePostureOptions {
  return {
    ...options,
    tablesCreatedByLaterMigrations: [
      ...publicTablesCreatedAfter(migration, true),
      ...privateTablesCreatedAfter(migration, true),
    ],
    routinesCreatedByLaterMigrations: privateRoutinesCreatedAfter(migration, true),
    targetRoutinesCreatedByLaterMigrations: targetRoutinesCreatedAfter(migration, true),
    subscriptionRoutinesCreatedByLaterMigrations: subscriptionRoutinesCreatedAfter(migration, true),
  };
}

/** Current runtime contract for a database migrated up to and including `migration`. */
export function postureThroughMigration(
  migration: string,
  options: RuntimeDatabasePostureOptions = { rlsStrategy: "force" },
): RuntimeDatabasePostureOptions {
  return {
    ...options,
    tablesCreatedByLaterMigrations: [
      ...publicTablesCreatedAfter(migration, false),
      ...privateTablesCreatedAfter(migration, false),
    ],
    routinesCreatedByLaterMigrations: privateRoutinesCreatedAfter(migration, false),
    targetRoutinesCreatedByLaterMigrations: targetRoutinesCreatedAfter(migration, false),
    subscriptionRoutinesCreatedByLaterMigrations: subscriptionRoutinesCreatedAfter(
      migration,
      false,
    ),
  };
}

const ACCESS_CONTRACT_MIGRATION = "2151_runtime_access_contract.sql";

/** The rights 2151 declares for each `opengeni_private` table. */
function declaredPrivateTableRights(): Map<string, string> {
  const sql = readFileSync(join(migrationsDirectory, ACCESS_CONTRACT_MIGRATION), "utf8");
  const declared = new Map<string, string>();
  for (const [, rights, names] of sql.matchAll(
    /\('table', 'opengeni_private', '\{([A-Z,]+)\}', '\{\}', ARRAY\[([^\]]+)\]\)/g,
  )) {
    for (const [, name] of names!.matchAll(/'([^']+)'/g))
      declared.set(name!, rights!.split(",").sort().join());
  }
  if (declared.size === 0) throw new Error("2151 declares no private table");
  return declared;
}

/**
 * The catalog snapshot of a database stopped at an older migration, as the
 * later settings- and ACL-only migrations leave it. 1866 and 1931 pin pg_temp
 * last on owner routine search paths (a maintenance probe routine that pins
 * exactly `pg_catalog` gets `pg_catalog, <data schema>, pg_temp`), and 1968
 * and 1989 revoke runtime and PUBLIC EXECUTE on owner trigger functions and
 * the activity revision seed.
 * Current readiness requires both, and neither changes what an older
 * migration under test creates or drops.
 *
 * Before 2151 there is no access contract. A few private tables that no list
 * in readiness names are bounded only by their rows there, so a table that
 * holds exactly the rights 2151 declares for it counts as declared here: its
 * rights are left out. Any other right on it is still refused.
 */
export function asLaterPathAndAclMigrationsLeaveIt(
  posture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): RuntimeDatabasePosture {
  const schema = options.targetSchema?.trim() || "public";
  const owner = posture.tables.find((table) => table.name === "sessions")?.owner;
  const probes = new Set<string>(MAINTENANCE_PROBE_OWNER_ROUTINES);
  const repin = <T extends RuntimeRoutinePosture>(routine: T, isPrivate: boolean): T => {
    const ownerTrigger =
      routine.extensionMember !== true &&
      routine.owner === owner &&
      (routine.triggerCallable === true ||
        (isPrivate && routine.name === ACTIVITY_REVISION_SEED_ROUTINE));
    return {
      ...routine,
      configuration: routine.configuration?.map((value) =>
        value !== "search_path=pg_catalog"
          ? value
          : isPrivate && probes.has(routine.name)
            ? `search_path=pg_catalog, ${schema}, pg_temp`
            : "search_path=pg_catalog, pg_temp",
      ),
      ...(ownerTrigger ? { execute: false, publicExecute: false } : {}),
    };
  };
  const beforeContract = !posture.privateTables.some(
    (table) => table.name === RUNTIME_ACCESS_CONTRACT_TABLE,
  );
  const declared = beforeContract ? declaredPrivateTableRights() : new Map<string, string>();
  const withoutDeclaredRights = (table: RuntimePrivateTablePosture): RuntimePrivateTablePosture =>
    DECLARED_PRIVATE_TABLES.has(table.name) ||
    declared.get(table.name) !== heldTableRights(table).join()
      ? table
      : {
          ...table,
          select: false,
          insert: false,
          update: false,
          delete: false,
          columnPrivileges: [],
        };
  return {
    ...posture,
    privateTables: posture.privateTables.map(withoutDeclaredRights),
    privateRoutines: posture.privateRoutines.map((routine) => repin(routine, true)),
    targetRoutines: posture.targetRoutines.map((routine) => repin(routine, false)),
  };
}

/**
 * {@link assertRuntimeDatabasePosture} for a database stopped at an older
 * migration, evaluated as the later path and ACL migrations leave it
 * ({@link asLaterPathAndAclMigrationsLeaveIt}).
 */
export async function assertPredecessorRuntimePosture(
  db: Parameters<typeof inspectRuntimeDatabasePosture>[0],
  options: RuntimeDatabasePostureOptions,
): Promise<void> {
  const posture = asLaterPathAndAclMigrationsLeaveIt(
    await inspectRuntimeDatabasePosture(db, options),
    options,
  );
  const violations = evaluateRuntimeDatabasePosture(posture, options);
  if (violations.length > 0) throw new RuntimeDatabasePostureError(violations);
}

/**
 * {@link assertRuntimeDatabasePosture} for a database that was provisioned
 * before some of its migrations and not since. Provisioning then still has to
 * grant declared rights on routines those migrations added; nothing else may
 * be wrong.
 */
export async function assertPostureBeforeProvisioning(
  db: Parameters<typeof inspectRuntimeDatabasePosture>[0],
  options: RuntimeDatabasePostureOptions,
): Promise<void> {
  const posture = await inspectRuntimeDatabasePosture(db, options);
  const missing = new Set(missingAccessViolations(posture, options));
  const violations = evaluateRuntimeDatabasePosture(posture, options).filter(
    (violation) => !missing.has(violation),
  );
  if (violations.length > 0) throw new RuntimeDatabasePostureError(violations);
}
