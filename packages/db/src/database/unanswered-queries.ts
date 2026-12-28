import type net from "node:net";
import postgres from "postgres";
import { plainApplicationName } from "../application-name";
import { openDatabaseSocket, type DatabaseConnectEndpoint } from "../boot-connect";

/**
 * Counts queries whose database connection went silent, without touching them.
 *
 * A connection can die without either side hearing of it (a dropped flow, a
 * frozen proxy). Its query then waits, and its pool slot stays taken, until TCP
 * gives up. The caller can't tell that from a slow query, but PostgreSQL can:
 * after about 30 seconds without an answer, one short-lived connection of its
 * own asks whether that backend still runs something.
 */

/**
 * - `still_running`: PostgreSQL still works on it, so it is only slow.
 * - `gone`: PostgreSQL has nothing running for it, so no answer will come.
 * - `unknown`: PostgreSQL could not be asked, or its reply doesn't tell.
 */
export type UnansweredQueryOutcome = "still_running" | "gone" | "unknown";

/**
 * - `pooler`: a connection pooler stands between, or prepared statements are
 *   off, which is how a pool is told about one. Backend ids mean nothing there.
 * - `driver`: the installed postgres.js lacks our patch.
 * - `unconfirmed`: no check has got an answer yet, so there may be a pooler.
 *   Counting starts once one has reached PostgreSQL directly.
 */
export type UnansweredQueryStop = "pooler" | "driver" | "unconfirmed";

export type UnansweredQueryListener = {
  /** At most once per query and outcome. */
  counted: (outcome: UnansweredQueryOutcome) => void;
  /**
   * Nothing is counted for this database URL: for good, or while
   * `unconfirmed`. Once per reason, URL and process. Unset → a console line.
   */
  stopped?: (reason: UnansweredQueryStop) => void;
};

/** Written out: the published postgres.js types lack `unanswered`. */
type Waiting = {
  connection: number;
  received: number;
  pid: number;
  ageMs: number;
  host: string | undefined;
  address: string | undefined;
  port: number | undefined;
};

/** What the monitor needs of a pool. */
export type WatchedPool = {
  databaseUrl: string;
  serviceName: string;
  client: {
    unanswered?: () => Waiting[];
    options: { path?: unknown };
  };
  preparedStatements: boolean;
  /** Asked for the password of a check when it isn't the URL's. */
  password?: ((login: object) => string | Promise<string>) | undefined;
  listener: UnansweredQueryListener;
};

export type UnansweredQueryTimings = {
  /** How often waiting connections are looked at. */
  sweepMs: number;
  /** How long a query waits before PostgreSQL is asked about it. */
  dueMs: number;
  /** The shortest time between two checks; it doubles while they fail. */
  checkIntervalMs: number;
  maxCheckIntervalMs: number;
  /** The longest time until a query that was asked about is asked about again. */
  maxRepeatMs: number;
  /** Everything a check does: connect, log in and ask. */
  checkTimeoutMs: number;
  /** How long a check waits for its connection to close before it is held. */
  closeTimeoutMs: number;
};

export const UNANSWERED_QUERY_TIMINGS: UnansweredQueryTimings = {
  sweepMs: 5_000,
  dueMs: 30_000,
  checkIntervalMs: 30_000,
  maxCheckIntervalMs: 300_000,
  maxRepeatMs: 900_000,
  checkTimeoutMs: 5_000,
  closeTimeoutMs: 1_000,
};

/** A backend this much younger than our connection to it is another one with its id. */
const REUSED_PID_SLACK_MS = 5_000;

type Watched = {
  /** The query is still the same one as long as nothing arrived. */
  received: number;
  askAt: number;
  repeatMs: number;
  counted: Set<UnansweredQueryOutcome>;
  /**
   * Found gone: sweeps left until it counts, if still nothing arrives. The next
   * sweep can follow the check at once, so it takes the second one.
   */
  goneIn?: number;
};

type Pool = WatchedPool & { waiting: Map<number, Watched> };
type Due = { pool: Pool; now: Waiting; entry: Watched };

const noop = () => undefined;

function defaultStopped(reason: UnansweredQueryStop) {
  console.warn(`[database] ${unansweredQueryStopMessage(reason)}`);
}

