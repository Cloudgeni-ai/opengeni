import { type SQL, sql } from "drizzle-orm";
import type postgres from "postgres";
import type { Database } from "./database";

/**
 * The startup inspection and role provisioning use PostgreSQL's own functions,
 * operators, types and catalogs by their short names. These helpers look short
 * names up in `pg_catalog` alone, so an answer never depends on the
 * search_path of the connection.
 *
 * `pg_temp` is listed last because PostgreSQL otherwise searches it first. The
 * setting always ends with a transaction: behind a transaction-mode pooler, a
 * session setting would reach other clients.
 */
const BUILTIN_NAMES_ONLY = "pg_catalog, pg_temp";
const CALLER_SEARCH_PATH = "opengeni.caller_search_path";

/** SQL for the caller's own search_path, after {@link usingBuiltinNamesOnly}. */
export const callerSearchPath = `current_setting('${CALLER_SEARCH_PATH}')`;

const restoreCallerSearchPath = sql.raw(
  `select pg_catalog.set_config('search_path',
    pg_catalog.current_setting('${CALLER_SEARCH_PATH}'), true)`,
);

/**
 * `execute` runs its query, and the rest of the transaction, with built-in
 * names only.
 */
export function usingBuiltinNamesOnly(tx: Database): Pick<Database, "execute"> {
  const execute = async (query: SQL): Promise<unknown> => {
    await tx.execute(
      sql.raw(`
      with caller as materialized (
        select pg_catalog.set_config('${CALLER_SEARCH_PATH}',
          pg_catalog.current_setting('search_path'), true) as search_path
      )
      select search_path, pg_catalog.set_config('search_path', '${BUILTIN_NAMES_ONLY}', true)
      from caller`),
    );
    return await tx.execute(query);
  };
  return { execute: execute as Database["execute"] };
}

/**
 * A transaction that gives the caller's search_path back when `run` used
 * {@link usingBuiltinNamesOnly}, for a caller already in a transaction.
 */
export async function transactionKeepingSearchPath<T>(
  db: Database,
  run: (tx: Database) => Promise<T>,
  config: Parameters<Database["transaction"]>[1],
): Promise<T> {
  return await db.transaction(async (tx) => {
    const result = await run(tx as unknown as Database);
    await tx.execute(restoreCallerSearchPath);
    return result;
  }, config);
}

export type RoutineSignature = { schema: string; name: string };
type SignatureRow = RoutineSignature & { oid: number; arguments: string };

/**
 * Signatures as the caller's search_path prints them, which decides whether a
 * type outside `pg_catalog` shows its schema. Runs after
 * {@link usingBuiltinNamesOnly}; this one query is fully qualified, so
 * it needs no search_path itself.
 */
export async function readRoutineSignaturesForCaller(
  tx: Database,
  oids: readonly number[],
): Promise<ReadonlyMap<number, RoutineSignature>> {
  if (oids.length === 0) return new Map();
  await tx.execute(restoreCallerSearchPath);
  const result = (await tx.execute(sql`
    select p.oid,
      n.nspname::pg_catalog.text as schema,
      p.proname::pg_catalog.text as name,
      pg_catalog.oidvectortypes(p.proargtypes) as arguments
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) p.pronamespace
    where p.oid operator(pg_catalog.=)
      any (${`{${oids.join(",")}}`}::pg_catalog.text::pg_catalog.oid[])
  `)) as unknown as SignatureRow[] | { rows: SignatureRow[] };
  await tx.execute(
    sql.raw(`select pg_catalog.set_config('search_path', '${BUILTIN_NAMES_ONLY}', true)`),
  );
  const rows = Array.isArray(result) ? result : result.rows;
  return new Map(
    rows.map((row) => [row.oid, { schema: row.schema, name: `${row.name}(${row.arguments})` }]),
  );
}

/**
 * The same connection, but every statement runs in its own transaction with
 * built-in names only. A statement that PostgreSQL refuses in a transaction
 * needs the original connection.
 */
export function withBuiltinNamesOnly(connection: postgres.Sql): postgres.Sql {
  const begin = (...args: unknown[]): Promise<unknown> => {
    const run = args.pop() as (tx: postgres.TransactionSql) => unknown;
    const inTransaction = async (tx: postgres.TransactionSql): Promise<unknown> => {
      await tx.unsafe(`set local search_path = ${BUILTIN_NAMES_ONLY}`);
      return await run(tx);
    };
    return args.length > 0
      ? connection.begin(args[0] as string, inTransaction)
      : connection.begin(inTransaction);
  };
  return new Proxy(connection, {
    apply(target, thisArg, args: unknown[]) {
      // sql`…` is a statement; sql(name) only quotes a value for one.
      const statement = Array.isArray(args[0]) && "raw" in args[0];
      return statement
        ? begin((tx: postgres.TransactionSql) => Reflect.apply(tx, undefined, args))
        : Reflect.apply(target, thisArg, args);
    },
    get(target, property) {
      if (property === "begin") return begin;
      if (property === "unsafe") {
        return (...args: Parameters<postgres.Sql["unsafe"]>) =>
          begin((tx: postgres.TransactionSql) => tx.unsafe(...args));
      }
      return Reflect.get(target, property);
    },
  });
}
