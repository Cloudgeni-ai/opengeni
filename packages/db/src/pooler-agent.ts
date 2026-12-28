import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { assertDatabaseUrl } from "@opengeni/config";
import {
  databasePasswordFileOptionsFromEnvironment,
  databaseUrlPassword,
  logDatabaseCredentialEvent,
  RotatingDatabasePassword,
  withDatabaseAuthenticationRetry,
} from "./database-credentials";

/**
 * Runs beside PgBouncer (deploy/helm/opengeni/templates/pgbouncer.yaml) and
 * does what the pooler cannot do itself:
 *
 * - writes its configuration from `OPENGENI_DATABASE_URL`, so no second copy
 *   of the login exists anywhere;
 * - follows a rotation of the login's password. PostgreSQL and the pooler each
 *   accept one password per login, so during a rotation this tries the
 *   candidates and hands the pooler the one PostgreSQL accepts;
 * - drains the pooler before its pod stops: once another pod answers, clients
 *   move there between their transactions instead of losing one;
 * - serves the pooler's own numbers as Prometheus metrics.
 *
 * It talks to the pooler's admin console over a Unix socket, which the pooler
 * opens only to its own user id. Client traffic never passes through it.
 */
export type PoolerSettings = {
  databaseUrl: string;
  directory: string;
  listenPort: number;
  poolSize: number;
  maxClientConnections: number;
  maxPreparedStatements: number;
  serverLifetimeSeconds: number;
  serverIdleTimeoutSeconds: number;
  /** CA file for a database URL with `sslmode=verify-ca` or `verify-full`. */
  serverCaFile?: string | undefined;
  /** Certificate and key; set together, clients must use TLS. */
  clientCertificateFile?: string | undefined;
  clientKeyFile?: string | undefined;
  /** The Service every client connects to, as `host:port`. */
  serviceAddress?: string | undefined;
};

export const POOLER_CONFIG_FILE = "pgbouncer.ini";
export const POOLER_USER_FILE = "userlist.txt";

const SERVER_TLS_MODES = new Set([
  "disable",
  "allow",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
]);

export function poolerSettingsFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): PoolerSettings {
  const text = (name: string) => environment[name]?.trim() || undefined;
  const integer = (name: string, fallback: number) => {
    const value = text(name);
    if (value === undefined) return fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error(`${name} must be a whole number`);
    }
    return Number(value);
  };
  const databaseUrl = text("OPENGENI_DATABASE_URL");
  if (!databaseUrl) throw new Error("OPENGENI_DATABASE_URL is required");
  const clientCertificateFile = text("OPENGENI_POOLER_CLIENT_CERTIFICATE_FILE");
  const clientKeyFile = text("OPENGENI_POOLER_CLIENT_KEY_FILE");
  if (!clientCertificateFile !== !clientKeyFile) {
    throw new Error("the pooler's client certificate and key are set together");
  }
  return {
    databaseUrl,
    directory: text("OPENGENI_POOLER_DIRECTORY") ?? "/run/pgbouncer",
    listenPort: integer("OPENGENI_POOLER_PORT", 6432),
    poolSize: integer("OPENGENI_POOLER_POOL_SIZE", 96),
    maxClientConnections: integer("OPENGENI_POOLER_MAX_CLIENT_CONNECTIONS", 4_000),
    maxPreparedStatements: integer("OPENGENI_POOLER_MAX_PREPARED_STATEMENTS", 2_000),
    serverLifetimeSeconds: integer("OPENGENI_POOLER_SERVER_LIFETIME_SECONDS", 3_600),
    serverIdleTimeoutSeconds: integer("OPENGENI_POOLER_SERVER_IDLE_TIMEOUT_SECONDS", 60),
    serverCaFile: text("OPENGENI_POOLER_SERVER_CA_FILE"),
    clientCertificateFile,
    clientKeyFile,
    serviceAddress: text("OPENGENI_POOLER_SERVICE_ADDRESS"),
  };
}

type PoolerServer = {
  host: string;
  port: string;
  database: string;
  user: string;
  tlsMode: string;
};

