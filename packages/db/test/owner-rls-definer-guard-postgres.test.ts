import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { orchestratorJobsSchema } from "../src/orchestrator-jobs";
import {
  OWNER_CLAIM_ROUTINES_TENANT_ACCESS,
  OWNER_RLS_DEFINERS_REVIEWED,
} from "./fixtures/owner-rls-definers-reviewed";

// A SECURITY DEFINER routine runs as the migration owner. Production's owner
// bypasses row security, but the owner docs/deployment.md describes for other
// installs (NOSUPERUSER NOBYPASSRLS, FORCE RLS) does not: there a routine that
// reads row-secured tables sees only what a policy admits the owner to, which
// is nothing outside a tenant's scope unless it opens a capability that admits
// those tables (owner_rls_maintenance_definers fixed the routines that did not).
// Tests run with production's posture, so they cannot see this. This guard
// reads the migrated catalog instead, for definers (trigger functions too) the
// owner owns in any schema:
//   1. one that names a row-secured table, or runs dynamic SQL, must open a
//      capability, or be listed with the reason it is safe in
//      fixtures/owner-rls-definers-reviewed.ts;
//   2. it opens a maintenance claim only for an operation named literally,
//      and that operation is granted something;
//   3. one that opens only a maintenance claim or the session tenancy fence
//      inventory may read and write only what they admit, per command;
//   4. its search_path is pinned and lists pg_temp once and last, so a
//      caller's temporary table, view or type cannot stand in for one it
//      names. This rule also covers every invoker helper and trigger function
//      the owner owns that pins a path: inside a definer they run as the
//      owner under their own path. It covers every PL/pgSQL routine too,
//      whoever owns it and pinned or not: PL/pgSQL resolves declared variable
//      types once per session, so a caller that runs one first could leave its
//      own temporary type in it for a later definer. SQL-language routines
//      that pin no path (so they can be inlined) resolve names on each call,
//      under their caller's path, so their bodies must name every type and
//      table by schema. There are no exceptions: every owner routine that
//      pins a path lists pg_temp last (1931 pinned the last 27).
//
// A table needs no capability when a policy admits its owner outright
// (USING (true) for the owner or PUBLIC, or exactly CURRENT_USER = <owner>).
// A routine opens one when it calls maintenance_claim_open (register the
// operation's grants in maintenance_claim_grants), inserts into a
// *_capabilities table, calls an open_/grant_ *_capability helper or a
// *_capability_open one, takes the session tenancy fence, or sets an
// opengeni.* tenant setting to a value. Checking a capability, or clearing a
// setting, opens nothing. Comments are ignored; string literals are not,
// since dynamic SQL names its tables in them.

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("owner-rls-definer-guard");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
});