export function unansweredQueryStopMessage(reason: UnansweredQueryStop): string {
  return {
    pooler:
      "Unanswered database queries are not checked: connections go through a pooler, or prepared statements are off",
    driver:
      "Unanswered database queries are not checked: the installed postgres driver lacks Opengeni's patch",
    unconfirmed:
      "Unanswered database queries are not counted yet: PostgreSQL did not answer the check, so a pooler can't be ruled out",
  }[reason];
}

/** One monitor per process: every pool shares its timer and its one connection. */
export function createUnansweredQueryMonitor(
  timings: UnansweredQueryTimings = UNANSWERED_QUERY_TIMINGS,
  dependencies: { ask?: typeof askDatabase; now?: () => number; random?: () => number } = {},
) {
  const ask = dependencies.ask ?? askDatabase;
  const now = dependencies.now ?? (() => performance.now());
  const random = dependencies.random ?? Math.random;
  const pools = new Set<Pool>();
  /** URLs found to lead to a pooler. */
  const pooled = new Set<string>();
  /** URLs a check found to lead straight to PostgreSQL. */
  const direct = new Set<string>();
  const announced = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let running:
    | {
        databaseUrl: string;
        abort: AbortController;
        /** The check is over, but its connection isn't: whether it still is open. */
        held?: () => boolean;
      }
    | undefined;
  let nextCheckAt = -Infinity;
  let failures = 0;

  function stop(
    databaseUrl: string,
    listener: UnansweredQueryListener,
    reason: UnansweredQueryStop,
  ) {
    const key = `${reason} ${databaseUrl}`;
    if (announced.has(key)) return;
    announced.add(key);
    report(() => (listener.stopped ?? defaultStopped)(reason));
  }

  function count(pool: Pool, entry: Watched, outcome: UnansweredQueryOutcome) {
    if (entry.counted.has(outcome)) return;
    entry.counted.add(outcome);
    report(() => pool.listener.counted(outcome));
  }

  function unwatch(pool: Pool) {
    pools.delete(pool);
    if (pools.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
    if (running && ![...pools].some((other) => other.databaseUrl === running?.databaseUrl)) {
      running.abort.abort();
      if (running.held) running = undefined;
    }
  }

  /** Follow the pool's waiting connections; returns those to ask about now. */
  function look(pool: Pool, at: number): Due[] {
    const due: Due[] = [];
    const waiting = new Map<number, Watched>();
    for (const connection of pool.client.unanswered!()) {
      let entry = pool.waiting.get(connection.connection);
      if (entry?.received !== connection.received) {
        entry = {
          received: connection.received,
          askAt: at + timings.dueMs,
          repeatMs: timings.dueMs,
          counted: new Set(),
        };
      }
      waiting.set(connection.connection, entry);
      if (entry.goneIn !== undefined) {
        entry.goneIn -= 1;
        if (entry.goneIn <= 0) count(pool, entry, "gone");
      } else if (at >= entry.askAt) due.push({ pool, now: connection, entry });
    }
    pool.waiting = waiting;
    return due;
  }

  function sweep() {
    const at = now();
    const due = [...pools].flatMap((pool) => look(pool, at));
    if (running?.held && !running.held()) running = undefined;
    if ((running && !running.held) || at < nextCheckAt || due.length === 0) return;
    // Another connection could add to those the server hasn't let go of.
    if (running) return conclude(due, undefined);
    // One server per check: the one whose query waited longest for its turn.
    const server = ({ pool, now: { address, port } }: Due) =>
      `${address ?? ""} ${port ?? ""} ${pool.databaseUrl}`;
    const first = due.reduce((a, b) => (b.entry.askAt < a.entry.askAt ? b : a));
    void check(due.filter((one) => server(one) === server(first)));
  }

  async function check(due: Due[]) {
    const [{ pool, now: connection }] = due as [Due];
    const { databaseUrl } = pool;
    const abort = new AbortController();
    let held: (() => boolean) | undefined;
    running = { databaseUrl, abort };
    let backends: Awaited<ReturnType<typeof askDatabase>> | undefined;
    try {
      backends = await ask(pool, connection, [...new Set(due.map((one) => one.now.pid))], {
        signal: abort.signal,
        timeoutMs: timings.checkTimeoutMs,
        closeTimeoutMs: timings.closeTimeoutMs,
        hold: (open) => (held = open),
      });
    } catch {
      // Counted below: PostgreSQL could not be asked.
    }
    running = held && !abort.signal.aborted ? { databaseUrl, abort, held } : undefined;
    if (backends === "pooler") {
      pooled.add(databaseUrl);
      stop(databaseUrl, pool.listener, "pooler");
      for (const other of pools) if (other.databaseUrl === databaseUrl) unwatch(other);
    }
    if (backends instanceof Map) direct.add(databaseUrl);
    conclude(due, backends === "pooler" ? new Map() : backends);
  }

  /** Count what a check found; without `backends` PostgreSQL couldn't be asked. */
  function conclude(due: Due[], backends: Map<number, Backend> | undefined) {
    const at = now();
    failures = backends ? 0 : failures + 1;
    const pause = Math.min(timings.checkIntervalMs * 2 ** failures, timings.maxCheckIntervalMs);
    // Servers that lost the database together must not all come back together.
    nextCheckAt = at + pause * (1 + random() / 4);
    for (const one of due) {
      if (!pools.has(one.pool)) continue;
      const { entry } = one;
      // Answered meanwhile: the reply is about a query that is over.
      const unchanged = one.pool.client.unanswered!().some(
        (other) => other.connection === one.now.connection && other.received === entry.received,
      );
      if (!unchanged) continue;
      const outcome = backends
        ? unansweredQueryOutcome(one.now.ageMs, backends.get(one.now.pid))
        : "unknown";
      entry.askAt = at + entry.repeatMs;
      entry.repeatMs = Math.min(entry.repeatMs * 2, timings.maxRepeatMs);
      // PostgreSQL may have finished just now, with the answer still on its way.
      if (outcome === "gone") entry.goneIn = 2;
      // A busy pooler lets a check wait just like a database that is gone.
      else if (!direct.has(one.pool.databaseUrl)) {
        stop(one.pool.databaseUrl, one.pool.listener, "unconfirmed");
      } else count(one.pool, entry, outcome);
    }
  }

  return {
    /** Watch a pool until the returned function is called. */
    watch(watched: WatchedPool): () => void {
      const { databaseUrl, listener } = watched;
      if (typeof watched.client.unanswered !== "function") {
        stop(databaseUrl, listener, "driver");
        return noop;
      }
      if (!watched.preparedStatements || pooled.has(databaseUrl)) {
        stop(databaseUrl, listener, "pooler");
        return noop;
      }
      const pool: Pool = { ...watched, waiting: new Map() };
      pools.add(pool);
      timer ??= setInterval(() => report(sweep), timings.sweepMs);
      timer.unref?.();
      return () => unwatch(pool);
    },
    /** Look now instead of at the next sweep. */
    sweep,
    state: () => ({
      pools: pools.size,
      timer: timer !== undefined,
      checking: running !== undefined,
    }),
  };
}

/** Diagnostics must not replace database results or stop the process. */
function report(run: () => void) {
  try {
    run();
  } catch {
    // Not worth a caller's query.
  }
}

export const unansweredQueryMonitor = createUnansweredQueryMonitor();

type Backend = { state: string | null; waitEvent: string | null; ageMs: number | null };

/** What PostgreSQL's view of a backend says about the query we wait for on it. */
export function unansweredQueryOutcome(
  connectionAgeMs: number,
  backend: Backend | undefined,
): UnansweredQueryOutcome {
  if (!backend) return "gone";
  // Another role's backend, or a server that doesn't track activity.
  if (backend.state === null || backend.state === "disabled" || backend.ageMs === null) {
    return "unknown";
  }
  if (backend.ageMs < connectionAgeMs - REUSED_PID_SLACK_MS) return "gone";
  if (backend.state !== "active") return "gone";
  // Between the steps of one statement it waits for us, and we for it.
  if (backend.waitEvent === "ClientRead") return "gone";
  // It is sending: slowly, or into the void.
  if (backend.waitEvent === "ClientWrite") return "unknown";
  return "still_running";
}

/**
 * Asks PostgreSQL what these backends do, over a connection of its own to the
 * server the silent connection goes to. Rejects when it can't be asked.
 *
 * PostgreSQL doesn't notice that a connection was dropped while its login is
 * stuck, so dropping it would leave a backend behind with every check. If it
 * isn't closed when this settles, `hold` gets a way to see whether it still is
 * open, and the caller waits for that. Aborting drops it.
 */
export async function askDatabase(
  pool: Pick<WatchedPool, "databaseUrl" | "serviceName" | "client" | "password">,
  connection: Pick<Waiting, "host" | "address" | "port">,
  pids: number[],
  limits: {
    signal: AbortSignal;
    timeoutMs: number;
    closeTimeoutMs: number;
    hold: (open: () => boolean) => void;
  },
): Promise<Map<number, Backend> | "pooler"> {
  const { path } = pool.client.options;
  const { address, port, host } = connection;
  const endpoint: DatabaseConnectEndpoint | undefined =
    address && port
      ? { kind: "tcp", host: address, port }
      : typeof path === "string" && path
        ? { kind: "path", path }
        : undefined;
  if (!endpoint) throw new Error("The connection has no address");
  let socket: net.Socket | undefined;
  const client = postgres(pool.databaseUrl, {
    max: 1,
    prepare: false,
    fetch_types: false,
    // The time limit is below; the driver's would drop the connection.
    connect_timeout: 0,
    onnotice: noop,
    // As lists: the driver would split a string at the colons of an IPv6 address.
    ...(endpoint.kind === "tcp" ? { host: [host ?? endpoint.host], port: [endpoint.port] } : {}),
    ...(pool.password ? { pass: pool.password } : {}),
    connection: { application_name: plainApplicationName(pool.serviceName, "query-check") },
    // The driver connects again on its own when a login ends early; a check
    // gets one connection, so it fails instead.
    socket: () => {
      if (socket) throw new Error("The check's connection ended");
      socket = openDatabaseSocket(endpoint);
      // The driver does this only after the TLS handshake. A connection held
      // before that would never notice that its server has vanished.
      socket.setKeepAlive(true, 60_000);
      // postgres.js reads these for TLS SNI and error messages.
      if (endpoint.kind === "tcp") {
        Object.assign(socket, { host: host ?? endpoint.host, port: endpoint.port });
      }
      return socket;
    },
  } as unknown as postgres.Options<{}>);

  const answer = async (): Promise<Map<number, Backend> | "pooler"> => {
    // A pooler hands out process ids of its own, so the one it gave at login
    // isn't the backend's. Nothing else is sent before that is ruled out.
    const login = await client<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const own = login.state.pid;
    if (!own || login[0]?.pid !== own) return "pooler";
    // If the network fails right now, the server must notice by itself.
    await client`select set_config('statement_timeout', ${String(limits.timeoutMs)}, false),
      set_config('tcp_keepalives_idle', '10', false),
      set_config('tcp_keepalives_interval', '5', false),
      set_config('tcp_keepalives_count', '3', false),
      set_config('tcp_user_timeout', '30000', false)`;
    const rows = await client<(Backend & { pid: number; own: number })[]>`
      select pid, pg_backend_pid() as own, state, wait_event as "waitEvent",
        (extract(epoch from clock_timestamp() - backend_start) * 1000)::float8 as "ageMs"
      from pg_catalog.pg_stat_activity
      where pid = any(string_to_array(${[own, ...pids].join(",")}, ',')::int4[])`;
    const self = rows.find((row) => row.pid === own);
    if (!self || self.own !== own) return "pooler";
    return new Map(
      rows.map(({ pid, state, waitEvent, ageMs }) => [pid, { state, waitEvent, ageMs }]),
    );
  };

  let deadline: ReturnType<typeof setTimeout> | undefined;
  let answered = false;
  const aborted = new Promise<never>((_, reject) => {
    const drop = () => {
      reject(new Error("The pool closed"));
      client.end({ timeout: 0 }).catch(noop);
      socket?.destroy();
    };
    if (limits.signal.aborted) drop();
    else limits.signal.addEventListener("abort", drop, { once: true });
  });
  aborted.catch(noop);
  try {
    const result = answer().finally(() => (answered = true));
    result.catch(noop);
    return await Promise.race([
      result,
      aborted,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("The check took too long")), limits.timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    // With a login or an answer outstanding, the driver says goodbye after it.
    // The driver drops our listeners, so the socket itself says if it got through.
    const connected = socket !== undefined && !socket.connecting;
    client.end(answered || !connected ? { timeout: 0 } : undefined).catch(noop);
    if (!connected) socket?.destroy();
    const open = () => socket !== undefined && !socket.destroyed;
    for (const end = Date.now() + limits.closeTimeoutMs; open() && Date.now() < end;) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (open()) limits.hold(open);
  }
}