export function poolerServer(databaseUrl: string): PoolerServer {
  // The value holds a password, so no error may repeat it.
  assertDatabaseUrl(databaseUrl, "OPENGENI_DATABASE_URL");
  let url: URL;
  try {
    url = new URL(databaseUrl);
    decodeURIComponent(url.pathname);
  } catch {
    throw new Error("OPENGENI_DATABASE_URL must be a postgres:// URL with a single host");
  }
  const user = decodeURIComponent(url.username);
  const database = decodeURIComponent(url.pathname.slice(1)) || user;
  const host = decodeURIComponent(url.hostname).replace(/^\[(.*)\]$/, "$1");
  if (!user || !host) throw new Error("OPENGENI_DATABASE_URL must name a host and a login");
  // postgres.js also reads `ssl`, so a URL that asks for TLS that way gets it here.
  const ssl = url.searchParams.get("ssl");
  const tlsMode =
    url.searchParams.get("sslmode") ?? (ssl === "true" ? "require" : (ssl ?? "disable"));
  if (!SERVER_TLS_MODES.has(tlsMode)) {
    throw new Error("OPENGENI_DATABASE_URL has an sslmode the pooler does not know");
  }
  return { host, port: url.port || "5432", database, user, tlsMode };
}

/** Connections beyond the pool size, for a client that waits too long. */
export const poolerReserve = (poolSize: number) => Math.max(2, Math.ceil(poolSize / 8));

export function renderPoolerConfig(settings: PoolerSettings): string {
  const server = poolerServer(settings.databaseUrl);
  const verifies = server.tlsMode.startsWith("verify-");
  if (verifies && !settings.serverCaFile) {
    throw new Error(`sslmode=${server.tlsMode} needs the pooler's server CA file`);
  }
  const lines = [
    "[databases]",
    // A name with unusual characters cannot be a key here. Every client asks for
    // the one database, and this sends it there.
    `* = host=${iniValue(server.host)} port=${server.port} dbname=${iniValue(server.database)}`,
    "[pgbouncer]",
    "listen_addr = *",
    `listen_port = ${settings.listenPort}`,
    `unix_socket_dir = ${settings.directory}`,
    "auth_type = scram-sha-256",
    `auth_file = ${join(settings.directory, POOLER_USER_FILE)}`,
    "pool_mode = transaction",
    `default_pool_size = ${settings.poolSize}`,
    // A few transactions run a statement on a second connection before they end.
    // When such transactions hold the whole pool they wait for each other. The
    // reserve, which opens for a client that has waited this long, lets them
    // finish unless they hold it too: pool and reserve together are the limit.
    `reserve_pool_size = ${poolerReserve(settings.poolSize)}`,
    "reserve_pool_timeout = 3",
    // With none open, the pooler answers a refused login by failing its
    // clients. With a few always open they wait, for example for the moment
    // between a password change and this agent following it.
    `min_pool_size = ${Math.min(4, settings.poolSize)}`,
    `max_client_conn = ${settings.maxClientConnections}`,
    // Opengeni prepares its statements by name. The pooler re-prepares each on
    // the server connection a transaction gets, once per connection.
    `max_prepared_statements = ${settings.maxPreparedStatements}`,
    `server_lifetime = ${settings.serverLifetimeSeconds}`,
    `server_idle_timeout = ${settings.serverIdleTimeoutSeconds}`,
    // After a database restart, try again at once rather than after 15 s.
    "server_login_retry = 1",
    `server_tls_sslmode = ${server.tlsMode}`,
    ...(verifies ? [`server_tls_ca_file = ${settings.serverCaFile}`] : []),
    ...(settings.clientCertificateFile
      ? [
          "client_tls_sslmode = require",
          `client_tls_cert_file = ${settings.clientCertificateFile}`,
          `client_tls_key_file = ${settings.clientKeyFile}`,
        ]
      : []),
    // One line per client would be one per pool connection every few minutes.
    "log_connections = 0",
    "log_disconnections = 0",
  ];
  return `${lines.join("\n")}\n`;
}

export function renderPoolerUsers(user: string, password: string): string {
  return `${userFileValue(user)} ${userFileValue(password)}\n`;
}

function singleLine(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("a database name, login or password cannot contain a line break");
  }
  return value;
}
const iniValue = (value: string) => `'${singleLine(value).replaceAll("'", "''")}'`;
const userFileValue = (value: string) => `"${singleLine(value).replaceAll('"', '""')}"`;

