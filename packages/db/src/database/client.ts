import postgres from "postgres";
import { assertDatabaseUrl, type Settings } from "@opengeni/config";
import { sql } from "drizzle-orm";
import type { PgDatabase, PgTransactionConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { AsyncLocalStorage } from "node:async_hooks";
import { databaseServiceName, writerApplicationName } from "../application-name";
import { databaseBootConnectOptions } from "../boot-connect";
import {
  type DatabaseCredentialEventListener,
  type DatabasePasswordFiles,
  type RotatingDatabasePassword,
  databaseUrlUser,
  logDatabaseCredentialEvent,
  rotatingDatabasePasswordFor,
  withDatabaseAuthenticationRetry,
} from "../database-credentials";
import { traceQuery, traceTransaction } from "../database-spans";
import {
  type SessionListChangeSource,
  createSessionListChangeSource,
} from "../session-list-notifications";
import { transactionBeingOpened } from "../transaction-opening";
import { defaultDatabasePreparedStatements } from "./prepared-statements";
import { type UnansweredQueryListener, unansweredQueryMonitor } from "./unanswered-queries";

// Structural cross-driver query port. Opengeni passes explicit tables to its
// builders; it never uses Drizzle's schema-registered relational `query` API.
// Omit that API at both root and transaction scope without rejecting a host's
// richer schema-configured handle. The query-result HKT remains deliberately
// driver-independent; standalone raw row arrays retain their existing shape.
export type Database = Omit<PgDatabase<any, any>, "query" | "transaction"> & {
  transaction<T>(
    run: (tx: DatabaseTransaction) => Promise<T>,
    config?: PgTransactionConfig,
  ): Promise<T>;
};

type DatabaseTransaction = Database & { rollback(): never };

declare const sessionActivityDatabaseBrand: unique symbol;

/**
 * A workspace-scoped session writer transaction. The BEFORE row trigger stamps
 * activity in the same write; the brand retains the writer/tenancy boundary.
 */
export type SessionActivityDatabase = Database & {
  readonly [sessionActivityDatabaseBrand]: true;
};

export type DbClient = {
  db: Database;
  close: () => Promise<void>;
  /**
   * Close now: outstanding queries reject and their connections drop without
   * waiting for the server. `createDb` handles have it.
   */
  terminate?: () => Promise<void>;
};

export type ManagedUserProfile = {
  id: string;
  name: string | null;
  email: string;
  /**
   * The host has verified that this person controls `email`. Only verified
   * addresses are bound for Site SQL's `:viewer_email`; omitted means unknown.
   */
  emailVerified?: boolean;
};

/** Host identity projection used by organization administration rosters. */
export type UserProfileLookup = (
  db: Database,
  userIds: readonly string[],
) => Promise<ManagedUserProfile[]>;

export type CreateDbOptions = {
  /**
   * The service these connections are named after in `pg_stat_activity`
   * (`api`, `worker-turn`, ...). `PGAPPNAME` wins when set; unset → the entry
   * script's name, else `opengeni`. See `application-name.ts`.
   */
  serviceName?: string;
  /** Direct or session-pooled PostgreSQL URL for API list invalidations. Lazy; never a transaction pooler. */
  notificationDatabaseUrl?: string;
  /**
   * The Postgres `search_path` for this connection (Step I, §7.8 runtime half).
   * UNSET → today's behavior: NO `search_path` startup parameter is sent, so the
   * server default applies (`public` for standalone, where every table + the
   * `vector` extension + `gen_random_uuid()` live). For an embedded dedicated
   * schema, pass e.g. `"opengeni,opengeni_private,public"` — postgres-js sends
   * it as a per-session startup parameter (the supported, query-param-free way;
   * URL `?search_path=` is IGNORED by postgres-js). Keep `public` LAST so the
   * `vector` type and `gen_random_uuid()` (which live in `public` on the
   * pgvector image) still resolve — the schema-isolation contract live footgun.
   */
  searchPath?: string;
  /** RLS posture; defaults to `"force"` (today's standalone). */
  rlsStrategy?: RlsStrategy;
  /** Host-provided user-by-email resolver; unset → today's raw `auth_users` query. */
  userLookup?: UserLookup;
  /** Host-provided user profile projection; unset → standalone `auth_users`. */
  userProfileLookup?: UserProfileLookup;
  /** postgres-js pool size; defaults to today's `10`. */
  max?: number;
  /**
   * How long a refused first connection is retried while the client has never
   * reached the server; defaults to the boot grace. 0 fails immediately.
   */
  bootConnectGraceMs?: number;
  /**
   * Use named prepared statements. Unset → {@link defaultDatabasePreparedStatements}:
   * on for a direct connection, off behind PgBouncer's port. Pass `false` for any
   * other transaction-pooling proxy.
   */
  preparedStatements?: boolean;
  /**
   * Seconds an idle pooled connection stays open before it closes. Unset →
   * {@link DEFAULT_DATABASE_POOL_IDLE_TIMEOUT_SECONDS}; 0 keeps idle connections
   * open until their lifetime ends.
   */
  idleTimeoutSeconds?: number;
  /**
   * Upper bound, in seconds, on a pooled connection's age. Each connection slot
   * draws its own lifetime between 75% and 100% of this, so connections opened
   * together do not all reconnect together. Unset →
   * {@link DEFAULT_DATABASE_POOL_MAX_LIFETIME_SECONDS}; 0 never recycles.
   */
  maxLifetimeSeconds?: number;
  /**
   * Connection-local default transaction isolation sent in the postgres-js
   * startup parameters. This is intentionally not a role/database default:
   * tests and embedded callers can exercise a different ambient isolation
   * without mutating a shared PostgreSQL role or affecting other connections.
   */
  isolationLevel?: postgres.ConnectionParameters["default_transaction_isolation"];
  /**
   * Read the login's password from mounted files on every connection attempt
   * instead of from the URL, so it can be rotated while the process runs (see
   * `RotatingDatabasePassword`). Unset (or no file configured) → today's
   * behavior: the URL password, no password function, no added retry. Also
   * applies to the session-list LISTEN connection when
   * `notificationDatabaseUrl` logs in as the same user.
   */
  passwordFiles?: DatabasePasswordFiles;
  /**
   * Content-free credential events (switches, reloads) of the pool and of its
   * LISTEN connection; defaults to a console line.
   */
  onCredentialEvent?: DatabaseCredentialEventListener;
  /**
   * Content-free pool diagnostics: each physical connection the pool opens
   * (login included) and each top-level transaction's admission (waiting for
   * a free connection, opening one if needed, and BEGIN). Unset → none.
   */
  poolObserver?: DatabasePoolObserver;
  /**
   * Keep at least this many connections open between bursts: the pool pings
   * idle ones before the idle timeout closes them. A new backend plans every
   * statement against a cold catalog cache, which costs a single-row read under
   * RLS about ten times its warm duration; a pool whose work arrives less often
   * than the idle timeout otherwise pays that on nearly every burst. This is a
   * floor on total connections, not extra ones: connections in use count toward
   * it, so the pool holds max(peak concurrent use, floor), capped at `max`. The
   * connection lifetime still recycles them. Unset or 0 → none.
   */
  warmConnections?: number;
  /**
   * Ask PostgreSQL about queries that had no answer for about 30 seconds, to
   * tell a slow query from a connection that died silently, and report what it
   * says. Changes nothing for the query, its connection or its caller. All
   * pools of a process share one extra connection, open only while it asks.
   * Does nothing behind a connection pooler. Unset → no check.
   */
  unansweredQueries?: UnansweredQueryListener;
};

export type DatabasePoolObservation =
  | { kind: "connection_opened"; durationMs: number }
  /** A top-level transaction asked the pool for a connection; exactly one admission follows unless it never gets one. */
  | { kind: "transaction_waiting" }
  | {
      kind: "transaction_admission";
      outcome: "completed" | "failed";
      durationMs: number;
    };

export type DatabasePoolObserver = (observation: DatabasePoolObservation) => void;

function observePool(observer: DatabasePoolObserver, observation: DatabasePoolObservation) {
  try {
    observer(observation);
  } catch {
    // Diagnostics must not replace database results or the original error.
  }
}

/** Time each top-level BEGIN from the call to its callback's entry. */
function observingPoolAdmission<T extends postgres.Sql>(
  client: T,
  observer: DatabasePoolObserver,
): T {
  return new Proxy(client, {
    get(base, property) {
      const value = Reflect.get(base, property) as unknown;
      if (property !== "begin" || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const started = performance.now();
        let admitted = false;
        const admit = (outcome: "completed" | "failed") => {
          if (admitted) return false;
          admitted = true;
          observePool(observer, {
            kind: "transaction_admission",
            outcome,
            durationMs: performance.now() - started,
          });
          return true;
        };
        observePool(observer, { kind: "transaction_waiting" });
        const tracked = args.map((arg) =>
          typeof arg === "function"
            ? (scoped: unknown) => {
                admit("completed");
                return (arg as (scoped: unknown) => unknown)(scoped);
              }
            : arg,
        );
        let pending: unknown;
        try {
          pending = (value as (...args: unknown[]) => Promise<unknown>).apply(base, tracked);
        } catch (error) {
          admit("failed");
          throw error;
        }
        void Promise.resolve(pending).catch(() => admit("failed"));
        return pending;
      };
    },
  });
}

/**
 * Ping interval that keeps a connection inside the idle timeout, or null when
 * no timer is needed: connections never idle out (0), or the timeout is too
 * short for a ping to land inside it.
 */
export function warmDatabaseConnectionIntervalMs(idleTimeoutSeconds: number): number | null {
  if (idleTimeoutSeconds <= 0) return null;
  const intervalMs = Math.min(60_000, Math.max(1_000, (idleTimeoutSeconds * 1_000) / 2));
  return intervalMs >= idleTimeoutSeconds * 1_000 ? null : intervalMs;
}

/**
 * Hold total connections at `floor`: each tick sends one `select 1` per
 * connection missing from the floor (those in use count toward it), all at
 * once so each goes to its own connection. The pool hands a query to an idle
 * connection first and opens one only when none is idle, so warming opens a
 * connection only while the total is below the floor.
 */
function keepDatabaseConnectionsWarm(
  client: postgres.Sql,
  floor: number,
  intervalMs: number | null,
): () => void {
  let stopped = false;
  let running = false;
  const ping = () => {
    if (stopped || running) return;
    const pings = Math.max(0, floor - client.poolStats().active);
    if (pings === 0) return;
    running = true;
    void Promise.allSettled(Array.from({ length: pings }, () => client`select 1`)).finally(() => {
      running = false;
    });
  };
  ping();
  if (intervalMs === null) {
    return () => {
      stopped = true;
    };
  }
  const timer = setInterval(ping, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** The pool facts and the one query a prewarm needs (see `createConnectionPrewarmer`). */
export type PrewarmablePool = {
  /** Idle connections, and those opening or in use. */
  poolStats(): { idle: number; active: number };
  /** One cheap query on whichever connection the pool hands it. */
  ping(): PromiseLike<unknown>;
};

/**
 * Longest a prewarm keeps its caller waiting for the pings that ride on idle
 * connections. One round trip normally takes about a millisecond; the bound
 * only keeps a stalled connection from holding the caller.
 */
export const PREWARM_IDLE_PING_WAIT_MS = 25;

const prewarmSettled: Promise<void> = Promise.resolve();

/**
 * Open the connections a known burst will need, ahead of it.
 *
 * The pool gives a query to an idle connection when one exists and otherwise
 * opens a new connection FOR that query, which then waits for the whole open
 * (TLS, login and type discovery) even when another connection frees up a few
 * milliseconds later. A burst of parallel reads wider than the connections
 * open at that moment therefore stalls for a connection open on every read
 * past the idle ones. A caller that knows the burst is coming calls this
 * first, so the missing connections open while it does other work.
 *
 * It sends one ping per idle connection plus one per missing connection, all
 * at once: the pings take the idle connections, so each remaining ping opens
 * a connection. It resolves when the pings on idle connections have answered
 * (or after `idleWaitMs`), never waiting for a connection to open: until they
 * answer no connection is idle, and the caller's own next query would be
 * handed a new connection and wait for it. Nothing is sent when enough
 * connections are already open or opening, so the pool never grows past
 * `connections`, nor past `max`. Connections opened here idle out like any
 * other. Ping failures are ignored and this never rejects: a prewarm is a
 * hint, and the caller's own queries report any real database failure.
 *
 * Callers overlap. The pool's counts show a batch of pings only once the
 * driver has handed them to connections, a few microtasks after they are
 * sent. Until then a second caller asking for the same or fewer connections
 * shares the batch, and one asking for more waits for the counts and then
 * opens only the difference, so a small prewarm never stands in for a larger
 * one. Either way a caller waits for idle connections another caller's pings
 * are holding.
 */
export function createConnectionPrewarmer(
  pool: PrewarmablePool,
  max: number,
  idleWaitMs: number = PREWARM_IDLE_PING_WAIT_MS,
): (connections: number) => Promise<void> {
  // The batch whose pings the pool's counts do not show yet, and the size it
  // brings the pool to. Reading the counts in this gap would plan the same
  // connections a second time.
  let unseen: { target: number; counted: Promise<void> } | null = null;
  // Resolves when every idle connection a batch pinged has answered or the
  // bound has passed; null when no ping is holding an idle connection.
  let idleBusy: Promise<void> | null = null;
  const ping = async (): Promise<void> => {
    try {
      await pool.ping();
    } catch {
      // A hint only: see above.
    }
  };
  const prewarm = (connections: number): Promise<void> => {
    const target = Math.min(Math.floor(connections), max);
    if (unseen) {
      if (!(target > unseen.target)) return idleBusy ?? prewarmSettled;
      return unseen.counted.then(() => prewarm(connections));
    }
    let stats: { idle: number; active: number };
    try {
      stats = pool.poolStats();
    } catch {
      return prewarmSettled;
    }
    const missing = target - stats.idle - stats.active;
    if (!(missing > 0)) return idleBusy ?? prewarmSettled;
    const pings = Array.from({ length: stats.idle + missing }, ping);
    const onIdleConnections = pings.slice(0, stats.idle);
    const earlier = idleBusy;
    const waited: Promise<void> =
      onIdleConnections.length === 0
        ? (earlier ?? prewarmSettled)
        : new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, idleWaitMs);
            void Promise.all([earlier, ...onIdleConnections]).then(() => {
              clearTimeout(timer);
              resolve();
            });
          });
    if (onIdleConnections.length > 0) {
      idleBusy = waited;
      void waited.then(() => {
        if (idleBusy === waited) idleBusy = null;
      });
    }
    const batch = {
      target,
      // A macrotask later every ping of this batch has reached a connection.
      counted: new Promise<void>((resolve) => {
        setImmediate(() => {
          if (unseen === batch) unseen = null;
          resolve();
        });
      }),
    };
    unseen = batch;
    return waited;
  };
  return prewarm;
}

