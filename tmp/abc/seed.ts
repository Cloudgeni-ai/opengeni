// bun seed.ts <app url> <schema> <migration file>: rewrites both generated lists in the migration.
import { createDb } from "/work/oq/rc/packages/db/src/database";
import { inspectRuntimeDatabasePosture } from "/work/oq/rc/packages/db/src/runtime-posture/inspection";
import { heldTableRights } from "/work/oq/rc/packages/db/src/runtime-posture/access-contract";
const [url, schema, file] = process.argv.slice(2);
const c = createDb(url!, { max: 1, ...(schema === "public" ? {} : { searchPath: schema }) } as never);
const p = await inspectRuntimeDatabasePosture(c.db, { rlsStrategy: "force", targetSchema: schema! });
const groups = new Map<string, string[]>();
const closed: string[] = [];
const add = (k: string, n: string) => groups.set(k, [...(groups.get(k) ?? []), n]);
const order = ["SELECT", "INSERT", "UPDATE", "DELETE"];
for (const [s, ts] of [["target", p.tables], ["opengeni_private", p.privateTables]] as const)
  for (const t of ts) {
    if (t.name === "runtime_access_contract") continue;
    const held = heldTableRights(t);
    if (!held.length) { closed.push(`${s}.${t.name}`); continue; }
    const limited = Object.fromEntries(held.filter((h) => h.includes(" (")).map((h) => {
      const [, right, columns] = /^(\w+) \((.*)\)$/.exec(h)!;
      return [right!, columns!.split(", ")];
    }));
    const rights = held.filter((h) => !h.includes(" (")).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    if (rights.some((r) => !order.includes(r))) throw new Error(t.name + held);
    add(`table|${s}|{${rights.join(",")}}|${Object.keys(limited).length ? JSON.stringify(limited).replaceAll('":', '": ').replaceAll('","', '", "') : "{}"}`, t.name);
  }
add("table|opengeni_private|{SELECT}|{}", "runtime_access_contract");
for (const [s, rs] of [["target", p.targetRoutines], ["opengeni_private", p.privateRoutines]] as const)
  for (const r of rs) if (r.execute && !r.extensionMember && !/^(declare|missing)_runtime_access\(/.test(r.name)) add(`routine|${s}|{EXECUTE}|{}`, r.name);
add("routine|opengeni_private|{EXECUTE}|{}", "missing_runtime_access(name)");
let n = 0;
const keys = [...groups.keys()].sort((a, b) => (a < b ? -1 : 1));
const seed = `-- What the runtime holds today: the rights the release before this migration checks
-- by name, table by table and routine by routine.
INSERT INTO opengeni_private.runtime_access_contract
  (object_kind, object_schema, object_name, rights, column_rights)
SELECT object_kind, object_schema, object_name, rights::text[], column_rights::jsonb
FROM (VALUES
${keys.map((k) => {
  const [kind, s, rights, cols] = k.split("|");
  const names = [...new Set(groups.get(k)!)].sort((a, b) => (a < b ? -1 : 1));
  n += names.length;
  return `  ('${kind}', '${s}', '${rights}', '${cols}', ARRAY[\n${names.map((x) => `    '${x}'`).join(",\n")}\n  ])`;
}).join(",\n")}
) AS declared(object_kind, object_schema, rights, column_rights, names)
CROSS JOIN LATERAL unnest(names) AS object_name;`;
let t = await Bun.file(file!).text();
const a = t.indexOf("-- What the runtime holds today"), endText = "CROSS JOIN LATERAL unnest(names) AS object_name;", b = t.indexOf(endText) + endText.length;
if (a < 0 || b < a) throw new Error("no seed");
t = t.slice(0, a) + seed + t.slice(b);
const o = t.indexOf("closed_tables CONSTANT text[] := ARRAY[") + "closed_tables CONSTANT text[] := ARRAY[".length, e = t.indexOf("\n  ];", o);
t = t.slice(0, o) + "\n" + closed.sort((x, y) => (x < y ? -1 : 1)).map((x) => `    '${x}'`).join(",\n") + t.slice(e);
await Bun.write(file!, t);
console.error(n, "rows", closed.length, "closed", keys.map((k) => k.slice(0, 60) + " " + groups.get(k)!.length));
await c.close();
process.exit(0);