/** The password PostgreSQL accepts now, moving on from one it refuses. */
export function acceptedPassword(
  databaseUrl: string,
  source: RotatingDatabasePassword,
): Promise<string> {
  return withDatabaseAuthenticationRetry(source, async () => {
    const password = await source.password();
    const sql = postgres(databaseUrl, {
      max: 1,
      password,
      fetch_types: false,
      prepare: false,
      connect_timeout: 5,
      connection: { application_name: "database-pooler:password-check" },
      onnotice() {},
    });
    try {
      await sql`select 1`;
      return password;
    } finally {
      await sql.end({ timeout: 1 }).catch(() => undefined);
    }
  });
}

type Row = Record<string, string | null>;
export type PoolerConsole = { run(command: string): Promise<Row[]>; close(): Promise<void> };

export function poolerConsole(settings: PoolerSettings): PoolerConsole {
  const sql = postgres({
    host: join(settings.directory, `.s.PGSQL.${settings.listenPort}`),
    path: join(settings.directory, `.s.PGSQL.${settings.listenPort}`),
    // The pooler admits this name over its own socket only for a process with
    // its own user id, without a password.
    user: "pgbouncer",
    database: "pgbouncer",
    max: 1,
    prepare: false,
    fetch_types: false,
    connect_timeout: 5,
    max_lifetime: null,
    onnotice() {},
  });
  return {
    run: async (command) => [...(await sql.unsafe<Row[]>(command).simple())],
    close: () => sql.end({ timeout: 1 }),
  };
}

const METRICS: ReadonlyArray<{
  name: string;
  type: "gauge" | "counter";
  help: string;
  from: "pools" | "stats";
  column: string;
  scale?: number;
}> = [
  [
    "clients_active",
    "gauge",
    "Client connections in a transaction or idle and linked.",
    "pools",
    "cl_active",
  ],
  ["clients_waiting", "gauge", "Clients waiting for a server connection.", "pools", "cl_waiting"],
  ["servers_active", "gauge", "Server connections in use by a transaction.", "pools", "sv_active"],
  ["servers_idle", "gauge", "Server connections open and unused.", "pools", "sv_idle"],
  [
    "servers_used",
    "gauge",
    "Unused server connections that are checked before reuse.",
    "pools",
    "sv_used",
  ],
  ["servers_login", "gauge", "Server connections being opened.", "pools", "sv_login"],
  [
    "client_wait_seconds",
    "gauge",
    "How long the longest waiting client has waited.",
    "pools",
    "maxwait",
  ],
  ["transactions_total", "counter", "Transactions pooled.", "stats", "total_xact_count"],
  ["queries_total", "counter", "Statements pooled.", "stats", "total_query_count"],
  [
    "prepares_total",
    "counter",
    "Statements prepared on a server connection.",
    "stats",
    "total_server_parse_count",
  ],
  [
    "wait_seconds_total",
    "counter",
    "Time clients waited for a server connection.",
    "stats",
    "total_wait_time",
    1e-6,
  ],
].map(([name, type, help, from, column, scale]) => ({
  name: `opengeni_database_pooler_${name}`,
  type: type as "gauge" | "counter",
  help: help as string,
  from: from as "pools" | "stats",
  column: column as string,
  ...(scale === undefined ? {} : { scale: scale as number }),
}));