/**
 * The active RLS strategy + userLookup for an injected `Database`, recorded in a
 * side WeakMap so helpers (and `getManagedUserByEmail`) can consult the host's
 * binding without changing every call signature. A handle with no recorded
 * config (e.g. one built outside `createDb`, or in a test) falls back to the
 * standalone defaults: `rlsStrategy: "force"`, raw `auth_users` lookup.
 */
type DbBinding = {
  rlsStrategy: RlsStrategy;
  userLookup?: UserLookup;
  userProfileLookup?: UserProfileLookup;
  sessionListChanges?: SessionListChangeSource;
  cancellableTransactions?: boolean;
  /** Its transactions take a TransactionOpening (see transaction-opening.ts). */
  transactionOpenings?: boolean;
  /** Connection options for a dedicated LISTEN connection, built on demand. */
  listenConnection?: (databaseUrl: string) => DatabaseListenConnection;
  /** A separate small pool with the handle's settings, opened on demand. */
  dedicatedPool?: (max: number, overrides?: DedicatedDatabasePoolOverrides) => DbClient;
  /** Only pools `createDb` built: see `prewarmDatabaseConnections`. */
  prewarmConnections?: (connections: number) => Promise<void>;
};

const dbBindings = new WeakMap<object, DbBinding>();

/** What a pinned LISTEN connection needs to log in as the handle's runtime user. */
export type DatabaseListenConnection = {
  databaseUrl: string;
  searchPath?: string;
  credential?: RotatingDatabasePassword;
  /** The handle's service, which names the LISTEN connection too. */
  serviceName: string;
};

