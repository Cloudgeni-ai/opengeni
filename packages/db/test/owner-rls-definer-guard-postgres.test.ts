import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { OWNER_RLS_DEFINERS_REVIEWED } from "./fixtures/owner-rls-definers-reviewed";

// A SECURITY DEFINER routine runs as the migration owner. Production's owner
// bypasses row security, but the owner docs/deployment.md describes for other
// installs (NOSUPERUSER NOBYPASSRLS, FORCE RLS) does not: there a routine that
// reads row-secured tables sees only what a policy admits the owner to, which
// is nothing outside a tenant's scope unless it opens a capability that admits
// those tables (1775 fixed twenty-two routines and triggers that did not).
// Tests run with production's posture, so they cannot see this. This guard
// reads the migrated catalog instead: every definer (trigger functions too)
// the owner owns that names a row-secured table must open a capability, or be
// listed, with the reason it is safe, in fixtures/owner-rls-definers-reviewed.ts;
// and a routine that opens only a maintenance claim or the session tenancy
// fence must name only tables that claim or fence admits.
//
// A table needs no capability when a policy admits its owner outright
// (USING (true) for the owner, or exactly CURRENT_USER = <owner>). A routine
// opens one when it calls maintenance_claim_open (register the operation's
// grants in maintenance_claim_grants, as 1724 does), writes or checks a
// *_capability/*_capabilities helper or table, takes the session tenancy
// fence, or sets the opengeni.* tenant settings itself.

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("owner-rls-definer-guard");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
});