export function renderPoolerMetrics(database: string, pools: Row[], stats: Row[]): string {
  const rows = { pools, stats };
  const lines: string[] = [];
  for (const metric of METRICS) {
    let value = 0;
    for (const row of rows[metric.from]) {
      if (row.database !== database) continue;
      const read = Number(row[metric.column] ?? 0);
      value = metric.column === "maxwait" ? Math.max(value, read) : value + read;
    }
    lines.push(`# HELP ${metric.name} ${metric.help}`, `# TYPE ${metric.name} ${metric.type}`);
    lines.push(`${metric.name} ${value * (metric.scale ?? 1)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Names the logins of `anotherPoolerServes`, which are no application's. */
const LOOK_NAME = "database-pooler:";

/**
 * Whether a new connection to the Service reaches another pooler. A login alone
 * doesn't show that: Kubernetes keeps sending connections to a stopping pod
 * while no other is ready. So this pooler looks for the login among its own.
 * No answer within `withinMs`, from either side, is a no.
 */
export async function anotherPoolerServes(
  settings: PoolerSettings,
  password: string,
  admin: PoolerConsole,
  withinMs: number,
): Promise<boolean> {
  if (!settings.serviceAddress) return true;
  const { user, database } = poolerServer(settings.databaseUrl);
  const name = `${LOOK_NAME}${crypto.randomUUID()}`;
  const sql = postgres({
    host: settings.serviceAddress,
    user,
    database,
    password,
    ssl: settings.clientCertificateFile ? "require" : false,
    max: 1,
    prepare: false,
    fetch_types: false,
    connect_timeout: 3,
    connection: { application_name: name },
    onnotice() {},
  });
  const look = async () => {
    // The next pooler counts once it reaches PostgreSQL as well.
    await sql`select 1`;
    return !(await admin.run("SHOW CLIENTS")).some((client) => client.application_name === name);
  };
  try {
    return await Promise.race([look(), Bun.sleep(withinMs).then(() => false)]);
  } finally {
    await sql.end({ timeout: 0 }).catch(() => undefined);
  }
}

/**
 * While the Service still lists this pod beside another, one look reaches the
 * other by chance. Asking for this many in a row, 1.5 s at the usual pause, makes
 * leaving too early less likely; it doesn't rule it out.
 */
const LOOKS_IN_A_ROW = 4;

/**
 * Keeps this pooler serving until new connections reach another one or
 * `giveUpAt` has passed. It doesn't matter whether clients are connected: until
 * then the next one to connect may find only this pooler. A look that fails
 * counts as not yet, and none runs past `giveUpAt`.
 */
export async function waitForAnotherPooler(options: {
  giveUpAt: number;
  serves: (withinMs: number) => Promise<boolean>;
  pauseMs?: number;
}): Promise<boolean> {
  let inARow = 0;
  for (;;) {
    const left = options.giveUpAt - Date.now();
    if (left <= 0) return false;
    const served = await options.serves(Math.min(5_000, left)).catch(() => false);
    inARow = served ? inARow + 1 : 0;
    if (inARow === LOOKS_IN_A_ROW) return true;
    await Bun.sleep(options.pauseMs ?? 500);
  }
}

/**
 * Moves the clients to another pooler and stops this one, without breaking a
 * transaction. New connections already go elsewhere (`anotherPoolerServes`).
 *
 * First, connections close while they are idle: an application pool opens the
 * next where it needs it. The first round takes everyone idle for a second. A
 * busy pool's connection is never idle that long, so the wait halves every
 * round. What is left then uses its connection all the time or is inside a
 * long transaction. The pooler's own shutdown starts no further transaction
 * and lets the open ones finish; a client whose BEGIN it no longer takes opens
 * the transaction elsewhere (`reopeningLostTransaction`).
 */
export async function drainPooler(
  admin: PoolerConsole,
  options: { database: string; roundMs?: number },
): Promise<{ remaining: number }> {
  const roundMs = options.roundMs ?? 2_000;
  let remaining = Number.POSITIVE_INFINITY;
  for (let idleSeconds = 1; remaining > 0 && idleSeconds > 0.05; idleSeconds /= 2) {
    await admin.run(`SET client_idle_timeout = '${idleSeconds}'`);
    const roundEnds = Date.now() + roundMs;
    do {
      await Bun.sleep(Math.min(200, roundMs));
      const clients = await admin.run("SHOW CLIENTS");
      // PgBouncer keeps a look that PostgreSQL never answered, long after it was given up.
      remaining = clients.filter(
        (client) =>
          client.database === options.database && !client.application_name?.startsWith(LOOK_NAME),
      ).length;
    } while (remaining > 0 && Date.now() < roundEnds);
  }
  await admin.run("SET client_idle_timeout = 0");
  await admin.run("SET query_wait_timeout = 1");
  await admin.run("SHUTDOWN WAIT_FOR_SERVERS");
  return { remaining };
}

async function replaceFile(path: string, content: string): Promise<void> {
  // The pooler must never read half a file.
  await writeFile(`${path}.next`, content, { mode: 0o600 });
  await rename(`${path}.next`, path);
}

export async function runPoolerAgent(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const settings = poolerSettingsFromEnvironment(environment);
  const server = poolerServer(settings.databaseUrl);
  const { passwordFiles } = databasePasswordFileOptionsFromEnvironment(environment);
  const checkMs = Number(environment.OPENGENI_POOLER_PASSWORD_CHECK_MS ?? 1_000);
  const admin = poolerConsole(settings);
  const log = (message: string, attributes: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ message: `database pooler: ${message}`, ...attributes }));

  const source = new RotatingDatabasePassword({
    files: passwordFiles ?? {},
    fallbackPassword: databaseUrlPassword(settings.databaseUrl, environment),
    onEvent: logDatabaseCredentialEvent("pooler", log),
  });
  let current: string | undefined;
  const reload = async (starting: boolean) => {
    // At the agent's start there is normally no pooler yet. There is one when
    // only the agent restarted, and it may have missed a rotation.
    await admin.run("RELOAD").catch((error) => {
      if (!starting) throw error;
    });
  };
  const followPassword = async (): Promise<void> => {
    await source.reload();
    // One candidate changes only through its file. Two mean that a rotation is
    // under way, and only the server knows when it switches.
    if (source.candidateCount < 2 && (await source.password()) === current) return;
    let next: string;
    try {
      next = await acceptedPassword(settings.databaseUrl, source);
    } catch (error) {
      log("the password could not be checked", {
        code: (error as { code?: string }).code ?? "unknown",
      });
      // Keep the one that worked. At the start there is none, and the pooler
      // must run even while the database is down: it retries logins itself.
      if (current !== undefined) return;
      next = await source.password();
    }
    if (next === current) return;
    await replaceFile(
      join(settings.directory, POOLER_USER_FILE),
      renderPoolerUsers(server.user, next),
    );
    const starting = current === undefined;
    await reload(starting);
    current = next;
    if (!starting) log("the pooler uses the rotated password");
  };

  await followPassword();
  // Last, because the pooler starts once this file exists.
  await replaceFile(join(settings.directory, POOLER_CONFIG_FILE), renderPoolerConfig(settings));

  const metricsPort = Number(environment.OPENGENI_POOLER_METRICS_PORT ?? 9127);
  const metrics = Bun.serve({
    port: metricsPort,
    fetch: async (request) => {
      if (new URL(request.url).pathname !== "/metrics") return new Response(null, { status: 404 });
      try {
        const [pools, stats] = [await admin.run("SHOW POOLS"), await admin.run("SHOW STATS")];
        return new Response(renderPoolerMetrics(server.database, pools, stats), {
          headers: { "content-type": "text/plain; version=0.0.4" },
        });
      } catch {
        return new Response("the pooler did not answer\n", { status: 503 });
      }
    },
  });

  const stopping = Promise.withResolvers<void>();
  process.once("SIGTERM", () => stopping.resolve());
  process.once("SIGINT", () => stopping.resolve());
  const moving = new AbortController();
  const movingStarts = new Promise<void>((resolve) => {
    moving.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const following = (async () => {
    while (!moving.signal.aborted) {
      await Promise.race([Bun.sleep(checkMs), movingStarts]);
      if (moving.signal.aborted) return;
      await followPassword().catch((error) =>
        log("could not follow the password; trying again", {
          code: (error as { code?: string }).code ?? "unknown",
        }),
      );
    }
  })();

  await stopping.promise;
  const stoppingSince = Date.now();
  // New connections may still arrive until the Service stops listing this pod.
  await Bun.sleep(Number(environment.OPENGENI_POOLER_DRAIN_DELAY_MS ?? 5_000));
  // A rollout starts the next pod first. When this pod is evicted its
  // replacement starts only now, and until it serves, this one keeps serving.
  const waitMs = Number(environment.OPENGENI_POOLER_NEXT_POOLER_WAIT_MS ?? 60_000);
  const next = await waitForAnotherPooler({
    giveUpAt: stoppingSince + waitMs,
    serves: (withinMs) => anotherPoolerServes(settings, current!, admin, withinMs),
  });
  moving.abort();
  await following;
  const { remaining } = await drainPooler(admin, {
    database: server.database,
  }).catch(() => ({ remaining: -1 }));
  log("drained", { remaining, nextPooler: next, seconds: (Date.now() - stoppingSince) / 1_000 });
  await metrics.stop(true);
  await admin.close().catch(() => undefined);
}

if (import.meta.main) {
  await runPoolerAgent();
  process.exit(0);
}
