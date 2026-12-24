import { invalidConnectionSetting } from "../connection-url";
import type { Settings } from "./schema";

type PooledDatabaseSettings = Pick<
  Settings,
  | "databaseUrl"
  | "databaseNotificationUrl"
  | "databasePoolerUrl"
  | "databasePreparedStatements"
  | "dbSchema"
>;

/** How a client connects to the pooler; everything else is the database URL's. */
const CONNECTION_SECURITY_PARAMETERS = [
  "ssl",
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "sslnegotiation",
  "uselibpqcompat",
];

/**
 * Send the application pools through a transaction pooler.
 *
 * Every process keeps its own spare PostgreSQL connections, and each one holds
 * its own copy of every plan it has used (tens to hundreds of megabytes). A
 * transaction pooler shares one set of connections between all processes, so
 * their number follows the transactions running at once.
 *
 * The pools keep the login, password and database of the direct URL and only
 * connect to another host. LISTEN needs a connection of its own, which a
 * transaction pooler cannot give, so it keeps the direct URL. Named prepared
 * statements stay on: the pooler this setting is for carries them
 * (`max_prepared_statements`); an explicit `false` still wins.
 */
export function useDatabasePooler(settings: PooledDatabaseSettings): void {
  if (!settings.databasePoolerUrl) return;
  // The schema is a search_path set when a connection opens, which a shared
  // server connection does not carry over.
  if (settings.dbSchema) {
    throw new Error("OPENGENI_DATABASE_POOLER_URL cannot be combined with a dedicated schema");
  }
  const direct = settings.databaseUrl;
  settings.databaseUrl = databaseUrlThroughPooler(direct, settings.databasePoolerUrl);
  settings.databaseNotificationUrl ??= direct;
  settings.databasePreparedStatements ??= true;
}

export function databaseUrlThroughPooler(databaseUrl: string, poolerUrl: string): string {
  const pooler = parsePostgresUrl(poolerUrl, "OPENGENI_DATABASE_POOLER_URL");
  if (pooler.username || pooler.password || pooler.pathname.length > 1) {
    throw new Error(
      "OPENGENI_DATABASE_POOLER_URL names only the pooler's host, port and sslmode: the login, password and database come from OPENGENI_DATABASE_URL",
    );
  }
  const url = parsePostgresUrl(databaseUrl, "OPENGENI_DATABASE_URL");
  url.hostname = pooler.hostname;
  url.port = pooler.port;
  for (const name of CONNECTION_SECURITY_PARAMETERS) url.searchParams.delete(name);
  for (const [name, value] of pooler.searchParams) url.searchParams.set(name, value);
  return url.toString();
}

/** The errors name the setting, never its value: a database URL holds a password. */
function parsePostgresUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidConnectionSetting(name, "must be a postgres:// URL with a single host");
  }
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || !url.hostname) {
    throw invalidConnectionSetting(name, "must be a postgres:// URL with a single host");
  }
  return url;
}
