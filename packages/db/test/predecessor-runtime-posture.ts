import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTIVITY_REVISION_SEED_ROUTINE,
  evaluateRuntimeDatabasePosture,
} from "../src/runtime-posture/contract";
import {
  inspectRuntimeDatabasePosture,
  RuntimeDatabasePostureError,
} from "../src/runtime-posture/inspection";
import { MAINTENANCE_PROBE_OWNER_ROUTINES } from "../src/runtime-posture/maintenance-probes";
import {
  type RuntimeDatabasePosture,
  type RuntimeDatabasePostureOptions,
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

/**
 * The catalog snapshot of a database stopped at an older migration, as the
 * later settings- and ACL-only migrations leave it. 1866 and 1931 pin pg_temp
 * last on owner routine search paths (a maintenance probe routine that pins
 * exactly `pg_catalog` gets `pg_catalog, <data schema>, pg_temp`), and 1968
 * and 1989 revoke runtime and PUBLIC EXECUTE on owner trigger functions and
 * the activity revision seed.
 * Current readiness requires both, and neither changes what an older
 * migration under test creates or drops.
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
  return {
    ...posture,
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
