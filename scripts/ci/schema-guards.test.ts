import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { changedMigrationGuards, isSchemaGuard, readsWholeCatalog } from "./schema-guards";
import { discoverTestFiles } from "./workspace";

const PATH = "packages/db/test/new-guard-postgres.test.ts";
const onDatabase = (sql: string) =>
  `const db = await acquireSharedTestDatabase("x");\nawait db.admin\`${sql}\`;`;

test("a catalog query is whole-schema until it names its objects", () => {
  for (const sql of [
    "select p.oid::regprocedure::text as routine from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog', 'information_schema') and p.prosecdef",
    "select c.relname from pg_catalog.pg_class c where c.relnamespace = ${schema}::regnamespace and c.relkind = 'r'",
    "select tablename from pg_policies where schemaname = 'public' and not permissive = 'PERMISSIVE'",
    "select table_name from information_schema.role_table_grants where table_schema = ${schema} and grantee = 'app'",
    "select conname from pg_constraint where contype = 'f'",
    // Leaving a name out still judges every other object.
    "select relname from pg_class where relname not in ('sessions') and relkind = 'r'",
  ])
    expect(`${sql}: ${readsWholeCatalog(sql)}`).toBe(`${sql}: true`);
  for (const sql of [
    "select proconfig from pg_proc where proname = 'claim_turn'",
    "select proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = any(${names})",
    "select relname from pg_class where relname in ${admin(TABLES)} and relkind = 'r'",
    "select prosrc from pg_proc where oid = 'public.claim_turn(uuid)'::regprocedure",
    "select polname from pg_policy where polrelid = ${table}::regclass",
    "select indisvalid from pg_index where indexrelid = to_regclass('public.sessions_pkey')",
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'sessions'",
    "select id from sessions",
  ])
    expect(`${sql}: ${readsWholeCatalog(sql)}`).toBe(`${sql}: false`);
});

test("a guard runs on a real database, in packages/db", () => {
  const scan = "select conname from pg_constraint where contype = 'f'";
  expect(isSchemaGuard(PATH, onDatabase(scan))).toBe(true);
  expect(isSchemaGuard(PATH, `const sql = \`${scan}\`;`)).toBe(false);
  expect(isSchemaGuard("apps/api/test/x-postgres.test.ts", onDatabase(scan))).toBe(false);
  expect(isSchemaGuard("packages/db/test/helpers/x.ts", onDatabase(scan))).toBe(false);
  expect(isSchemaGuard("packages/db/test/runtime-posture-new-postgres.test.ts", "")).toBe(true);
});

test("only a migration change selects them, and a new guard needs no list", () => {
  const sources: Record<string, string> = {
    [PATH]: onDatabase("select proname from pg_proc where prosecdef"),
    "packages/db/test/one-table-postgres.test.ts": onDatabase(
      "select relname from pg_class where relname = 'sessions'",
    ),
  };
  const select = (changed: string) =>
    changedMigrationGuards([changed], Object.keys(sources), (path) => sources[path] ?? null);
  expect(select("packages/db/drizzle/9999_new.sql")).toEqual([PATH]);
  expect(select("packages/db/src/database.ts")).toEqual([]);
});

test("the repository's guards of routines, policies, grants and readiness are selected", () => {
  const guards = changedMigrationGuards(
    ["packages/db/drizzle/9999_new.sql"],
    discoverTestFiles().unit,
    (path) => readFileSync(path, "utf8"),
  );
  // Examples of each kind, not the selection: that follows the rule.
  expect(guards).toEqual(
    expect.arrayContaining(
      [
        "foreign-key-set-null-columns",
        "learning-refusal-audit-postgres",
        "organization-isolation-evidence",
        "owner-definer-qualified-types-postgres",
        "owner-rls-definer-guard-postgres",
        "owner-rls-maintenance-definers-postgres",
        "owner-routine-temp-schema-postgres",
        "owner-trigger-runtime-execute-postgres",
        "runtime-posture-compatibility-postgres",
        "runtime-posture-public-acl-postgres",
      ].map((name) => `packages/db/test/${name}.test.ts`),
    ),
  );
  // A test of named objects stays with the sample and Batch.
  expect(guards).not.toContain("packages/db/test/sessions-owner-policies-postgres.test.ts");
});
