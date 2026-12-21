/**
 * Where the Knowledge scale benchmark and the BEIR eval run: a disposable
 * database from the shared test harness (the default), or a database the
 * operator names, such as staging. Never production.
 */
import { databaseServiceName, writerApplicationName } from "@opengeni/db";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";

export type BenchTarget = {
  /** Privileged connection: seeds rows and reads sizes. */
  admin: postgres.Sql;
  /** The restricted application role's URL: every search runs as it. */
  appUrl: string;
  /** The application role's name, for the timeout watchdog. */
  appRole: string;
  /**
   * The service name this run's application connections must use
   * (`createDb(appUrl, { serviceName })`): unique to the run, so the timeout
   * watchdog cancels this run's searches and nothing else on a shared database.
   */
  serviceName: string;
  /** A disposable database of its own, dropped by `release`. */
  disposable: boolean;
  /** The `search_path` to give application connections, when one was named. */
  searchPath: string | undefined;
  release(): Promise<void>;
};

export type TargetOptions = {
  databaseUrl?: string | undefined;
  appDatabaseUrl?: string | undefined;
  /** Must repeat the database name of `databaseUrl`. */
  confirmWrite?: string | undefined;
  searchPath?: string | undefined;
};

export const TARGET_USAGE = `Database (default: a new disposable database from the shared test harness):
  --database-url <url>        A privileged connection to an existing migrated database, such as
                              staging: it seeds rows into a new organization. Never production.
  --app-database-url <url>    The same database as the restricted application role. Required
                              with --database-url: searches run as this role, so row-level
                              security and the visibility helpers run as in the product.
  --confirm-write <name>      Required with --database-url: the database name, repeated.
  --search-path <schema>      The schema the tables are in, when it is not the role's default.`;

/** Reads the target flags out of `argv` and returns the rest. */
export function takeTargetFlags(argv: string[]): { target: TargetOptions; rest: string[] } {
  const target: TargetOptions = {};
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    const key = (
      {
        "--database-url": "databaseUrl",
        "--app-database-url": "appDatabaseUrl",
        "--confirm-write": "confirmWrite",
        "--search-path": "searchPath",
      } as const
    )[flag as "--database-url"];
    if (!key) {
      rest.push(flag);
      continue;
    }
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    target[key] = value;
  }
  return { target, rest };
}

function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
}

function userName(url: string): string {
  return decodeURIComponent(new URL(url).username);
}

/** A service name unique to this run; PGAPPNAME would replace it, so it is refused. */
function runServiceName(): string {
  const name = `knowledge-bench-${crypto.randomUUID().slice(0, 8)}`;
  if (databaseServiceName(name) !== name)
    throw new Error(
      "PGAPPNAME is set: it would replace this run's application_name, which the timeout watchdog uses to find only this run's searches. Unset it.",
    );
  return name;
}

/**
 * Proves that the privileged and the application URL reach the same database
 * of the same server: the privileged connection takes an advisory lock on a
 * random key, and the application connection must see exactly that lock, held
 * by that backend, in its own database. Two servers that both have a database
 * of the same name fail this, as do two databases of one server. `pg_locks` is
 * readable by every role, so the check needs no privilege beyond logging in.
 */
export async function verifySameDatabase(
  admin: postgres.Sql,
  appUrl: string,
  searchPath?: string,
): Promise<void> {
  const key = String(BigInt.asUintN(62, crypto.getRandomValues(new BigUint64Array(1))[0]!));
  const holder = await admin.reserve();
  const app = postgres(appUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: {
      application_name: "knowledge-bench-target-check",
      ...(searchPath ? { search_path: searchPath } : {}),
    },
  });
  try {
    const [held] = await holder<{ pid: number }[]>`
      SELECT pg_backend_pid() AS pid FROM (SELECT pg_advisory_lock(${key}::bigint)) locked`;
    const [seen] = await app<{ count: number }[]>`
      SELECT count(*)::int AS count FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND pid = ${held!.pid}
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid::bigint * 4294967296 + objid::bigint = ${key}::bigint`;
    if (seen?.count !== 1)
      throw new Error(
        "--database-url and --app-database-url do not reach the same database: the application connection cannot see a lock the privileged connection holds. Check both URLs point at one server and one database.",
      );
  } finally {
    await holder`SELECT pg_advisory_unlock(${key}::bigint)`.catch(() => undefined);
    holder.release();
    await app.end();
  }
}

