import type postgres from "postgres";

type Tx = postgres.TransactionSql;

export type Rights = {
  /** Row-level security never applies to this role. */
  bypassesRls: boolean;
  dataSchema: string;
};

export type Relation = {
  schema: string;
  name: string;
  /** Quoted `schema.table`. */
  sql: string;
  forcedRls: boolean;
  owned: boolean;
};

/** Another session held the lock for longer than a batch may wait. */
const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK = "40P01";
const LOCK_ATTEMPTS = 40;

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export async function readRights(sql: postgres.Sql, dataSchema: string): Promise<Rights> {
  const [role] = await sql<{ bypasses: boolean }[]>`
    select rolsuper or rolbypassrls as bypasses from pg_roles where rolname = current_user`;
  return { bypassesRls: role?.bypasses === true, dataSchema };
}

/** Ordinary tables (and partitions) of the data schema and `opengeni_private`. */
export async function readRelations(sql: postgres.Sql, dataSchema: string): Promise<Relation[]> {
  const rows = await sql<
    { schema: string; name: string; forced: boolean; owned: boolean }[]
  >`
    select n.nspname as schema, c.relname as name,
      c.relforcerowsecurity as forced,
      pg_has_role(session_user, c.relowner, 'MEMBER')
        and pg_has_role(current_user, c.relowner, 'USAGE') as owned
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in (${dataSchema}, 'opengeni_private') and c.relkind in ('r', 'm')
    order by n.nspname, c.relname`;
  return rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    sql: `${quoted(row.schema)}.${quoted(row.name)}`,
    forcedRls: row.forced,
    owned: row.owned,
  }));
}

/**
 * One batch in its own short transaction, retried when a lock is busy, so the
 * application never waits long behind it.
 *
 * FORCE row-level security hides rows from the table's owner too. A role
 * without BYPASSRLS therefore lifts it for the length of the batch, under a
 * lock that keeps everyone else out until FORCE is back: nobody else ever
 * reads the table without it (docs/force-rls-migration-backfills.md).
 */
export async function inTableBatch<T>(
  sql: postgres.Sql,
  rights: Rights,
  relations: readonly Relation[],
  run: (tx: Tx) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await sql.begin(async (tx) => {
        await tx`select set_config('lock_timeout', '300ms', true),
          set_config('statement_timeout', '60s', true)`;
        const lifted = rights.bypassesRls ? [] : relations.filter((table) => table.forcedRls);
        for (const table of lifted)
          await tx.unsafe(`alter table ${table.sql} no force row level security`);
        const result = await run(tx);
        for (const table of lifted)
          await tx.unsafe(`alter table ${table.sql} force row level security`);
        return result;
      })) as T;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if ((code !== LOCK_NOT_AVAILABLE && code !== DEADLOCK) || attempt >= LOCK_ATTEMPTS)
        throw error;
      await pause(Math.min(5_000, 100 * attempt) + Math.random() * 100);
    }
  }
}