/** Source without comments; string literals stay, since dynamic SQL names tables in them. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, "");
}

/** Call or write sites that open a capability, never checks of one. */
const CLAIM = /\bmaintenance_claim_open\s*\(/i;
const FENCE =
  /\b(?:open_session_tenancy_fence[a-z_]*|acquire_[a-z_]*session_tenancy_fences?)\s*\(/i;
const OTHER_OPENERS = [
  /\binsert\s+into\s+(?:[a-z_"]+\.)?[a-z_]*_capabilities\b/i,
  /\b(?:open|grant)_[a-z_]*capabilit(?:y|ies)[a-z_]*\s*\(/i,
  /\b[a-z_]*_capability_open\s*\(/i,
  // Setting a tenant setting (not clearing one) scopes the owner to it.
  /\bset_config\(\s*'opengeni\.[a-z0-9_.]+'\s*,\s*(?!''|null\b)/i,
];
function opensOther(source: string): boolean {
  return OTHER_OPENERS.some((pattern) => pattern.test(source));
}
function opensCapability(source: string): boolean {
  return CLAIM.test(source) || FENCE.test(source) || opensOther(source);
}
const DYNAMIC_SQL = /\bexecute\s+(?!function\b|procedure\b)/i;

async function catalog() {
  const [data] = await shared.admin<{ schema: string; owner: string }[]>`
    select relnamespace::regnamespace::text as schema, pg_get_userbyid(relowner) as owner
    from pg_class where relname = 'sessions' and relkind in ('r', 'p')
      and relnamespace <> 'opengeni_private'::regnamespace`;
  const schema = data!.schema;
  // Row-secured tables, in any schema, that no policy admits the owner to
  // outright: USING (true) for the owner or PUBLIC, or exactly CURRENT_USER =
  // the owner (by name, or read from the table's own pg_class row).
  const hidden = await shared.admin<{ name: string }[]>`
    select c.relname as name from pg_class c
    where c.relowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass)
      and c.relrowsecurity and c.relkind in ('r', 'p')
      and not exists (
        select 1 from pg_policy p, lateral (select pg_get_expr(p.polqual, p.polrelid) as qual) q
        where p.polrelid = c.oid and p.polpermissive and p.polcmd in ('*', 'r')
          and p.polroles && array[c.relowner, 0::oid]
          and (q.qual = 'true'
            or substring(q.qual from '^\\(CURRENT_USER = ''([^'']+)''::name\\)$')
              = pg_get_userbyid(c.relowner)
            or to_regclass(substring(q.qual from
              '^\\(CURRENT_USER = \\( SELECT pg_get_userbyid\\([a-z_]+\\.relowner\\) AS pg_get_userbyid\\s+FROM pg_class(?: [a-z_]+)?\\s+WHERE \\([a-z_]+\\.oid = \\(''([^'']+)''::regclass\\)::oid\\)\\)\\)$'))
              = c.oid))`;
  // Every schema but the system ones: a definer anywhere runs as the owner.
  const routines = await shared.admin<
    { signature: string; source: string; searchPath: string | null }[]
  >`
    select format('%s.%s(%s)',
        case n.nspname when ${schema} then '<data>' else n.nspname end, p.proname,
        array_to_string(array(select format_type(t, null) from unnest(p.proargtypes) t), ','))
        as signature,
      p.prosrc as source,
      (select setting from unnest(p.proconfig) setting where setting like 'search_path=%')
        as "searchPath"
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema')
      and p.prolang in (select oid from pg_language where lanname in ('sql', 'plpgsql'))
      and p.prorettype <> 'event_trigger'::regtype
      and p.proowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass)
    order by 1`;
  // Hidden tables the session tenancy fence admits the owner to, per command.
  const fenced = await shared.admin<{ name: string; command: string }[]>`
    select distinct c.relname as name, p.polcmd::text as command
    from pg_policy p join pg_class c on c.oid = p.polrelid
    where c.relnamespace = ${schema}::regnamespace and p.polpermissive
      and pg_get_expr(coalesce(p.polqual, p.polwithcheck), p.polrelid) like '%session_tenancy_fence%'`;
  const fencedFor = (table: string, command: string) =>
    fenced.some(
      (row) =>
        row.name === table &&
        (row.command === "*" ||
          row.command === { select: "r", insert: "a", update: "w", delete: "d" }[command]),
    );
  return { schema, hidden: new Set(hidden.map((table) => table.name)), fencedFor, routines };
}

function hiddenTables(source: string, hidden: Set<string>): string[] {
  const words = new Set(
    code(source)
      .toLowerCase()
      .match(/\b[a-z_][a-z0-9_]*\b/g) ?? [],
  );
  return [...words].filter((word) => hidden.has(word)).sort();
}

/** The commands a routine's source runs on a table: select, plus any write verb naming it. */
function commandsOn(source: string, table: string): string[] {
  const commands = new Set(["select"]);
  const target = `(?:only\\s+)?(?:[a-z_"{}]+\\.)?"?${table}"?\\b`;
  const verbs: [string, string][] = [
    ["insert", `\\binsert\\s+into\\s+${target}`],
    ["update", `\\bupdate\\s+${target}`],
    ["delete", `\\bdelete\\s+from\\s+${target}`],
  ];
  for (const [command, pattern] of verbs) {
    if (new RegExp(pattern, "i").test(source)) commands.add(command);
  }
  return [...commands];
}

test("every owner definer that reads row-secured tables opens a capability or is reviewed", async () => {
  const { hidden, routines } = await catalog();
  expect(routines.length).toBeGreaterThan(500);
  const unopened: Record<string, string[]> = {};
  for (const routine of routines) {
    const source = code(routine.source);
    if (opensCapability(source)) continue;
    const tables = hiddenTables(source, hidden);
    // Dynamic SQL can name any table.
    if (DYNAMIC_SQL.test(source)) tables.push("<dynamic SQL>");
    if (tables.length > 0) unopened[routine.signature] = tables;
  }
  const added = Object.keys(unopened).filter((name) => !(name in OWNER_RLS_DEFINERS_REVIEWED));
  const gone = Object.keys(OWNER_RLS_DEFINERS_REVIEWED).filter((name) => !(name in unopened));
  // A new definer reads these tables without a capability. Under an owner
  // without BYPASSRLS it sees nothing outside its caller's tenant scope: open
  // a maintenance claim (see owner_rls_maintenance_definers), or, if its callers always run it in the
  // tenant's own scope, list it with that reason.
  expect(Object.fromEntries(added.map((name) => [name, unopened[name]]))).toEqual({});
  // A reviewed routine now opens a capability or is gone: drop its entry.
  expect(gone).toEqual([]);
  for (const reason of Object.values(OWNER_RLS_DEFINERS_REVIEWED)) {
    expect(reason.length).toBeGreaterThan(20);
  }
}, 60_000);

test("every maintenance operation a routine opens is named and granted something", async () => {
  const { schema, routines } = await catalog();
  // An operation passed as a variable cannot be checked against its grants.
  const unnamed = routines
    .filter((routine) =>
      [...code(routine.source).matchAll(/\bmaintenance_claim_open\s*\(\s*([^)]*)\)/gi)].some(
        (match) => !/^'[a-z_0-9]+'$/.test(match[1]!.trim()),
      ),
    )
    .map((routine) => routine.signature);
  expect(unnamed).toEqual([]);
  const opened = routines.flatMap((routine) =>
    [...code(routine.source).matchAll(/maintenance_claim_open\('([a-z_0-9]+)'\)/g)].map(
      (match) => ({ signature: routine.signature, operation: match[1]! }),
    ),
  );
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

test("a routine that opens a maintenance claim or the fence reads and writes only what they admit", async () => {
  const { hidden, fencedFor, routines } = await catalog();
  const grants = await shared.admin<{ operation: string; capability: string }[]>`
    select operation, capability from opengeni_private.maintenance_claim_grants
    where capability !~ '^visibility:'`;
  const uncovered: Record<string, string[]> = {};
  for (const routine of routines) {
    const source = code(routine.source);
    const fence = /\bopen_session_tenancy_fence_inventory\s*\(/i.test(source);
    const operations = [...source.matchAll(/maintenance_claim_open\('([a-z_0-9]+)'\)/g)].map(
      (match) => match[1]!,
    );
    if (!fence && operations.length === 0) continue;
    // A routine that also opens another capability, or a single workspace's
    // fence, is judged by the first test.
    if (
      opensOther(source) ||
      FENCE.test(source.replace(/open_session_tenancy_fence_inventory/gi, ""))
    ) {
      continue;
    }
    const missing = hiddenTables(source, hidden)
      .flatMap((table) => commandsOn(source, table).map((command) => ({ table, command })))
      .filter(({ table, command }) => !(fence && fencedFor(table, command)))
      .filter(
        ({ table, command }) =>
          !grants.some(
            (grant) =>
              operations.includes(grant.operation) &&
              grant.capability.startsWith(`${command}:`) &&
              grant.capability.endsWith(`.${table}`),
          ),
      )
      .map(({ table, command }) => `${command}:${table}`)
      .sort();
    if (missing.length > 0) uncovered[routine.signature] = missing;
  }
  // Each of these hides every other tenant's rows from the routine: grant its
  // operation the command on the table in maintenance_claim_grants (and give
  // the table its zz_maintenance_claim_ policy, as the per-table migrations
  // do), or, if it reaches them only in its caller's own tenant scope, list
  // exactly these in OWNER_CLAIM_ROUTINES_TENANT_ACCESS with the reason.
  expect(uncovered).toEqual(
    Object.fromEntries(
      Object.entries(OWNER_CLAIM_ROUTINES_TENANT_ACCESS).map(([name, entry]) => [
        name,
        [...entry.access],
      ]),
    ),
  );
}, 60_000);

// The schemas a search_path setting lists, parsed as PostgreSQL does.
function searchPathEntries(setting: string): string[] {
  return setting
    .split(",")
    .map((entry) => entry.trim())
    .map((entry) =>
      /^".*"$/.test(entry) ? entry.slice(1, -1).replaceAll('""', '"') : entry.toLowerCase(),
    );
}
function listsTempLast(setting: string | null): boolean {
  if (setting === null) return false;
  const entries = searchPathEntries(setting);
  // A session's own temporary schema (pg_temp_N) named outright is searched
  // where it stands, so it counts as pg_temp.
  const temporary = entries.filter((entry) => entry === "pg_temp" || /^pg_temp_\d+$/.test(entry));
  return entries.length > 1 && entries.at(-1) === "pg_temp" && temporary.length === 1;
}

// Where a body changes search_path itself (set_config('search_path', ...),
// SET [LOCAL | SESSION] search_path, RESET search_path or RESET ALL, also
// inside dynamic SQL strings), the path it sets, unless that lists pg_temp
// once and last. Later statements resolve names with that path; RESET goes
// back to the session's own path, which searches pg_temp first.
function pathChangesWithoutTempLast(source: string): string[] {
  const list = tokens(source);
  const found: string[] = [];
  // A concatenated path passes only if its last piece is a literal ending in
  // pg_temp and no other piece names a temporary schema.
  const concatenatedEndsInTemp = (path: Token[]) => {
    const last = path.at(-1);
    const strings = path.filter((item) => item.kind === "string").map((item) => item.text);
    return (
      last?.kind === "string" &&
      /(^|,)\s*"?pg_temp"?\s*$/.test(last.text) &&
      strings.join(",").match(/pg_temp/gi)?.length === 1
    );
  };
  list.forEach((token, index) => {
    if (token.kind === "string") {
      // Dynamic SQL that changes the path is held to the same rule.
      if (
        /\bsearch_path\b/i.test(token.text) &&
        token.text.trim().toLowerCase() !== "search_path"
      ) {
        found.push(...pathChangesWithoutTempLast(token.text));
      }
      return;
    }
    if (token.kind !== "word") return;
    const next = list[index + 1];
    if (
      token.text === "set_config" &&
      next?.text === "(" &&
      list[index + 2]?.kind === "string" &&
      list[index + 2]!.text.toLowerCase() === "search_path"
    ) {
      // The second argument: everything up to the comma before the third.
      const path: Token[] = [];
      let depth = 0;
      for (let at = index + 4; at < list.length; at++) {
        const item = list[at]!;
        if (item.text === "(") depth++;
        if (item.text === ")") depth--;
        if (depth === 0 && item.text === ",") break;
        if (depth < 0) break;
        path.push(item);
      }
      const safe =
        path.length === 1 && path[0]!.kind === "string"
          ? listsTempLast(path[0]!.text)
          : concatenatedEndsInTemp(path);
      if (!safe) found.push(path.map((item) => item.text).join(" "));
      return;
    }
    if (token.text === "reset" && (next?.text === "search_path" || next?.text === "all")) {
      found.push(`reset ${next.text}`);
      return;
    }
    if (token.text !== "set") return;
    const scoped = next?.text === "local" || next?.text === "session";
    if (list[index + (scoped ? 2 : 1)]?.text !== "search_path") return;
    // Skip `=` or TO, then read the entries up to the end of the statement.
    const entries: string[] = [];
    for (let at = index + (scoped ? 4 : 3); at < list.length && list[at]!.text !== ";"; at++) {
      const item = list[at]!;
      if (item.text === ",") continue;
      entries.push(item.kind === "word" ? item.text : `"${item.text.replaceAll('"', '""')}"`);
    }
    if (!listsTempLast(entries.join(", "))) found.push(entries.join(", "));
  });
  return found;
}

type Token = { kind: "word" | "quoted" | "string" | "symbol"; text: string };

// Comments, dollar-quoted strings, escape (E'') and plain string literals,
// quoted identifiers, words, then any other single symbol.
const LEXEME =
  /(--[^\n]*|\/\*[\s\S]*?\*\/|\s+)|(\$((?:[A-Za-z_][A-Za-z0-9_]*)?)\$[\s\S]*?\$\3\$)|([Ee]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*')|("(?:[^"]|"")*")|([A-Za-z_][A-Za-z0-9_$]*)|(::|[\s\S])/gy;

function tokens(source: string): Token[] {
  const out: Token[] = [];
  LEXEME.lastIndex = 0;
  for (let match = LEXEME.exec(source); match; match = LEXEME.exec(source)) {
    if (match[1] !== undefined) continue;
    if (match[2] !== undefined) {
      const tag = match[3]!.length + 2;
      out.push({ kind: "string", text: match[2].slice(tag, -tag) });
    } else if (match[4] !== undefined) {
      const literal = match[4].replace(/^[Ee]/, "");
      out.push({ kind: "string", text: literal.slice(1, -1).replaceAll("''", "'") });
    } else if (match[5] !== undefined) {
      out.push({ kind: "quoted", text: match[5].slice(1, -1).replaceAll('""', '"') });
    } else if (match[6] !== undefined) {
      out.push({ kind: "word", text: match[6].toLowerCase() });
    } else {
      out.push({ kind: "symbol", text: match[7]! });
    }
  }
  return out;
}

// Type names the grammar maps straight to pg_catalog types, and the keyword
// ANY, which is also a pseudo-type's name. None is looked up through the path.
const KEYWORD_TYPES = new Set([
  "any",
  "bigint",
  "bit",
  "boolean",
  "char",
  "character",
  "dec",
  "decimal",
  "double",
  "float",
  "int",
  "integer",
  "interval",
  "nchar",
  "numeric",
  "real",
  "smallint",
  "time",
  "timestamp",
  "varchar",
]);

/**
 * Names a routine body leaves to the search path that the caller's temporary
 * schema could supply: any unqualified word naming one of `names` (types and
 * relations; functions and operators are never looked up there), a
 * `relation.column%TYPE` whose relation has no schema, a string literal
 * without a schema that is cast to regclass or regtype or passed to
 * to_regclass or to_regtype, and dynamic SQL, whose names this cannot read.
 * Comments are ignored.
 */
function namesThroughPath(source: string, names: ReadonlySet<string>): string[] {
  const list = tokens(source);
  const hits = new Set<string>();
  const nameAt = (index: number): string | undefined => {
    const token = list[index];
    if (token?.kind !== "word") return undefined;
    return token.text;
  };
  list.forEach((token, index) => {
    const before = list[index - 1];
    const after = list[index + 1];
    if (token.kind === "word" || token.kind === "quoted") {
      if (token.kind === "word" && token.text === "execute") {
        const next = nameAt(index + 1);
        if (next !== "function" && next !== "procedure") hits.add("<dynamic SQL>");
        return;
      }
      const relationColumnType =
        before?.text !== "." &&
        after?.text === "." &&
        ["word", "quoted"].includes(list[index + 2]?.kind ?? "") &&
        list[index + 3]?.text === "%" &&
        nameAt(index + 4) === "type";
      if (relationColumnType) {
        hits.add(`${token.text}%TYPE`);
        return;
      }
      if (before?.text === "." || after?.text === ".") return;
      if (token.kind === "word" && KEYWORD_TYPES.has(token.text)) return;
      if (names.has(token.text)) hits.add(token.text);
      return;
    }
    if (token.kind !== "string" || token.text.includes(".")) return;
    let castIndex = index + 2;
    if (nameAt(castIndex) === "pg_catalog" && list[castIndex + 1]?.text === ".") castIndex += 2;
    const castTo = after?.text === "::" ? nameAt(castIndex) : undefined;
    const callee = before?.text === "(" ? nameAt(index - 2) : undefined;
    if (
      (castTo !== undefined && ["regclass", "regtype"].includes(castTo)) ||
      (callee !== undefined && ["to_regclass", "to_regtype"].includes(callee))
    ) {
      hits.add(`'${token.text}'`);
    }
  });
  return [...hits].sort();
}

// Functions that look up the object a text argument names when they run.
const RUNTIME_LOOKUPS = new Set([
  "currval",
  "nextval",
  "pg_indexes_size",
  "pg_relation_size",
  "pg_table_size",
  "pg_total_relation_size",
  "row_security_active",
  "setval",
]);
const REG_TYPES = new Set([
  "regclass",
  "regcollation",
  "regconfig",
  "regdictionary",
  "regoper",
  "regoperator",
  "regproc",
  "regprocedure",
  "regtype",
]);

/**
 * String literals a stored expression (policy, constraint, default or view)
 * looks an object up by without naming every schema: passed to a to_reg*
 * function or another function that resolves its text argument when it runs,
 * or cast to text and then to a reg* type. PostgreSQL resolves these each time
 * the expression runs, with the running session's search path, so a schema
 * that session can create in could supply the object. Literals cast straight
 * to a reg* type are stored by OID and never looked up.
 */
function pathLookups(expression: string): string[] {
  const list = tokens(expression);
  const typeAt = (index: number): string | undefined =>
    list[index]?.text === "pg_catalog" && list[index + 1]?.text === "."
      ? list[index + 2]?.text
      : list[index]?.text;
  const hits: string[] = [];
  list.forEach((token, index) => {
    if (token.kind !== "string") return;
    const callee = list[index - 1]?.text === "(" ? list[index - 2] : undefined;
    const castTo = list[index + 1]?.text === "::" ? typeAt(index + 2) : undefined;
    let label: string | undefined;
    if (
      callee?.kind === "word" &&
      (callee.text.startsWith("to_reg") || RUNTIME_LOOKUPS.has(callee.text))
    ) {
      if (castTo !== undefined && REG_TYPES.has(castTo)) return;
      label = `${callee.text}('${token.text}')`;
    } else if (castTo === "text") {
      let next = index + 3;
      if (list[index + 2]?.text === "pg_catalog") next += 2;
      while (list[next]?.text === ")") next += 1;
      const target = list[next]?.text === "::" ? typeAt(next + 1) : undefined;
      if (target !== undefined && REG_TYPES.has(target)) label = `'${token.text}'::${target}`;
    }
    if (label === undefined) return;
    const inner = tokens(token.text);
    const unqualified = inner.some(
      (part, at) =>
        (part.kind === "word" || part.kind === "quoted") &&
        inner[at - 1]?.text !== "." &&
        inner[at + 1]?.text !== "." &&
        !(part.kind === "word" && KEYWORD_TYPES.has(part.text)),
    );
    if (unqualified) hits.push(label);
  });
  return hits;
}

// Lookups whose path dependence is the point: the three scoped_owner_read
// policies admit only a caller whose path finds the real `workspaces`
// (compared with the OID stored when the policy was created), so any other
// object makes them fail closed.
const PATH_LOOKUPS_REVIEWED = new Set([
  "opengeni_private.session_usage_limit_receipts.scoped_owner_read: to_regclass('workspaces')",
  "opengeni_private.session_usage_limit_roots.scoped_owner_read: to_regclass('workspaces')",
  "opengeni_private.workspace_usage_allowances.scoped_owner_read: to_regclass('workspaces')",
]);

test("stored expressions never look an object up through the running session's path", async () => {
  const { schema } = await catalog();
  const expressions = await shared.admin<{ object: string; expression: string }[]>`
    with objects as (
      select pol.polrelid as relid, pol.polname::text as name,
        concat_ws(' ', pg_get_expr(pol.polqual, pol.polrelid),
          pg_get_expr(pol.polwithcheck, pol.polrelid)) as expression
      from pg_policy pol
      union all
      select con.conrelid, con.conname::text, pg_get_constraintdef(con.oid)
      from pg_constraint con where con.conrelid <> 0 and con.contype = 'c'
      union all
      select def.adrelid, 'default ' || att.attname, pg_get_expr(def.adbin, def.adrelid)
      from pg_attrdef def
      join pg_attribute att on att.attrelid = def.adrelid and att.attnum = def.adnum
      union all
      select c.oid, 'view', pg_get_viewdef(c.oid)
      from pg_class c where c.relkind in ('v', 'm'))
    select format('%s.%s.%s',
        case n.nspname when ${schema} then '<data>' else n.nspname end, c.relname, o.name)
        as object,
      o.expression
    from objects o
    join pg_class c on c.oid = o.relid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
      and not exists (select from pg_depend d where d.classid = 'pg_class'::regclass
        and d.objid = c.oid and d.deptype = 'e')
      and o.expression is not null`;
  expect(expressions.length).toBeGreaterThan(0);
  const found = expressions.flatMap((row) =>
    pathLookups(row.expression).map((lookup) => `${row.object}: ${lookup}`),
  );
  expect(found.filter((lookup) => !PATH_LOOKUPS_REVIEWED.has(lookup))).toEqual([]);
  expect(found.sort()).toEqual([...PATH_LOOKUPS_REVIEWED].sort());
}, 60_000);

test("the stored-expression rule finds lookups that leave a schema to the path", () => {
  expect(pathLookups("to_regprocedure('f(uuid,text)'::text)")).toEqual([
    "to_regprocedure('f(uuid,text)')",
  ]);
  expect(pathLookups("to_regprocedure('s.f(pg_catalog.uuid,pg_catalog.text)'::text)")).toEqual([]);
  expect(pathLookups("to_regprocedure('s.f(uuid)'::text)")).toEqual([
    "to_regprocedure('s.f(uuid)')",
  ]);
  expect(pathLookups("to_regprocedure('s.f(integer, bigint)'::text)")).toEqual([]);
  expect(
    pathLookups("(to_regclass('workspaces'::text))::oid = ('workspaces'::regclass)::oid"),
  ).toEqual(["to_regclass('workspaces')"]);
  expect(pathLookups("'s.t'::regclass, to_regclass('\"S\".\"t\"'::text)")).toEqual([]);
  expect(pathLookups("nextval('jobs_id_seq'::regclass), nextval('jobs_id_seq'::text)")).toEqual([
    "nextval('jobs_id_seq')",
  ]);
  expect(pathLookups("row_security_active('sessions'::text)")).toEqual([
    "row_security_active('sessions')",
  ]);
  expect(pathLookups("(('jobs'::text))::regclass, ('s.jobs'::text)::pg_catalog.regclass")).toEqual([
    "'jobs'::regclass",
  ]);
});

test("owner routines never resolve a name through the caller's temporary schema", async () => {
  const { schema } = await catalog();
  // Unless search_path is pinned and lists pg_temp last, PostgreSQL searches
  // the session's temporary schema first (or the caller's path) for tables,
  // views and types, so a caller could put its own temp table, view or domain
  // in place of one the routine names and have it run as the owner. Every
  // definer, every PL/pgSQL routine, and every routine the owner owns that
  // pins a path.
  const routines = await shared.admin<
    { signature: string; definer: boolean; searchPath: string | null }[]
  >`
    select format('%s.%s(%s)',
        case n.nspname when ${schema} then '<data>' else n.nspname end, p.proname,
        array_to_string(array(select format_type(t, null) from unnest(p.proargtypes) t), ','))
        as signature,
      p.prosecdef as definer,
      (select substr(setting, 13) from unnest(p.proconfig) setting
        where setting like 'search_path=%') as "searchPath"
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'
      and (p.prosecdef or (
        p.prolang = (select oid from pg_language where lanname = 'plpgsql')
        or (p.proowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass)
          and exists (select from unnest(p.proconfig) setting where setting like 'search_path=%'))))
    order by 1`;
  expect(routines.filter((routine) => !routine.definer).length).toBeGreaterThan(0);
  const unsafe = routines
    .filter((routine) => !listsTempLast(routine.searchPath))
    .map((routine) => routine.signature);
  // A new or rewritten routine: give it SET search_path TO 'pg_catalog', '<schema>', 'pg_temp'.
  expect(unsafe).toEqual([]);
  // A routine that pins no path (SQL policy and constraint helpers, which a
  // SET clause would stop being inlined) resolves names with its caller's
  // path, so its body must name every type and table with its schema
  // (1867_owner_definer_bodies_name_types_by_schema): write pg_catalog.uuid,
  // ::pg_catalog.text, 'schema.table'::regclass.
  const knownNames = await shared.admin<{ name: string }[]>`
    select typname::text as name from pg_type
    where typnamespace in ('pg_catalog'::regnamespace, ${schema}::regnamespace,
      'opengeni_private'::regnamespace)
    union select relname::text from pg_class
    where relkind in ('r', 'p', 'v', 'm', 'f')
      and relnamespace in ('pg_catalog'::regnamespace, ${schema}::regnamespace,
        'opengeni_private'::regnamespace)`;
  const names = new Set(knownNames.map((row) => row.name));
  const bodies = await shared.admin<{ signature: string; source: string }[]>`
    select format('%s.%s(%s)',
        case n.nspname when ${schema} then '<data>' else n.nspname end, p.proname,
        array_to_string(array(select format_type(t, null) from unnest(p.proargtypes) t), ','))
        as signature,
      p.prosrc as source
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'
      and p.prolang in (select oid from pg_language where lanname in ('sql', 'plpgsql'))
      and not exists (select from unnest(p.proconfig) setting where setting like 'search_path=%')
      and not exists (select from pg_depend d where d.classid = 'pg_proc'::regclass
        and d.objid = p.oid and d.deptype = 'e')`;
  expect(bodies.length).toBeGreaterThan(0);
  expect(
    Object.fromEntries(
      bodies
        .map((body) => [body.signature, namesThroughPath(body.source, names)] as const)
        .filter(([, hits]) => hits.length > 0),
    ),
  ).toEqual({});

  // pg_temp last only protects names found earlier on the path. A name that
  // exists only in a schema the path leaves out (a data table in a routine
  // pinned to `pg_catalog, pg_temp`) is still looked up in the caller's
  // temporary schema, so the body must name it with its schema.
  const schemaNames = await shared.admin<{ schema: string; name: string }[]>`
    select n.nspname::text as schema, t.typname::text as name
    from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where n.nspname <> 'information_schema' and n.nspname !~ '^pg_toast'
      and (n.nspname = 'pg_catalog' or n.nspname !~ '^pg_')
    union select n.nspname::text, c.relname::text
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname <> 'information_schema'
      and (n.nspname = 'pg_catalog' or n.nspname !~ '^pg_')`;
  const namesIn = new Map<string, Set<string>>();
  // The orchestrator's job queue (pg-boss, migration 2010) is not data: no
  // data routine names its tables (job, queue, version, ...), and its own
  // routines are held to pg_temp last above. Its names would only match
  // same-named columns here.
  const jobsSchema = orchestratorJobsSchema(schema);
  for (const row of schemaNames) {
    if (row.schema === jobsSchema) continue;
    if (!namesIn.has(row.schema)) namesIn.set(row.schema, new Set());
    namesIn.get(row.schema)!.add(row.name);
  }
  const offPathNames = new Map<string, Set<string>>();
  const namesOffPath = (path: string): Set<string> => {
    const cached = offPathNames.get(path);
    if (cached) return cached;
    const onPath = new Set(["pg_catalog", ...searchPathEntries(path)]);
    const reachable = new Set([...onPath].flatMap((entry) => [...(namesIn.get(entry) ?? [])]));
    const off = new Set(
      [...namesIn.entries()]
        .filter(([entry]) => !onPath.has(entry))
        .flatMap(([, entries]) => [...entries])
        .filter((name) => !reachable.has(name)),
    );
    offPathNames.set(path, off);
    return off;
  };
  const pinnedBodies = await shared.admin<
    { signature: string; source: string; searchPath: string; parameters: string[] }[]
  >`
    select format('%s.%s(%s)',
        case n.nspname when ${schema} then '<data>' else n.nspname end, p.proname,
        array_to_string(array(select format_type(t, null) from unnest(p.proargtypes) t), ','))
        as signature,
      p.prosrc as source,
      (select substr(setting, 13) from unnest(p.proconfig) setting
        where setting like 'search_path=%') as "searchPath",
      coalesce(p.proargnames, '{}')::text[] as parameters
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'
      and p.prolang in (select oid from pg_language where lanname in ('sql', 'plpgsql'))
      and exists (select from unnest(p.proconfig) setting where setting like 'search_path=%')
      and (p.prosecdef
        or p.proowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass))
      and not exists (select from pg_depend d where d.classid = 'pg_proc'::regclass
        and d.objid = p.oid and d.deptype = 'e')`;
  expect(pinnedBodies.length).toBeGreaterThan(1000);
  // Names off the routine's path that its body leaves unqualified, other than
  // its own parameters. Dynamic SQL is not read here; a body that sets its
  // own path is checked against that path below instead.
  const offPathLookups = (body: (typeof pinnedBodies)[number]): string[] => {
    if (pathChangesWithoutTempLast(body.source).length > 0) return ["<sets search_path>"];
    if (/set_config\s*\(\s*'search_path'/i.test(body.source)) return [];
    const off = namesOffPath(body.searchPath);
    const parameters = new Set(body.parameters.map((name) => name.toLowerCase()));
    const lookups = new Set([...off].filter((name) => !parameters.has(name)));
    return namesThroughPath(body.source, lookups).filter((hit) => {
      if (hit === "<dynamic SQL>") return false;
      const name = hit.replace(/^'(.*)'$/, "$1").replace(/%TYPE$/, "");
      return lookups.has(name) || lookups.has(name.toLowerCase());
    });
  };
  // The rule itself: a data table named bare under `pg_catalog, pg_temp` is
  // found, under a path that lists the data schema it is not, and a body that
  // sets a path without pg_temp last is flagged.
  const probe = (source: string, searchPath: string, parameters: string[] = []) =>
    offPathLookups({ signature: "probe()", source, searchPath, parameters });
  expect(probe("BEGIN PERFORM 1 FROM sessions; END", "pg_catalog, pg_temp")).toEqual(["sessions"]);
  expect(probe("SELECT 'sessions'::regclass", "pg_catalog, pg_temp")).toEqual(["'sessions'"]);
  expect(probe("SELECT 'uuid'::regtype, x::uuid", "pg_catalog, pg_temp")).toEqual([]);
  expect(probe("BEGIN PERFORM 1 FROM sessions; END", `pg_catalog, ${schema}, pg_temp`)).toEqual([]);
  expect(probe("BEGIN RETURN sessions IS NULL; END", "pg_catalog, pg_temp", ["sessions"])).toEqual(
    [],
  );
  expect(
    probe(
      `BEGIN PERFORM set_config('search_path', 'pg_catalog, ${schema}', true); END`,
      "pg_catalog, pg_temp",
    ),
  ).toEqual(["<sets search_path>"]);
  expect(
    Object.fromEntries(
      pinnedBodies
        .map((body) => [body.signature, offPathLookups(body)] as const)
        .filter(([, hits]) => hits.length > 0),
    ),
  ).toEqual({});
  // A body that sets search_path itself must keep pg_temp last too.
  expect(
    Object.fromEntries(
      [...bodies, ...pinnedBodies]
        .map((body) => [body.signature, pathChangesWithoutTempLast(body.source)] as const)
        .filter(([, changes]) => changes.length > 0),
    ),
  ).toEqual({});
}, 60_000);

test("the temporary-schema rule parses search paths as PostgreSQL does", () => {
  expect(listsTempLast("pg_catalog, pg_temp")).toBe(true);
  expect(listsTempLast('"$user", public, "pg_temp"')).toBe(true);
  expect(listsTempLast("pg_catalog,pg_temp")).toBe(true);
  expect(listsTempLast("pg_catalog")).toBe(false);
  expect(listsTempLast("pg_temp")).toBe(false);
  expect(listsTempLast("pg_catalog,pg_temp,public")).toBe(false);
  expect(listsTempLast("pg_temp, pg_catalog, pg_temp")).toBe(false);
  expect(listsTempLast("pg_temp_104, pg_catalog, pg_temp")).toBe(false);
  expect(listsTempLast("pg_catalog, pg_temp_104")).toBe(false);
  expect(listsTempLast(null)).toBe(false);
  expect(
    pathChangesWithoutTempLast(
      "PERFORM set_config('search_path', 'pg_catalog,' || quote_ident(TG_TABLE_SCHEMA) || ',pg_temp', true)",
    ),
  ).toEqual([]);
  expect(pathChangesWithoutTempLast("SET LOCAL search_path = pg_catalog, pg_temp;")).toEqual([]);
  expect(
    pathChangesWithoutTempLast("PERFORM set_config('search_path', 'pg_catalog, data', true)"),
  ).toEqual(["pg_catalog, data"]);
  expect(pathChangesWithoutTempLast("SET search_path TO pg_catalog, data;")).toEqual([
    "pg_catalog, data",
  ]);
  expect(pathChangesWithoutTempLast("SET SESSION search_path = pg_catalog, data;")).toEqual([
    "pg_catalog, data",
  ]);
  expect(pathChangesWithoutTempLast("RESET search_path; RESET ALL;")).toEqual([
    "reset search_path",
    "reset all",
  ]);
  expect(
    pathChangesWithoutTempLast(
      "PERFORM set_config('search_path', 'pg_temp, pg_catalog, pg_temp', true)",
    ),
  ).toEqual(["pg_temp, pg_catalog, pg_temp"]);
  expect(
    pathChangesWithoutTempLast(
      "PERFORM set_config('search_path', 'pg_temp_3, pg_catalog, pg_temp', true)",
    ),
  ).toEqual(["pg_temp_3, pg_catalog, pg_temp"]);
  expect(
    pathChangesWithoutTempLast(
      "PERFORM set_config('search_path', 'pg_temp,' || quote_ident(s) || ',pg_temp', true)",
    ),
  ).toHaveLength(1);
  expect(pathChangesWithoutTempLast("EXECUTE 'SET LOCAL search_path = pg_catalog, data';")).toEqual(
    ["pg_catalog, data"],
  );
  expect(pathChangesWithoutTempLast("EXECUTE 'RESET search_path';")).toEqual(["reset search_path"]);
  expect(pathChangesWithoutTempLast("EXECUTE 'SET search_path = pg_catalog, pg_temp';")).toEqual(
    [],
  );
  expect(
    pathChangesWithoutTempLast("PERFORM set_config('search_path', original_path, true)"),
  ).toEqual(["original_path"]);
});

test("the temporary-schema rule finds names a body leaves to the search path", () => {
  const names = new Set(["any", "pg_class", "text", "uuid"]);
  const find = (source: string) => namesThroughPath(source, names);
  expect(find("DECLARE v uuid; BEGIN RETURN x::text; END")).toEqual(["text", "uuid"]);
  expect(find("DECLARE v pg_catalog.uuid; BEGIN RETURN x::pg_catalog.text; END")).toEqual([]);
  expect(find('SELECT "uuid" FROM pg_class')).toEqual(["pg_class", "uuid"]);
  expect(find("SELECT t.uuid, t.text FROM pg_catalog.pg_class t")).toEqual([]);
  expect(find("-- uuid\n/* text */ SELECT 'uuid', $$x$$, 1 = ANY(y), n::integer")).toEqual([]);
  expect(
    find("SELECT 'sessions'::regclass, to_regclass('jobs'), 'pg_class'::pg_catalog.regtype"),
  ).toEqual(["'jobs'", "'pg_class'", "'sessions'"]);
  expect(
    find("SELECT 'public.sessions'::pg_catalog.regclass, pg_catalog.to_regtype('x.y')"),
  ).toEqual([]);
  expect(find("SELECT E'it''s'::text")).toEqual(["text"]);
  expect(find("SELECT E'\\'' || x::text || 'y'")).toEqual(["text"]);
  expect(find("SELECT $m$it's uuid$m$; v := x::text")).toEqual(["text"]);
  expect(find("SELECT $q1$it's uuid$q1$; v := x::text")).toEqual(["text"]);
  expect(find("DECLARE v pg_class.relname%TYPE; w pg_catalog.pg_class.relname%TYPE;")).toEqual([
    "pg_class%TYPE",
  ]);
  expect(find("BEGIN EXECUTE pg_catalog.format('SELECT 1'); END")).toEqual(["<dynamic SQL>"]);
  expect(find("CREATE TRIGGER t AFTER INSERT ON x EXECUTE FUNCTION f()")).toEqual([]);
});