/**
 * LISTEN connection options for `databaseUrl` (default: the handle's own URL)
 * with the handle's search path and, for the same login, its rotating password.
 * Nothing is opened here. Absent for handles built outside `createDb`.
 */
export function databaseListenConnectionFor(
  db: Database,
  databaseUrl?: string,
): DatabaseListenConnection | undefined {
  const binding = dbBindings.get(db as object);
  if (!binding?.listenConnection) return undefined;
  return binding.listenConnection(databaseUrl ?? "");
}

/**
 * A separate pool of at most `max` connections with the handle's URL, schema,
 * rotating password and RLS binding, so a latency-sensitive caller never
 * queues behind the shared pool. Its connections open on first use; the caller
 * closes it. Absent for handles built outside `createDb`.
 */
export function dedicatedDatabasePoolFor(
  db: Database,
  max: number,
  overrides: DedicatedDatabasePoolOverrides = {},
): DbClient | undefined {
  return dbBindings.get(db as object)?.dedicatedPool?.(max, overrides);
}

/** What a dedicated pool may set apart from its handle's: its own diagnostics. */
export type DedicatedDatabasePoolOverrides = Pick<
  CreateDbOptions,
  "onCredentialEvent" | "poolObserver" | "unansweredQueries"
>;

/** Absent for externally constructed handles or transaction-only connections. */
export function sessionListChangesFor(db: Database): SessionListChangeSource | undefined {
  return dbBindings.get(db as object)?.sessionListChanges;
}

/** The strategy bound to a handle (or the `"force"` default). */
export function rlsStrategyFor(db: Database): RlsStrategy {
  return dbBindings.get(db as unknown as object)?.rlsStrategy ?? "force";
}

/**
 * Each PostgreSQL backend keeps its catalog cache, and the plans of every
 * statement it has prepared, until the connection closes. Measured on the
 * migrated schema as the FORCE-RLS runtime role, a backend that has run the
 * app's statements holds about 45 MB unprepared and 125-220 MB prepared, and an
 * idle one keeps all of it. Close idle connections after 30 seconds: reopening
 * costs the next query a connection handshake (tens of milliseconds) and about
 * 0.25 ms of cache warmup per statement it runs again.
 */
export const DEFAULT_DATABASE_POOL_IDLE_TIMEOUT_SECONDS = 30;

/**
 * The pool reuses the most recently idle connection first, so a busy
 * connection never reaches the idle timeout. Its memory grows with every new
 * statement text and generic plan until it has met every statement its process
 * runs. For a pool that runs all of the app's statements that is over 200 MB, so
 * a connection is replaced after at most ten minutes. The replacement is not
 * free: it plans each statement again, up to six times before PostgreSQL keeps
 * the plan. A longer lifetime saves that where the server has the memory for it
 * (docs/deployment.md, "Budget PostgreSQL memory per connection").
 */
export const DEFAULT_DATABASE_POOL_MAX_LIFETIME_SECONDS = 600;

/**
 * The longest timer the runtime can arm (2^31 - 1 ms). A longer delay does not
 * wait longer: Node and Bun fire it after 1 ms, which would close every
 * connection right after it opens or goes idle. Use 0 to turn a timer off.
 */
export const MAX_DATABASE_POOL_TIMER_SECONDS = 2_147_483;

function poolSeconds(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > MAX_DATABASE_POOL_TIMER_SECONDS) {
    throw new TypeError(
      `createDb: ${name} must be between 0 and ${MAX_DATABASE_POOL_TIMER_SECONDS} seconds (0 turns it off)`,
    );
  }
  return value;
}

