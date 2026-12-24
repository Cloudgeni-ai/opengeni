import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";

// An installation can keep its tables in its own schema while an administrator
// put pgcrypto in `public` (docs/embedding.md). A routine that pins its
// search_path then finds an extension's functions only when the path, or the
// call itself, names the schema they are in. PostgreSQL doesn't look until the
// call runs, so nothing else notices a routine that can't.
setDefaultTimeout(180_000);
const migration = readFileSync(
  new URL("../drizzle/2214_routines_hash_without_pgcrypto.sql", import.meta.url),
  "utf8",
);
let shared: RestrictedRuntimeTestDatabase;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("extension-functions");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
}, 600_000);
afterAll(async () => await shared?.release(), 60_000);

type Routine = { routine: string; source: string; path: string | null };

const routines = async (): Promise<Routine[]> =>
  await shared.admin<Routine[]>`
  select p.oid::regprocedure::text as routine, p.prosrc as source,
    (select substr(setting, length('search_path=') + 1) from unnest(p.proconfig) setting
      where setting like 'search_path=%') as path
  from pg_proc p
  where p.pronamespace in (${shared.schema}::regnamespace, 'opengeni_private'::regnamespace)
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass
      and d.objid = p.oid and d.deptype = 'e')
  order by 1`;

/** The calls to an extension's functions that a routine can't resolve. */
function unresolved(routine: Routine, functions: Map<string, Set<string>>): string[] {
  if (routine.path === null) return []; // runs with its caller's search_path
  const path = routine.path.split(",").map((name) => name.trim().replaceAll('"', ""));
  const code = routine.source.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const found = new Set<string>();
  for (const [, schema, name] of code.matchAll(/(?:\b([a-z_]\w*)\.)?\b([a-z_]\w*)\s*\(/g)) {
    const homes = functions.get(name!);
    if (!homes || homes.has("pg_catalog")) continue;
    if (schema ? !homes.has(schema) : !path.some((entry) => homes.has(entry))) {
      found.add(schema ? `${schema}.${name}` : name!);
    }
  }
  return [...found];
}

const extensionFunctions = async () => {
  const rows = await shared.admin<Array<{ name: string; homes: string[] }>>`
    select p.proname::text as name, array_agg(distinct n.nspname::text) as homes
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.proname in (select e.proname from pg_proc e join pg_depend d
      on d.classid = 'pg_proc'::regclass and d.objid = e.oid and d.deptype = 'e')
    group by 1`;
  return new Map(rows.map((row) => [row.name, new Set(row.homes)]));
};

test("every routine finds the extension functions it calls with pgcrypto in public", async () => {
  const [pgcrypto] = await shared.admin`
    select extnamespace::regnamespace::text as schema from pg_extension where extname = 'pgcrypto'`;
  expect(pgcrypto!.schema).toBe("public");
  const functions = await extensionFunctions();
  expect(functions.get("digest")).toEqual(new Set(["public"]));

  const all = await routines();
  expect(all.length).toBeGreaterThan(1_000);
  expect(
    all.flatMap((routine) =>
      unresolved(routine, functions).map((name) => `${routine.routine} calls ${name}`),
    ),
  ).toEqual([]);

  // The check itself sees both faults, and accepts both ways to name the schema.
  const probe = (source: string, path: string) =>
    unresolved({ routine: "probe()", source, path }, functions);
  expect(probe("SELECT digest(x, 'sha256')", "pg_catalog, og_data, pg_temp")).toEqual(["digest"]);
  expect(probe(`SELECT ${shared.schema}.digest(x, 'sha256')`, "pg_catalog, public")).toEqual([
    `${shared.schema}.digest`,
  ]);
  expect(probe("SELECT digest(x, 'sha256')", "pg_catalog, public, pg_temp")).toEqual([]);
  expect(probe("SELECT public.digest(x, 'sha256')", "pg_catalog")).toEqual([]);
});

test("the built-in hash equals pgcrypto's, so stored hashes still match", async () => {
  const [row] = await shared.admin`
    select bool_and(sha256(convert_to(value, 'UTF8'))
      = public.digest(convert_to(value, 'UTF8'), 'sha256')) as same,
      sha256(null::bytea) is null and public.digest(null::bytea, 'sha256') is null as nulls
    from (values (''), ('a'), ('æøå 漢字 🙂'), (repeat('{"key": 1}', 100000))) as input(value)`;
  expect(row).toEqual({ same: true, nulls: true });
});

test("running the migration again changes nothing", async () => {
  const snapshot = async () =>
    await shared.admin`
    select p.oid::regprocedure::text as routine, pg_get_functiondef(p.oid) as definition,
      p.proowner, p.proacl::text as acl
    from pg_proc p where p.prokind = 'f'
      and p.pronamespace in (${shared.schema}::regnamespace, 'opengeni_private'::regnamespace)
      and p.prosrc like '%sha256(%' order by 1`;
  const before = await snapshot();
  expect(before.length).toBeGreaterThanOrEqual(9);
  await shared.admin.begin(async (tx) => {
    await tx.unsafe(`set local search_path to ${shared.schema}, opengeni_private, public`);
    await tx.unsafe(migration);
  });
  expect(await snapshot()).toEqual(before);
});
