// Opengeni runs its SECURITY DEFINER routines as the database owner. The
// documented owner has no BYPASSRLS, so FORCE ROW LEVEL SECURITY binds it like
// everybody else, and a routine that reads a row its policies hide does not
// fail: it does less (docs/force-rls-migration-backfills.md). This fixture runs
// the same command under both kinds of owner on two organizations that are
// alike, and compares every row either organization is left with.
import { acquireRestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import type postgres from "postgres";
import { createDb, type DbClient } from "../../src";

export const ownerPostures = ["bypassrls", "nobypassrls"] as const;
export type OwnerPosture = (typeof ownerPostures)[number];
export type OwnerPostureDatabase = NonNullable<
  Awaited<ReturnType<typeof acquireRestrictedRuntimeTestDatabase>>
>;

export async function acquireOwnerPostureDatabase(label: string): Promise<OwnerPostureDatabase> {
  const acquired = await acquireRestrictedRuntimeTestDatabase(label, "public");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  return acquired;
}

/**
 * Run `body` with the runtime role's client while the owner has `posture`. The
 * client is new each time: a cached plan keeps the posture it was made under.
 */
export async function underOwnerPosture<T>(
  database: OwnerPostureDatabase,
  posture: OwnerPosture,
  body: (client: DbClient) => Promise<T>,
): Promise<T> {
  await database.admin.unsafe(`alter role "${database.ownerRole}" ${posture}`);
  const client = createDb(database.appUrl, { max: 3, searchPath: database.schema });
  try {
    return await body(client);
  } finally {
    await client.close();
    await database.admin.unsafe(`alter role "${database.ownerRole}" nobypassrls`);
  }
}

/**
 * The accesses a routine left open. Each access is a row of its backend and
 * transaction, so one that was not closed is still there after the commit.
 */
export async function accessesLeftOpen(admin: postgres.Sql): Promise<string[]> {
  const rows = await admin<{ name: string }[]>`
    select relname::text as name from pg_class
    where relnamespace = 'opengeni_private'::regnamespace and relkind = 'r'
      and relname ~ '_capabilities$'
      and (xpath('/row/n/text()', query_to_xml(
        format('select count(*) as n from opengeni_private.%I', relname),
        false, true, '')))[1]::text::int > 0
    order by 1`;
  return rows.map(({ name }) => name);
}

/** Every row of the account, by table, with this run's own values replaced. */
export type AccountState = Record<string, string[]>;

/**
 * Read as the superuser, so nothing is hidden. `names` maps the fixture's ids
 * and subjects to names; other generated ids and times become placeholders, so
 * two organizations that went through the same command read the same.
 */
export async function readAccountState(
  admin: postgres.Sql,
  accountId: string,
  names: Record<string, string>,
): Promise<AccountState> {
  const tables = await admin<{ name: string }[]>`
    select relation.oid::regclass::text as name from pg_class relation
    join pg_attribute column_row on column_row.attrelid = relation.oid
      and column_row.attname = 'account_id' and not column_row.attisdropped
    where relation.relkind in ('r', 'p') and not relation.relispartition
      and relation.relnamespace in ('public'::regnamespace, 'opengeni_private'::regnamespace)
    order by 1`;
  // Longest first: a subject contains an id of its own.
  const known = Object.entries(names).sort(([left], [right]) => right.length - left.length);
  const state: AccountState = {};
  for (const { name } of tables) {
    const rows = await admin.unsafe<{ row: string }[]>(
      `select (to_jsonb(entry) - 'activity_xid' - 'activity_revision_pending_xid')::text as row
       from ${name} entry where account_id::text = $1`,
      [accountId],
    );
    if (rows.length === 0) continue;
    state[name] = rows
      .map(({ row }) => {
        let text = row;
        for (const [value, label] of known) text = text.replaceAll(value, label);
        text = text
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
          .replace(
            /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?/g,
            "<time>",
          )
          .replace(/\b([0-9a-f]{64}|[0-9a-f]{32})\b/g, "<digest>")
          .replace(/^\{"id": \d+/, '{"id": "<serial>"');
        return JSON.stringify(JSON.parse(text, inAnyOrder));
      })
      .sort();
  }
  return state;
}

/** A list of ids follows the order of the ids, which this run made up. */
function inAnyOrder(_key: string, value: unknown) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? [...value].sort()
    : value;
}

/** The rows only one of the two has, by table: what one owner did and the other did not. */
export function stateDifference(
  left: AccountState,
  right: AccountState,
): Record<string, { left: string[]; right: string[] }> {
  const difference: Record<string, { left: string[]; right: string[] }> = {};
  for (const table of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const only = (from: string[], other: string[]) => {
      const rest = [...other];
      return from.filter((row) => {
        const at = rest.indexOf(row);
        if (at < 0) return true;
        rest.splice(at, 1);
        return false;
      });
    };
    const entry = {
      left: only(left[table] ?? [], right[table] ?? []),
      right: only(right[table] ?? [], left[table] ?? []),
    };
    if (entry.left.length > 0 || entry.right.length > 0) difference[table] = entry;
  }
  return difference;
}

/** Runs the read-only check in a section of docs/deployment.md, as an operator would. */
export async function documentedCheck(
  admin: postgres.Sql,
  heading: string,
): Promise<Record<string, unknown>[]> {
  const docs = await Bun.file(new URL("../../../../docs/deployment.md", import.meta.url)).text();
  const query = docs
    .split(`\n## ${heading}`)[1]!
    .split("```sql\nbegin transaction read only;\nset local row_security = off;\n")[1]!
    .split("\nrollback;\n```")[0]!;
  return await admin.begin("read only", async (tx) => {
    await tx`set local row_security = off`;
    return [...(await tx.unsafe(query))];
  });
}