/**
 * postgres.js evaluates a function `max_lifetime` once per connection slot,
 * which is how its own default (30-60 minutes) is jittered. Draw from the top
 * quarter below the configured bound so the bound holds.
 */
export function jitteredDatabaseMaxLifetime(maxSeconds: number): () => number {
  const bound = poolSeconds("maxLifetimeSeconds", maxSeconds);
  return () => bound * (0.75 + Math.random() / 4);
}

/** Pool options taken from deployment settings; unset fields keep the pool defaults. */
export function databasePoolOptions(
  settings: Pick<
    Settings,
    | "databasePreparedStatements"
    | "databasePoolIdleTimeoutSeconds"
    | "databasePoolMaxLifetimeSeconds"
  >,
): Pick<CreateDbOptions, "preparedStatements" | "idleTimeoutSeconds" | "maxLifetimeSeconds"> {
  return {
    ...(settings.databasePreparedStatements === undefined
      ? {}
      : { preparedStatements: settings.databasePreparedStatements }),
    ...(settings.databasePoolIdleTimeoutSeconds === undefined
      ? {}
      : { idleTimeoutSeconds: settings.databasePoolIdleTimeoutSeconds }),
    ...(settings.databasePoolMaxLifetimeSeconds === undefined
      ? {}
      : { maxLifetimeSeconds: settings.databasePoolMaxLifetimeSeconds }),
  };
}

type PostgresSql = postgres.Sql | postgres.TransactionSql;

const databaseQuerySignal = new AsyncLocalStorage<AbortSignal>();

/**
 * Run a pool query again after its connection was refused with 28P01, on the
 * password candidate the pool then selects (see
 * `withDatabaseAuthenticationRetry`): only while the pool selects another
 * password than the refused login used, under a small hard cap; a single
 * password fails fast.
 *
 * Repeating is safe: PostgreSQL raises 28P01 only while authenticating a NEW
 * connection, before the server has run any statement on it. postgres.js
 * rejects only the operation that started that connection attempt (its
 * "initial" query or BEGIN); the queries queued behind it go to the next
 * attempt, which asks for the password again. So nothing the rejected
 * operation asked for has run, and running it again cannot apply anything
 * twice. The last 28P01 surfaces unchanged.
 */
function hasDriverQueryMode(query: unknown): boolean {
  const state = query as {
    onlyDescribe?: unknown;
    cursorFn?: unknown;
    cursorRows?: unknown;
    forEachFn?: unknown;
    streaming?: unknown;
  };
  return Boolean(
    state.onlyDescribe || state.cursorFn || state.cursorRows || state.forEachFn || state.streaming,
  );
}

function retryingAuthentication<T extends postgres.Row[]>(
  first: postgres.PendingQuery<T>,
  again: () => postgres.PendingQuery<T>,
  credential: RotatingDatabasePassword,
): postgres.PendingQuery<T> {
  const observe = first.then.bind(first);
  let result: Promise<unknown> | undefined;
  Object.defineProperty(first, "then", {
    configurable: true,
    writable: true,
    value: (...args: Parameters<Promise<unknown>["then"]>) => {
      let attempts = 0;
      // postgres.js queries are lazy: `then` sends them, so each attempt reads
      // the selected candidate right as it starts.
      result ??= withDatabaseAuthenticationRetry(
        credential,
        () => {
          attempts += 1;
          let settle = observe as unknown as (
            resolve: (value: unknown) => void,
            reject: (reason: unknown) => void,
          ) => unknown;
          if (attempts > 1) {
            const next = again();
            // Keep the caller's result mode (`.values()` / `.raw()`) and protocol
            // (parameterless queries default to the simple protocol; `.simple()`).
            const original = first as unknown as {
              isRaw?: unknown;
              options?: { simple?: unknown };
            };
            const retry = next as unknown as { isRaw?: unknown; options?: { simple?: unknown } };
            if (original.isRaw !== undefined) retry.isRaw = original.isRaw;
            if (original.options && retry.options) retry.options.simple = original.options.simple;
            settle = next.then.bind(next) as never;
          }
          return new Promise<unknown>((resolve, reject) => settle(resolve, reject));
        },
        // A retry re-sends the same text and parameters in the same result
        // mode and protocol; streaming, cursor, forEach and describe queries
        // keep the driver's own behavior (none goes through the pool today).
        () => !hasDriverQueryMode(first),
      );
      return result.then(...args);
    },
  });
  return first;
}

/** One transaction or savepoint callback, as the statements it runs see it. */
type TransactionScope = {
  /** Its cancellable statements and savepoints that have not settled yet. */
  running: Set<Promise<unknown>>;
  /** Its callback and everything in `running` settled: nothing more is sent. */
  ended: boolean;
};

function keepUntilSettled(running: Set<Promise<unknown>>, work: Promise<unknown>): void {
  running.add(work);
  const settled = () => running.delete(work);
  void work.then(settled, settled);
}

/** The driver patch refuses a statement of an ended scope with the same code. */
function transactionEnded(): Error {
  return Object.assign(
    new Error("TRANSACTION_ENDED: The transaction has ended, so this statement was not sent"),
    { code: "TRANSACTION_ENDED" },
  );
}

/** Only used on a reserved transaction connection, never on the pool: a pool
 * connection pipelines statements of different callers, so a cancel there could
 * stop whoever's statement runs when it arrives. Join the protocol cancel before
 * allowing rollback/release, so it cannot reach a later pool borrower. The
 * postgres patch exposes the driver's existing cancellation completion.
 * Its scope keeps it until it settled, so the transaction ends only after.
 */
function abortableQuery<T extends postgres.Row[]>(
  query: postgres.PendingQuery<T>,
  signal: AbortSignal,
  scope: TransactionScope | undefined,
): postgres.PendingQuery<T> {
  const observe = query.then.bind(query);
  let result: Promise<unknown> | undefined;
  Object.defineProperty(query, "then", {
    value: (...args: Parameters<Promise<unknown>["then"]>) => {
      if (!result) {
        const settling = (async () => {
          signal.throwIfAborted();
          let cancellation: Promise<void> | undefined;
          const abort = () => {
            // Without our driver patch, as in an embedding host, this is null.
            cancellation = Promise.resolve(query.cancel());
            // Observe a failed cancel immediately; the query still must settle.
            void cancellation.catch(() => {});
          };
          signal.addEventListener("abort", abort, { once: true });
          try {
            return await new Promise<unknown>((resolve, reject) => observe(resolve, reject));
          } finally {
            signal.removeEventListener("abort", abort);
            // A cancel that could not be delivered is not the caller's error: the
            // query settled, and the driver replaces the connection if need be.
            await cancellation?.catch(() => {});
            signal.throwIfAborted();
          }
        })();
        result = settling;
        if (scope) keepUntilSettled(scope.running, settling);
      }
      return result.then(...args);
    },
  });
  return query;
}