export async function openTarget(label: string, options: TargetOptions): Promise<BenchTarget> {
  if (options.databaseUrl) {
    if (!options.appDatabaseUrl)
      throw new Error("--database-url needs --app-database-url, the application role's URL");
    const name = databaseName(options.databaseUrl);
    if (options.confirmWrite !== name)
      throw new Error(
        `--database-url writes a new organization into database "${name}". Repeat its name with --confirm-write to go on.`,
      );
    if (databaseName(options.appDatabaseUrl) !== name)
      throw new Error("--database-url and --app-database-url name different databases");
    const serviceName = runServiceName();
    const admin = postgres(options.databaseUrl, {
      max: 4,
      onnotice: () => undefined,
      ...(options.searchPath ? { connection: { search_path: options.searchPath } } : {}),
    });
    try {
      await verifySameDatabase(admin, options.appDatabaseUrl, options.searchPath);
    } catch (error) {
      await admin.end();
      throw error;
    }
    return {
      admin,
      appUrl: options.appDatabaseUrl,
      appRole: userName(options.appDatabaseUrl),
      serviceName,
      disposable: false,
      searchPath: options.searchPath,
      release: async () => {
        await admin.end();
      },
    };
  }
  if (options.appDatabaseUrl || options.confirmWrite)
    throw new Error("--app-database-url and --confirm-write go with --database-url");
  const serviceName = runServiceName();
  const shared = await acquireSharedTestDatabase(label);
  if (!shared)
    throw new Error(
      "This needs a disposable PostgreSQL with pgvector: start Docker, or set OPENGENI_TEST_PG_URL or OPENGENI_TEST_PG_NATIVE=1, or name a database with --database-url.",
    );
  return {
    admin: shared.admin,
    appUrl: shared.appUrl,
    appRole: userName(shared.appUrl),
    serviceName,
    disposable: true,
    searchPath: undefined,
    release: () => shared.release(),
  };
}

/**
 * Cancels a search of this run that has run longer than `timeoutMs`, so one
 * slow search cannot hold a benchmark for an hour. The driver then rejects
 * that search with SQLSTATE 57014, which `isCancelledSearch` recognizes. Only
 * this run's connections are candidates: they carry its `application_name`
 * (from `target.serviceName`), so product searches on a shared database are
 * never cancelled. Cancelling needs the privileged connection to be a
 * superuser, a member of the application role or of `pg_signal_backend`;
 * without that a timeout is only noticed when the search returns.
 */
export function startSearchWatchdog(
  target: Pick<BenchTarget, "admin" | "appRole" | "serviceName">,
  timeoutMs: number,
): () => Promise<void> {
  const applicationName = writerApplicationName(target.serviceName);
  const state = { running: true };
  const loop = (async () => {
    while (state.running) {
      await Bun.sleep(500);
      if (!state.running) break;
      try {
        await target.admin`SELECT pg_cancel_backend(pid) FROM pg_stat_activity
          WHERE datname=current_database() AND usename=${target.appRole} AND state='active'
            AND application_name=${applicationName}
            AND query_start < clock_timestamp() - make_interval(secs => ${timeoutMs / 1_000})
            AND query ILIKE '%knowledge_entry_read%'`;
      } catch {
        // A watchdog that cannot cancel leaves searches to finish on their own.
      }
    }
  })();
  return async () => {
    state.running = false;
    await loop;
  };
}

export function isCancelledSearch(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    if ((current as { code?: unknown }).code === "57014") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Sizes of the Knowledge tables, as the privileged connection sees them. */
export const KNOWLEDGE_TABLES = [
  "knowledge_entries",
  "knowledge_entry_revisions",
  "knowledge_entry_decisions",
  "knowledge_entry_search",
  "knowledge_entry_vectors",
  "knowledge_index_jobs",
] as const;

export type TableSize = {
  table: string;
  tableBytes: number;
  indexBytes: number;
  totalBytes: number;
};

export async function knowledgeTableSizes(admin: postgres.Sql): Promise<TableSize[]> {
  const rows = await admin<
    { table: string; tableBytes: string; indexBytes: string; totalBytes: string }[]
  >`SELECT t AS table, pg_table_size(to_regclass(t))::text AS "tableBytes",
      pg_indexes_size(to_regclass(t))::text AS "indexBytes",
      pg_total_relation_size(to_regclass(t))::text AS "totalBytes"
    FROM unnest(${[...KNOWLEDGE_TABLES]}::text[]) t`;
  return rows.map((row) => ({
    table: row.table,
    tableBytes: Number(row.tableBytes),
    indexBytes: Number(row.indexBytes),
    totalBytes: Number(row.totalBytes),
  }));
}

/** Sizes after minus sizes before, per table. */
export function sizeDelta(before: TableSize[], after: TableSize[]): TableSize[] {
  return after.map((row) => {
    const earlier = before.find((candidate) => candidate.table === row.table);
    return {
      table: row.table,
      tableBytes: row.tableBytes - (earlier?.tableBytes ?? 0),
      indexBytes: row.indexBytes - (earlier?.indexBytes ?? 0),
      totalBytes: row.totalBytes - (earlier?.totalBytes ?? 0),
    };
  });
}