const OPENS_CAPABILITY =
  /maintenance_claim_open|[a-z_]*_capabilit(?:y|ies)[a-z_]*|session_tenancy_fence|set_config\(\s*'opengeni\./i;

async function catalog() {
  const [data] = await shared.admin<{ schema: string; owner: string }[]>`
    select relnamespace::regnamespace::text as schema, pg_get_userbyid(relowner) as owner
    from pg_class where relname = 'sessions' and relkind in ('r', 'p')
      and relnamespace <> 'opengeni_private'::regnamespace`;
  const schema = data!.schema;
  // Row-secured tables no policy admits the owner to outright.
  const hidden = await shared.admin<{ name: string }[]>`
    select c.relname as name from pg_class c
    where c.relnamespace = ${schema}::regnamespace and c.relrowsecurity
      and c.relkind in ('r', 'p')
      and not exists (
        select 1 from pg_policy p
        where p.polrelid = c.oid and p.polpermissive and p.polcmd in ('*', 'r')
          and (
            (pg_get_expr(p.polqual, p.polrelid) = 'true'
              and p.polroles = array[c.relowner])
            or (pg_get_expr(p.polqual, p.polrelid) ~ '^\\(CURRENT_USER = '
              and pg_get_expr(p.polqual, p.polrelid) !~ ' (AND|OR) ')))`;
  const routines = await shared.admin<{ signature: string; source: string }[]>`
    select format('%s.%s(%s)',
        case n.nspname when ${schema} then '<data>' else n.nspname end, p.proname,
        array_to_string(array(select format_type(t, null) from unnest(p.proargtypes) t), ','))
        as signature,
      p.prosrc as source
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef and n.nspname in ('opengeni_private', ${schema})
      and p.prorettype <> 'event_trigger'::regtype
      and p.proowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass)
    order by 1`;
  // Hidden tables the session tenancy fence admits the owner to.
  const fenced = await shared.admin<{ name: string }[]>`
    select distinct c.relname as name from pg_policy p join pg_class c on c.oid = p.polrelid
    where c.relnamespace = ${schema}::regnamespace and p.polpermissive and p.polcmd in ('*', 'r')
      and pg_get_expr(p.polqual, p.polrelid) like '%session_tenancy_fence%'`;
  return {
    schema,
    hidden: new Set(hidden.map((table) => table.name)),
    fenced: new Set(fenced.map((table) => table.name)),
    routines,
  };
}

test("every owner definer that reads row-secured tables opens a capability or is reviewed", async () => {
  const { hidden, routines } = await catalog();
  expect(routines.length).toBeGreaterThan(500);
  const unopened: Record<string, string[]> = {};
  for (const routine of routines) {
    const words = new Set(routine.source.toLowerCase().match(/\b[a-z_][a-z0-9_]*\b/g) ?? []);
    const tables = [...words].filter((word) => hidden.has(word)).sort();
    if (tables.length > 0 && !OPENS_CAPABILITY.test(routine.source)) {
      unopened[routine.signature] = tables;
    }
  }
  const added = Object.keys(unopened).filter((name) => !(name in OWNER_RLS_DEFINERS_REVIEWED));
  const gone = Object.keys(OWNER_RLS_DEFINERS_REVIEWED).filter((name) => !(name in unopened));
  // A new definer reads these tables without a capability. Under an owner
  // without BYPASSRLS it sees nothing outside its caller's tenant scope: open
  // a maintenance claim (see 1774), or, if its callers always run it in the
  // tenant's own scope, list it with that reason.
  expect(Object.fromEntries(added.map((name) => [name, unopened[name]]))).toEqual({});
  // A reviewed routine now opens a capability or is gone: drop its entry.
  expect(gone).toEqual([]);
  for (const reason of Object.values(OWNER_RLS_DEFINERS_REVIEWED)) {
    expect(reason.length).toBeGreaterThan(20);
  }
}, 60_000);

test("every maintenance operation a routine opens is granted something", async () => {
  const { schema } = await catalog();
  const opened = await shared.admin<{ signature: string; operation: string }[]>`
    select p.oid::regprocedure::text as signature, match[1] as operation
    from pg_proc p,
      lateral regexp_matches(p.prosrc, 'maintenance_claim_open\\(''([^'']*)''\\)', 'g') match
    where p.pronamespace in ('opengeni_private'::regnamespace, ${schema}::regnamespace)
    order by 1, 2`;
  expect(opened.length).toBeGreaterThan(0);
  const grants = await shared.admin<{ operation: string; capability: string }[]>`
    select operation, capability from opengeni_private.maintenance_claim_grants`;
  const ungranted = opened.filter(
    ({ operation }) => !grants.some((grant) => grant.operation === operation),
  );
  // An operation with no grant admits nothing: its routine would still see no row.
  expect(ungranted).toEqual([]);
  // Every grant names an existing table of this schema.
  for (const grant of grants) {
    const [command, relation] = grant.capability.split(":") as [string, string];
    expect(["select", "insert", "update", "delete", "visibility"]).toContain(command);
    const [row] = await shared.admin<{ exists: boolean }[]>`
      select to_regclass(${relation}) is not null as exists`;
    expect({ capability: grant.capability, exists: row!.exists }).toEqual({
      capability: grant.capability,
      exists: true,
    });
    expect(relation.startsWith(`${schema}.`) || relation.startsWith(`"${schema}".`)).toBe(true);
  }
}, 60_000);

test("a routine that opens a maintenance claim or the fence reads only what they admit", async () => {
  const { hidden, fenced, routines } = await catalog();
  const grants = await shared.admin<{ operation: string; capability: string }[]>`
    select operation, capability from opengeni_private.maintenance_claim_grants
    where capability !~ '^visibility:'`;
  const uncovered: Record<string, string[]> = {};
  for (const routine of routines) {
    // Comments may name any table.
    const source = routine.source.replace(/--[^\n]*/g, "");
    const fence = source.includes("open_session_tenancy_fence_inventory");
    const operations = [...source.matchAll(/maintenance_claim_open\('([a-z_0-9]+)'\)/g)].map(
      (match) => match[1]!,
    );
    if (!fence && operations.length === 0) continue;
    // A routine that also opens another capability is judged by the first test.
    const rest = source.replace(/maintenance_claim_open|[a-z_]*session_tenancy_fence[a-z_]*/g, "");
    if (OPENS_CAPABILITY.test(rest)) continue;
    const words = new Set(source.toLowerCase().match(/\b[a-z_][a-z0-9_]*\b/g) ?? []);
    const missing = [...words]
      .filter((word) => hidden.has(word))
      .filter((table) => !(fence && fenced.has(table)))
      .filter(
        (table) =>
          !grants.some(
            (grant) =>
              operations.includes(grant.operation) && grant.capability.endsWith(`.${table}`),
          ),
      )
      .sort();
    if (missing.length > 0) uncovered[routine.signature] = missing;
  }
  // Each of these tables hides every other tenant's rows from the routine:
  // grant its operation the table in maintenance_claim_grants (and give the
  // table its zz_maintenance_claim_ policy, as 1725-1772 do).
  expect(uncovered).toEqual({});
}, 60_000);