/**
 * Postgres refuses to reuse a prepared statement whose result columns changed
 * since it was prepared: SQLSTATE 0A000, "cached plan must not change result
 * type", raised from `RevalidateCachedQuery` before the statement runs. A
 * rolling migration that adds a column causes it for every statement that
 * expands the table's row (`select *`, `table.*`, `returning *`, a CTE or
 * function over that row) on connections the running release prepared earlier.
 * Found directly or through a wrapping error's `cause` (Drizzle wraps query
 * failures). Other 0A000 errors are unrelated features and do not match.
 */
export function isStalePreparedResultError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { code?: unknown; routine?: unknown; message?: unknown };
    if (
      candidate.code === "0A000" &&
      (candidate.routine === "RevalidateCachedQuery" ||
        (typeof candidate.message === "string" &&
          candidate.message.includes("cached plan must not change result type")))
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Whether a statement in one transaction attempt was refused as stale. */
type StaleResultRefusals = { refused: boolean };

/**
 * Note a transaction's stale-result refusal even when the caller never sees it:
 * with statements in flight together (`Promise.all`), a sibling's "current
 * transaction is aborted" (25P02) can reject first and become the callback's
 * error, while the refusal that aborted the transaction settles later.
 */
function observingStaleRefusal<T extends postgres.Row[]>(
  query: postgres.PendingQuery<T>,
  refusals: StaleResultRefusals,
): postgres.PendingQuery<T> {
  const observe = query.then.bind(query);
  Object.defineProperty(query, "then", {
    configurable: true,
    writable: true,
    value: (...[onFulfilled, onRejected]: Parameters<Promise<unknown>["then"]>) =>
      observe(onFulfilled as never, (error: unknown) => {
        if (isStalePreparedResultError(error)) refusals.refused = true;
        if (onRejected) return onRejected(error);
        throw error;
      }),
  });
  return query;
}

/** The schema changes one pooled server connection may have lived through. */
const POOLED_SCHEMA_CHANGE_ATTEMPTS = 10;

/**
 * Run a pool transaction again when it failed only because a statement in it
 * was prepared against an older row type (see {@link isStalePreparedResultError}).
 *
 * Outside a transaction postgres.js re-prepares and repeats such a statement
 * (our patch keeps that working with other statements in flight). Inside one
 * the refusal aborts the transaction, so only the whole transaction can be
 * repeated. That is safe for its database work: the refused statement never
 * ran and the transaction rolled back, so nothing it wrote remains. As with any
 * repeated attempt (an activity retry, a client retry), work the callback does
 * outside the database runs again.
 *
 * The attempt is repeated when its error is the refusal, or when any statement
 * in it was refused (see {@link observingStaleRefusal}): the transaction was
 * aborted by then, so every later error in it follows from the refusal.
 *
 * Our postgres.js patch makes a connection forget every statement it prepared
 * on its first such refusal, not just the refused one, so each connection
 * refuses at most once per schema change. One attempt per pool connection
 * plus one is therefore enough for any transaction to reach a refreshed
 * connection; another schema change in the meantime can only add a refusal,
 * which surfaces unchanged once the attempts are spent.
 *
 * Behind a transaction pooler the refusals come from the pooler's server
 * connections, which outlive this pool and its statements. The driver then
 * moves the whole pool to a new version of every text, so each refusal gets
 * past one of the schema changes a server connection has lived through:
 * {@link POOLED_SCHEMA_CHANGE_ATTEMPTS} covers that many.
 */
async function retryingStalePreparedResults<T>(
  attempts: number,
  run: (refusals: StaleResultRefusals) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const refusals: StaleResultRefusals = { refused: false };
    try {
      return await run(refusals);
    } catch (error) {
      if (attempt >= attempts || !(refusals.refused || isStalePreparedResultError(error))) {
        throw error;
      }
      // A maintenance stop that arrived meanwhile ends the retries.
      databaseQuerySignal.getStore()?.throwIfAborted();
    }
  }
}

/**
 * A connection that went away. PostgreSQL and PgBouncer send a last error before
 * they close an open one, but the driver reports its statement as
 * CONNECTION_CLOSED. PostgreSQL's own code for it (57P01) arrives only when it
 * ends a connection that is still logging in.
 */
const LOST_CONNECTION_CODES = new Set(["CONNECTION_CLOSED", "ECONNRESET", "EPIPE", "57P01"]);
/** After this long the server is overloaded or absent, which another try would not help. */
const REOPEN_WITHIN_MS = 5_000;

/** Whether `error` says that the server or a pooler closed this connection. */
function lostConnection(error: unknown): boolean {
  return LOST_CONNECTION_CODES.has((error as { code?: string } | undefined)?.code ?? "");
}

/**
 * Open a pool transaction again when the connection it was given closed before
 * BEGIN was answered. An idle connection can close at any moment (a pooler or
 * the server restarts, a network path drops), and the pool learns of it only
 * from the next statement. The caller's work starts after BEGIN's answer and
 * what travels with BEGIN leaves nothing behind (see `TransactionOpening`), so
 * nothing has happened yet and the next connection can start from the top.
 *
 * Whatever closed one connection usually closed all of the pool's, and each may
 * be handed out before the pool notices. So `attempts` is one per connection of
 * the pool plus one, which then opens a new connection.
 */
async function reopeningLostTransaction<T>(
  attempts: number,
  open: (entered: () => void) => Promise<T>,
): Promise<T> {
  const started = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    let entered = false;
    try {
      return await open(() => {
        entered = true;
      });
    } catch (error) {
      if (
        entered ||
        attempt >= attempts ||
        Date.now() - started > REOPEN_WITHIN_MS ||
        !lostConnection(error)
      ) {
        throw error;
      }
      databaseQuerySignal.getStore()?.throwIfAborted();
    }
  }
}

/**
 * Drizzle sends every query through `sql.unsafe(text, params)`, and postgres-js
 * never prepares `unsafe` queries unless asked per call, whatever the pool's
 * `prepare` option says. Ask on every call, including inside transactions and
 * savepoints, which hand Drizzle a fresh transaction-scoped `sql`. Queries without
 * parameters keep postgres-js's one-message simple protocol.
 *
 * Some statements vary their SQL text by list length (`in ($1, $2, ...)` from
 * `inArray`, multi-row inserts), and each length becomes another named
 * statement on every connection that runs it: 0.13-0.56 MB each as the RLS role.
 * Staging's 908 distinct statements held 24 such families with 107 texts;
 * preparing only the first text of each saved 7% of a warm backend's memory.
 * That is too little to justify a per-query family check here, so every text is
 * still prepared and the connection lifetime bounds the accumulation. Pass a
 * list as one array parameter with `anyOf` (`./sql-arrays`) where it is hot.
 */
