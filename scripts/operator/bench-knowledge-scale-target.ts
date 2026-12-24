/**
 * Where the Knowledge scale benchmark and the BEIR eval run: a disposable
 * database from the shared test harness (the default), or a database the
 * operator names, such as staging. Never production.
 */
import { databaseServiceName } from "@opengeni/db";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";

export type BenchTarget = {
  /** Privileged connection: seeds rows and reads sizes. */
  admin: postgres.Sql;
  /** The restricted application role's URL: saves and indexing run as it. */
  appUrl: string;
  /**
   * `appUrl` with the search timeout as each connection's `statement_timeout`
   * (see searchUrl): every search runs as it, so a search running longer is
   * cancelled by PostgreSQL itself with SQLSTATE 57014. `appUrl` when no
   * timeout was asked for.
   */
  searchUrl: string;
  /**
   * The service name this run's application connections use
   * (`createDb(appUrl, { serviceName })`): unique to the run, so its
   * connections are easy to tell apart in `pg_stat_activity`.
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
                              security and the visibility helpers run as in the product. A
                              superuser, BYPASSRLS role or Knowledge table owner is refused
                              before anything is seeded. Connect directly, not through a
                              pooler: the search timeout is each connection's statement_timeout.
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

/** A service name unique to this run; PGAPPNAME would replace it, so it is refused. */
function runServiceName(): string {
  const name = `knowledge-bench-${crypto.randomUUID().slice(0, 8)}`;
  if (databaseServiceName(name) !== name)
    throw new Error(
      "PGAPPNAME is set: it would replace this run's application_name, which tells its connections apart from the product's. Unset it.",
    );
  return name;
}

/**
 * `url` with `statement_timeout` set on every connection it opens: postgres.js
 * sends a URL parameter it does not know as a startup setting. A statement
 * running longer is cancelled by the server with SQLSTATE 57014, which needs
 * no privilege and touches no other connection.
 */
export function searchUrl(url: string, timeoutMs: number): string {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error(
      `the search timeout must be a positive number of milliseconds, not ${timeoutMs}`,
    );
  const parsed = new URL(url);
  parsed.searchParams.set("statement_timeout", String(timeoutMs));
  return parsed.toString();
}

/** What the search connection's role is, as that connection sees itself. */
export type SearchRoleFacts = {
  role: string;
  superuser: boolean;
  bypassRls: boolean;
  /** Knowledge tables this connection cannot find on its search path. */
  missing: string[];
  /** Knowledge tables whose row security does not apply to this role. */
  inactive: string[];
  /** Knowledge tables this role owns, or is a member of the owner of. */
  owned: string[];
  /** `statement_timeout` in milliseconds. */
  statementTimeoutMs: number;
};

/**
 * Why the search connection would not measure what the product runs, or
 * nothing. A superuser, a BYPASSRLS role or a table owner skips (or can turn
 * off) the row-level security every product search pays for, so its timings
 * would look like RLS searches and not be.
 */
export function searchRoleProblems(facts: SearchRoleFacts, timeoutMs: number | null): string[] {
  const problems: string[] = [];
  if (facts.superuser) problems.push(`${facts.role} is a superuser`);
  if (facts.bypassRls) problems.push(`${facts.role} has BYPASSRLS`);
  if (facts.missing.length)
    problems.push(`${facts.role} cannot find ${facts.missing.join(", ")} (check --search-path)`);
  if (facts.inactive.length)
    problems.push(`row security is not active for ${facts.role} on ${facts.inactive.join(", ")}`);
  if (facts.owned.length) problems.push(`${facts.role} owns ${facts.owned.join(", ")}`);
  if (timeoutMs !== null && facts.statementTimeoutMs !== timeoutMs)
    problems.push(
      `the search connections' statement_timeout is ${facts.statementTimeoutMs} ms, not the ${timeoutMs} ms asked for (a connection pooler may drop startup settings: connect to PostgreSQL directly)`,
    );
  return problems;
}

/**
 * Connects as the search role and refuses it when its searches would not run
 * under row-level security as the product's do, or would not stop at the
 * timeout. Runs before anything is seeded.
 */
export async function verifySearchRole(
  url: string,
  timeoutMs: number | null,
  searchPath?: string,
): Promise<SearchRoleFacts> {
  const sql = postgres(url, {
    max: 1,
    onnotice: () => undefined,
    connection: {
      application_name: "knowledge-bench-role-check",
      ...(searchPath ? { search_path: searchPath } : {}),
    },
  });
  try {
    const [facts] = await sql<SearchRoleFacts[]>`
      WITH tables AS (
        SELECT t AS name, to_regclass(t) AS id FROM unnest(${[...KNOWLEDGE_TABLES]}::text[]) t)
      SELECT current_user AS role, r.rolsuper AS superuser, r.rolbypassrls AS "bypassRls",
        coalesce(array_agg(name) FILTER (WHERE id IS NULL), '{}') AS missing,
        coalesce(array_agg(name) FILTER (WHERE id IS NOT NULL AND NOT row_security_active(id)), '{}')
          AS inactive,
        coalesce(array_agg(name) FILTER (WHERE id IS NOT NULL AND pg_has_role(current_user,
          (SELECT relowner FROM pg_class WHERE oid = id), 'MEMBER')), '{}') AS owned,
        (SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout') AS "statementTimeoutMs"
      FROM tables, pg_roles r WHERE r.rolname = current_user
      GROUP BY r.rolsuper, r.rolbypassrls`;
    const problems = searchRoleProblems(facts!, timeoutMs);
    if (problems.length)
      throw new Error(
        `The search role would not measure product searches: ${problems.join("; ")}. Pass the restricted application role (opengeni_app) as --app-database-url.`,
      );
    return facts!;
  } finally {
    await sql.end();
  }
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

/**
 * Opens the target and checks its search role before anything is written.
 * `searchTimeoutMs`: the statement timeout of the search connections (none
 * when the run does not search).
 */
export async function openTarget(
  label: string,
  options: TargetOptions,
  searchTimeoutMs: number | null = null,
): Promise<BenchTarget> {
  const target = await openUncheckedTarget(label, options, searchTimeoutMs);
  try {
    await verifySearchRole(target.searchUrl, searchTimeoutMs, target.searchPath);
  } catch (error) {
    await target.release();
    throw error;
  }
  return target;
}

async function openUncheckedTarget(
  label: string,
  options: TargetOptions,
  searchTimeoutMs: number | null,
): Promise<BenchTarget> {
  const forSearch = (url: string) =>
    searchTimeoutMs === null ? url : searchUrl(url, searchTimeoutMs);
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
      searchUrl: forSearch(options.appDatabaseUrl),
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
    searchUrl: forSearch(shared.appUrl),
    serviceName,
    disposable: true,
    searchPath: undefined,
    release: () => shared.release(),
  };
}

/** A search the server cancelled at its statement timeout (SQLSTATE 57014). */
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
