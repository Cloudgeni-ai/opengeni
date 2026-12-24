/**
 * Finds the packages/db tests that judge the whole migrated schema, so a PR
 * that adds or changes a migration runs them itself (pr-fast-plan.ts). No
 * import leads from a migration to them, and their break otherwise fails a
 * whole batch (#9484).
 *
 * A test is one when it runs on a real migrated database and either
 * - one of its SQL templates reads a system catalog without naming the objects
 *   it wants, so an object a migration adds is judged too; limiting the query
 *   to schemas, owners or kinds of object names none; or
 * - it is a readiness suite, `runtime-posture*.test.ts`.
 * A new guard therefore needs no entry here.
 */

const TEST_DIRECTORY = "packages/db/test/";
const MIGRATIONS = "packages/db/drizzle/";

const REAL_DATABASE = /\bacquire\w*TestDatabase\s*\(/;
const TEMPLATE = /`((?:[^`\\]|\\.)*)`/g;

const CATALOG_READ =
  /\b(?:from|join)\s+(?:pg_catalog\.)?(?:pg_(?:proc|policy|policies|class|trigger|constraint|index|indexes|attribute|type|tables)|information_schema\.\w+)\b/i;

/** `n.nspname in ('public', …)` and the like: which schemas, not which objects. */
const SCHEMA_FILTER =
  /\b(?:\w+\.)?(?:nspname|table_schema|routine_schema|schemaname)\s*(?:=|<>|!~|~|not\s+in|in|not\s+like|like)\s*(?:'[^']*'|\$\{[^}]*\}(?:::\w+)?|any\s*\([^)]*\)|\([^)]*\))/gi;

/**
 * A comparison that picks objects by name: a name column or a rendered
 * object against a value or a list, or a name resolved to its object.
 */
const NAMED_OBJECT = [
  /(?:\b\w*name|\boid|relid|::reg(?:class|procedure|proc)::text)\s*(?:=\s*(?:'|\$|any\b)|(?<!not\s)in\s*(?:\(|\$)|(?<!!)~|(?<!not\s)i?like\b)/i,
  /(?:'|\})\s*::reg(?:class|procedure|proc)\b/i,
  /\bto_reg\w+\s*\(/i,
];

/** Whether an SQL text reads a system catalog without naming its objects. */
export function readsWholeCatalog(sql: string): boolean {
  if (!CATALOG_READ.test(sql)) return false;
  const rest = sql.replace(SCHEMA_FILTER, "");
  return !NAMED_OBJECT.some((pattern) => pattern.test(rest));
}

/** Whether a packages/db test judges the whole migrated schema. */
export function isSchemaGuard(path: string, source: string): boolean {
  if (!path.startsWith(TEST_DIRECTORY) || !path.endsWith(".test.ts")) return false;
  if (path.startsWith(`${TEST_DIRECTORY}runtime-posture`)) return true;
  if (!REAL_DATABASE.test(source)) return false;
  return [...source.matchAll(TEMPLATE)].some((match) => readsWholeCatalog(match[1]!));
}

/** The schema guards among `unitTests` when the change touches a migration; else none. */
export function changedMigrationGuards(
  changedFiles: readonly string[],
  unitTests: readonly string[],
  read: (path: string) => string | null,
): string[] {
  if (!changedFiles.some((path) => path.startsWith(MIGRATIONS))) return [];
  return unitTests
    .filter((path) => path.startsWith(TEST_DIRECTORY) && isSchemaGuard(path, read(path) ?? ""))
    .sort();
}