function preparingUnsafe<T extends PostgresSql>(
  target: T,
  prepare = true,
  reserved = false,
  credential?: RotatingDatabasePassword,
  poolAttempts = 1,
  staleRefusals?: StaleResultRefusals,
  scope?: TransactionScope,
): T {
  const wrapScoped = (
    args: unknown[],
    refusals: StaleResultRefusals | undefined,
    inner: TransactionScope,
  ) =>
    args.map((arg) =>
      typeof arg === "function"
        ? async (scoped: postgres.TransactionSql) => {
            databaseQuerySignal.getStore()?.throwIfAborted();
            let result: unknown;
            try {
              result = await (arg as (scoped: postgres.TransactionSql) => unknown)(
                preparingUnsafe(scoped, prepare, true, undefined, 1, refusals, inner),
              );
            } finally {
              // A callback can end while a cancellable statement or savepoint it
              // started still runs (Promise.all, race). The driver would send
              // ROLLBACK or COMMIT right behind it, where its cancel could still
              // arrive. Wait for them, then refuse anything started later.
              while (inner.running.size) await Promise.allSettled(inner.running);
              inner.ended = true;
            }
            databaseQuerySignal.getStore()?.throwIfAborted();
            return result;
          }
        : arg,
    );
  return new Proxy(target, {
    get(base, property) {
      if (property === "unsafe") {
        return (query: string, parameters?: unknown[], options?: postgres.UnsafeQueryOptions) => {
          // Only a transaction's own connection is ever cancelled (see abortableQuery).
          if (scope?.ended) throw transactionEnded();
          const signal = reserved ? databaseQuerySignal.getStore() : undefined;
          signal?.throwIfAborted();
          const send = () =>
            traceQuery(base.unsafe(query, parameters as never, { prepare, ...options }), query);
          const pending =
            credential && !reserved ? retryingAuthentication(send(), send, credential) : send();
          const observed = staleRefusals ? observingStaleRefusal(pending, staleRefusals) : pending;
          return signal ? abortableQuery(observed, signal, scope) : observed;
        };
      }
      if (property === "begin" || property === "savepoint") {
        const method = Reflect.get(base, property) as unknown;
        if (typeof method !== "function") return method;
        const opening = property === "begin" && !reserved ? transactionBeingOpened() : undefined;
        const call = (args: unknown[], refusals: StaleResultRefusals | undefined) =>
          property === "begin" && !reserved
            ? reopeningLostTransaction(poolAttempts, (entered) =>
                open(
                  args.map((arg) =>
                    typeof arg === "function"
                      ? (scoped: unknown) => {
                          entered();
                          return (arg as (scoped: unknown) => unknown)(scoped);
                        }
                      : arg,
                  ),
                  refusals,
                ),
              )
            : open(args, refusals);
        const open = (args: unknown[], refusals: StaleResultRefusals | undefined) => {
          if (scope?.ended) return Promise.reject(transactionEnded());
          const inner: TransactionScope = { running: new Set(), ended: false };
          const scopedArgs = wrapScoped(args, refusals, inner);
          if (!opening) {
            const opened = method.apply(base, scopedArgs) as Promise<unknown>;
            // A cancellable savepoint ends before the transaction around it.
            if (scope && databaseQuerySignal.getStore()) keepUntilSettled(scope.running, opened);
            return opened;
          }
          // Drizzle passes the callback alone; the rest comes from the opening.
          const { modes, planFamily, first } = opening;
          return method.call(base, modes, scopedArgs[0], {
            affinity: planFamily,
            // A transaction that waited for a connection opens from the event
            // that freed it, so the actor and signal of this call are bound here.
            opening:
              first &&
              AsyncLocalStorage.bind((driver: postgres.Sql) =>
                first(preparingUnsafe(driver, prepare, true, undefined, 1, refusals, inner)),
              ),
          }) as Promise<unknown>;
        };
        // Only the pool's own BEGIN repeats a transaction; a savepoint's
        // failure belongs to its enclosing transaction, which it reports to.
        const repeatable = (
          run: (refusals: StaleResultRefusals | undefined) => Promise<unknown>,
        ) =>
          property === "begin" && !reserved && poolAttempts > 1
            ? retryingStalePreparedResults(
                Math.max(poolAttempts, POOLED_SCHEMA_CHANGE_ATTEMPTS),
                run,
              )
            : run(staleRefusals);
        if (property === "begin" && credential && !reserved) {
          return (...args: unknown[]) =>
            repeatable((refusals) =>
              traceTransaction("transaction", async () => {
                let entered = false;
                const tracked = args.map((arg) =>
                  typeof arg === "function"
                    ? (scoped: unknown) => {
                        entered = true;
                        return (arg as (scoped: unknown) => unknown)(scoped);
                      }
                    : arg,
                );
                // Only BEGIN's own connection attempt can be repeated for
                // authentication: once the callback ran, its work is the
                // caller's to judge.
                let attempts = 0;
                return withDatabaseAuthenticationRetry(
                  credential,
                  () => {
                    // A maintenance stop that arrived meanwhile ends the retries.
                    if (attempts++ > 0) databaseQuerySignal.getStore()?.throwIfAborted();
                    return call(tracked, refusals);
                  },
                  () => !entered,
                );
              }),
            );
        }
        return (...args: unknown[]) =>
          repeatable((refusals) =>
            traceTransaction(property === "begin" ? "transaction" : "savepoint", () =>
              call(args, refusals),
            ),
          );
      }
      return Reflect.get(base, property);
    },
  });
}

export function createDb(databaseUrl: string, options: CreateDbOptions = {}): DbClient {
  assertDatabaseUrl(databaseUrl);
  assertDatabaseUrl(options.notificationDatabaseUrl, "The database notification URL");
  const serviceName = databaseServiceName(options.serviceName);
  const preparedStatements =
    options.preparedStatements ?? defaultDatabasePreparedStatements(databaseUrl);
  // idle_timeout + max_lifetime recycle connections so a pooler-recycled backend
  // is never reused indefinitely, and bound the memory each backend holds.
  // An idle connection is not just a backend slot: the backend keeps its
  // catalog cache and every prepared plan (tens to hundreds of megabytes on
  // this schema), so idle connections close after 30 s by default. A five-minute
  // idle timeout (#5215) let staging's backends average about 65 MB and run a
  // 32 GiB server out of memory at about 340 connections. See the defaults'
  // docs above and docs/deployment.md for sizing.
  const idleTimeoutSeconds = poolSeconds(
    "idleTimeoutSeconds",
    options.idleTimeoutSeconds ?? DEFAULT_DATABASE_POOL_IDLE_TIMEOUT_SECONDS,
  );
  const maxLifetime = jitteredDatabaseMaxLifetime(
    options.maxLifetimeSeconds ?? DEFAULT_DATABASE_POOL_MAX_LIFETIME_SECONDS,
  );
  // No password files: undefined, so the pool uses the URL password exactly
  // as before, without a password function or any added retry.
  const onCredentialEvent = options.onCredentialEvent ?? logDatabaseCredentialEvent("database");
  const credential = rotatingDatabasePasswordFor(databaseUrl, options.passwordFiles, (event) =>
    onCredentialEvent(event, "pool"),
  );
  const poolObserver = options.poolObserver;
  const poolMax = options.max ?? 10;
  const client = postgres(databaseUrl, {
    max: poolMax,
    prepare: preparedStatements,
    idle_timeout: idleTimeoutSeconds,
    // postgres.js accepts a function here (its own default is one) but types
    // the option as a number.
    max_lifetime: maxLifetime as unknown as number,
    // Asked on every login attempt: re-reads the files, then returns the
    // pool's selected candidate and records it for that login (our postgres.js
    // patch passes the login's identity and tags its 28P01 with it).
    ...(credential ? { pass: (login: object) => credential.password(login) } : {}),
    // Our postgres.js patch reports each physical connection once it logs in.
    ...(poolObserver
      ? {
          onconnect: ({ durationMs }: { durationMs: number }) =>
            observePool(poolObserver, { kind: "connection_opened", durationMs }),
        }
      : {}),
    // postgres.js grows one pool-wide reconnect delay after every refused or
    // reset connection (3^n / 100 s, up to 20 s) and queues queries behind it.
    // After a restart or failover that left the server refusing connections
    // for a while, requests then hung for up to 20 s after it was back. Keep
    // the same jittered growth but cap it at 2 s.
    backoff: databaseReconnectBackoffSeconds,
    // A fresh pod can be refused for a moment while its network policy and DNS
    // settle; retry that first connection briefly instead of failing boot.
    ...databaseBootConnectOptions(databaseUrl, options.bootConnectGraceMs),
    // `connection` carries per-session Postgres STARTUP parameters.
    // `application_name` names the service and ends with the writer receipt
    // (application-name.ts): the PgBouncer-compatible current-image receipt for
    // migration 0352's restrictive sessions policy and the legacy content fence;
    // arbitrary custom startup parameters are not portable through transaction
    // poolers. `search_path`
    // (embedded only) is the supported, query-param-free way to scope a connection
    // to a dedicated schema — postgres-js IGNORES a URL `?search_path=`. Unset
    // searchPath → omit it so the server default (`public`) is unchanged for
    // standalone.
    connection: {
      application_name: writerApplicationName(serviceName),
      ...(options.searchPath ? { search_path: options.searchPath } : {}),
      ...(options.isolationLevel ? { default_transaction_isolation: options.isolationLevel } : {}),
      // plan_cache_mode stays at the server default (auto). Planning a statement
      // under row-level security expands every policy on every table it reads,
      // which often costs ten times its execution; auto lets a prepared statement,
      // and every statement inside a PL/pgSQL routine or trigger, reuse a generic
      // plan once Postgres finds it no costlier than planning per execution, and
      // keeps custom plans where bound values matter (a partial index on a bound
      // value makes the custom plan cheaper, so auto keeps choosing it). Routines
      // whose plans must always see their arguments pin force_custom_plan in
      // their own SET clause.
    },
  });
  // Registering the full schema eagerly allocates one relational query builder
  // per table on every transaction/savepoint, even for a single raw SQL query.
  // One attempt per pool connection plus one: see retryingStalePreparedResults
  // and reopeningLostTransaction.
  const db = drizzle(
    preparingUnsafe(
      poolObserver ? observingPoolAdmission(client, poolObserver) : client,
      preparedStatements,
      false,
      credential,
      poolMax + 1,
    ),
  );
  const warmConnections = Math.min(poolMax, Math.max(0, Math.floor(options.warmConnections ?? 0)));
  const stopWarming =
    warmConnections > 0
      ? keepDatabaseConnectionsWarm(
          client,
          warmConnections,
          warmDatabaseConnectionIntervalMs(idleTimeoutSeconds),
        )
      : undefined;
  const stopWatching = options.unansweredQueries
    ? unansweredQueryMonitor.watch({
        databaseUrl,
        serviceName,
        client,
        preparedStatements,
        password: credential && ((login) => credential.password(login)),
        listener: options.unansweredQueries,
      })
    : undefined;
  const notificationDatabaseUrl = options.notificationDatabaseUrl;
  // The LISTEN connection is its own pool with its own sticky candidate. The
  // files hold one login's password, so they apply only to that same login.
  const notificationCredential =
    notificationDatabaseUrl &&
    credential &&
    databaseUrlUser(notificationDatabaseUrl) === databaseUrlUser(databaseUrl)
      ? rotatingDatabasePasswordFor(notificationDatabaseUrl, options.passwordFiles, (event) =>
          onCredentialEvent(event, "notifications"),
        )
      : undefined;
  const sessionListChanges = notificationDatabaseUrl
    ? createSessionListChangeSource(notificationDatabaseUrl, {
        serviceName,
        ...(options.searchPath ? { searchPath: options.searchPath } : {}),
        ...(notificationCredential ? { credential: notificationCredential } : {}),
      })
    : undefined;
  dbBindings.set(db as unknown as object, {
    rlsStrategy: options.rlsStrategy ?? "force",
    cancellableTransactions: true,
    transactionOpenings: true,
    prewarmConnections: createConnectionPrewarmer(
      { poolStats: () => client.poolStats(), ping: () => client`select 1` },
      poolMax,
    ),
    ...(options.userLookup ? { userLookup: options.userLookup } : {}),
    ...(options.userProfileLookup ? { userProfileLookup: options.userProfileLookup } : {}),
    ...(sessionListChanges ? { sessionListChanges } : {}),
    dedicatedPool: (max: number, overrides: DedicatedDatabasePoolOverrides = {}) => {
      // Without the LISTEN source, warm-up and the shared pool's diagnostics.
      const {
        notificationDatabaseUrl: _listen,
        warmConnections: _warm,
        poolObserver: _observer,
        unansweredQueries: _unanswered,
        ...rest
      } = options;
      return createDb(databaseUrl, { ...rest, ...overrides, max });
    },
    // A closure only: the orchestrator opens its LISTEN connection itself, and
    // only when it runs.
    listenConnection: (listenUrl: string) => {
      const url = listenUrl || databaseUrl;
      const listenCredential =
        credential && databaseUrlUser(url) === databaseUrlUser(databaseUrl)
          ? rotatingDatabasePasswordFor(url, options.passwordFiles, (event) =>
              onCredentialEvent(event, "notifications"),
            )
          : undefined;
      return {
        databaseUrl: url,
        serviceName,
        ...(options.searchPath ? { searchPath: options.searchPath } : {}),
        ...(listenCredential ? { credential: listenCredential } : {}),
      };
    },
  });
  return {
    db,
    close: async () => {
      stopWarming?.();
      stopWatching?.();
      await sessionListChanges?.close();
      await client.end();
    },
    terminate: async () => {
      stopWarming?.();
      stopWatching?.();
      await sessionListChanges?.close();
      await client.end({ timeout: 0 });
    },
  };
}

/** Run maintenance within its caller's existing deadline, not a new timeout.
 * Keep any shorter configured statement timeout. A disconnected caller is
 * detected during execution, including an abrupt process exit. A network
 * partition remains subject to TCP failure detection and the server deadline.
 * Unsupported injected drivers are explicit rather than silently detached.
 */
export async function withDatabaseMaintenanceLifetime<T>(
  db: Database,
  lifetime: { signal: AbortSignal; deadlineAtMs?: number },
  run: (scoped: Database) => Promise<T>,
): Promise<T> {
  lifetime.signal.throwIfAborted();
  if (!dbBindingFor(db)?.cancellableTransactions)
    throw new Error("The database driver does not support joined maintenance cancellation");
  return databaseQuerySignal.run(lifetime.signal, () =>
    db.transaction(async (tx) => {
      lifetime.signal.throwIfAborted();
      const remaining =
        lifetime.deadlineAtMs === undefined ? null : Math.floor(lifetime.deadlineAtMs - Date.now());
      if (remaining !== null && remaining <= 0)
        throw new Error("The maintenance run deadline passed");
      await tx.execute(sql`select
      set_config('statement_timeout', coalesce(least(nullif(extract(epoch from current_setting('statement_timeout')::interval)*1000,0),${remaining}::numeric),0)::text || 'ms',true),
      set_config('client_connection_check_interval',least(nullif(extract(epoch from current_setting('client_connection_check_interval')::interval)*1000,0),100)::text || 'ms',true)`);
      return run(tx);
    }),
  );
}

/**
 * Cancel the server-side statements of `run` when `signal` aborts, for
 * example when the HTTP client that asked for a read has gone away. Each
 * statement on a transaction connection that is still executing gets a
 * protocol cancel, so PostgreSQL stops working for nobody and the transaction
 * rolls back. Queries outside a transaction are not cancelled. A surrounding
 * cancellation scope still applies: either signal cancels.
 *
 * Use it for reads, or for writes that may safely roll back when the caller
 * leaves. Injected drivers without joined cancellation run `run` unchanged.
 */
export async function withDatabaseQueryCancellation<T>(
  db: Database,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!signal || !dbBindingFor(db)?.cancellableTransactions) return await run();
  signal.throwIfAborted();
  const outer = databaseQuerySignal.getStore();
  return await databaseQuerySignal.run(outer ? AbortSignal.any([outer, signal]) : signal, run);
}

/**
 * Register a host's `rlsStrategy`/`userLookup` against an externally-constructed
 * `Database` handle (e.g. one the embedded host built from its own driver and
 * injected, rather than via `createDb`). Lets the same WeakMap-backed lookups
 * work for injected handles. Standalone never calls this (it uses `createDb`).
 */
export function registerDbBinding(
  db: Database,
  binding: {
    rlsStrategy?: RlsStrategy;
    userLookup?: UserLookup;
    userProfileLookup?: UserProfileLookup;
  },
): void {
  dbBindings.set(db as unknown as object, {
    rlsStrategy: binding.rlsStrategy ?? "force",
    ...(binding.userLookup ? { userLookup: binding.userLookup } : {}),
    ...(binding.userProfileLookup ? { userProfileLookup: binding.userProfileLookup } : {}),
  });
}

/** Internal lookup for the host binding attached to a database handle. */
export function dbBindingFor(db: Database): DbBinding | undefined {
  return dbBindings.get(db as unknown as object);
}

/**
 * Ask a pool to have `connections` open before a burst of parallel work the
 * caller knows is coming (see `createConnectionPrewarmer`). Await it before
 * the caller's next query. A no-op for a transaction handle, whose work runs
 * on its one connection, and for a handle `createDb` did not build. Never
 * rejects.
 */
export function prewarmDatabaseConnections(db: Database, connections: number): Promise<void> {
  try {
    return (
      dbBindings.get(db as unknown as object)?.prewarmConnections?.(connections) ?? prewarmSettled
    );
  } catch {
    return prewarmSettled;
  }
}

/**
 * RLS posture for the connection Opengeni's query layer runs over (Step I, §7.7).
 *
 * - `"force"` (DEFAULT — today's standalone behavior, byte-for-byte): Opengeni
 *   connects as a NON-OWNER role (`opengeni_app`) and every table carries
 *   `FORCE ROW LEVEL SECURITY`, so the workspace/account GUCs set by
 *   `setRlsContext` are the ONLY thing that admits rows — even the table owner
 *   is subject to RLS. This is the Fork-A isolation guarantee.
 * - `"scoped"` (embedded Fork-B opt-in): the host runs Opengeni's queries over a
 *   role that OWNS the dedicated schema (RLS need not be forced for that role),
 *   relying on the host's own tenant boundary. Opengeni STILL emits the
 *   `set_config('opengeni.account_id'/'workspace_id', …)` GUCs defensively on
 *   every scoped query, so the application query path is byte-identical between
 *   the two strategies and the app code is RLS-mode-agnostic. The strategy is a
 *   declared posture (consumed by `provisionRoles` and as a documented
 *   invariant), NOT a query-path branch — there is deliberately no `if
 *   (strategy === …)` anywhere in the helpers below. Picking `"scoped"` does not
 *   relax any GUC; it only changes which DB role the host provisions/connects as
 *   and asserts that the host accepts owning the isolation boundary.
 */
export type RlsStrategy = "force" | "scoped";

/**
 * Resolve a host-IdP/Better-Auth user *identifier* by email. Injected via
 * `createDb({ userLookup })` (Step I). UNSET → today's raw parameterized select
 * against Better Auth's `auth_users` table (see `getManagedUserByEmail`), which
 * relies on the postgres-js array-shaped `db.execute` result. An embedded host
 * whose identity lives elsewhere (a different IdP table, a different driver, or
 * a non-`auth_users` user store) injects this closure so Opengeni never touches
 * `auth_users` directly. Returns the user id, or null when no such user exists.
 */
export type UserLookup = (db: Database, email: string) => Promise<string | null>;

/** Jittered reconnect delay in seconds after `retries` consecutive connection failures. */
export function databaseReconnectBackoffSeconds(retries: number): number {
  return (0.5 + Math.random() / 2) * Math.min(3 ** retries / 100, 2);
}
