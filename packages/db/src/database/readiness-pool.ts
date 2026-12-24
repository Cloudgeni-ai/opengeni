import { sql } from "drizzle-orm";
import { withDatabaseQueryCancellation, type Database, type DbClient } from "./client";

/**
 * The shortest time between two replacements of a readiness connection. It
 * doubles, up to the maximum, until the checks that got stuck pass: a slow
 * database gets fewer new connections, and a long inspection more time to end.
 */
export const READINESS_RECONNECT_MIN_INTERVAL_MS = 30_000;
export const READINESS_RECONNECT_MAX_INTERVAL_MS = 300_000;

/**
 * The shortest time between two questions to the shared pool; it doubles each
 * time. A question can end up on a silent connection and hold it, so there must
 * be few of them. Closing idle connections doesn't free slots whose peer is silent.
 */
export const READINESS_SHARED_ASK_MIN_INTERVAL_MS = 8_000;

type ReadinessCheck = () => Promise<void>;

/**
 * A readiness connection that is replaced when it stops answering.
 *
 * A probe's timeout cannot settle a query on a connection whose peer went
 * silent (a dropped flow, a frozen proxy), so every later probe would wait on
 * that query until TCP gives up, or forever if the peer still acknowledges.
 */
export type ReadinessPool = {
  /**
   * A probe over the pool's connection. `build` runs once per connection, so
   * what a check keeps (its outstanding run, its last pass) goes away with it
   * and a late answer never counts for the connection that replaced it.
   */
  check: (build: (db: Database) => ReadinessCheck) => ReadinessCheck;
  /** Whether the database answers at all. */
  ping: ReadinessCheck;
  /** The shared pool just got an answer from the database (see `askShared`). */
  sharedAnswered: () => void;
  close: () => Promise<void>;
};

type Generation = {
  client: DbClient;
  abandoned: AbortController;
  /** Outstanding runs: when each started, and which check it is. */
  running: Map<Promise<void>, { startedAt: number; check: object }>;
};

/** Whether the shared pool still works, open until something shows it does. */
type SharedDoubt = {
  cleared: Promise<void>;
  clear: () => void;
  nextAskAt: number;
  interval: number;
};

/**
 * `open` returns a one-connection pool that this one owns and closes.
 * `probeTimeoutMs` is the timeout of the probes that call the checks: a run
 * outstanding for that long has failed a probe. The probe after it replaces
 * the connection, so an inspection that ends between probes keeps its result.
 *
 * With `askShared`, one query on the pool that serves requests, a connection
 * that went silent also puts that pool in doubt: its connections may have died
 * the same way, and requests would hang on them. Checks then pass only once it
 * answered, whether that query or any other (`sharedAnswered`), or once the
 * silent connection's own checks end, answered or failed: it is kept until then
 * so that a busy pool does not keep readiness failing for longer than it would.
 */
export function createReadinessPool(
  open: () => DbClient,
  options: {
    probeTimeoutMs: number;
    askShared?: () => Promise<unknown>;
    now?: () => number;
  },
): ReadinessPool {
  const now = options.now ?? (() => performance.now());
  let current: Generation | undefined;
  let replacedAt: number | undefined;
  let replacementsSincePass = 0;
  /** Checks that were outstanding at a replacement and have not passed since. */
  const unproven = new Set<object>();
  let closed = false;
  let doubt: SharedDoubt | undefined;
  const retiring = new Set<Generation>();

  const sharedAnswered = () => {
    doubt?.clear();
    doubt = undefined;
  };

  /** The doubt this replacement raised, unless there already is one. */
  const doubtShared = (at: number) => {
    if (!options.askShared || doubt) return undefined;
    let clear!: () => void;
    const cleared = new Promise<void>((resolve) => (clear = resolve));
    doubt = {
      cleared,
      clear,
      nextAskAt: at,
      interval: READINESS_SHARED_ASK_MIN_INTERVAL_MS,
    };
    return doubt;
  };

  /** Wait as long as a probe does for the shared pool to answer, if in doubt. */
  const confirmShared = async () => {
    if (!doubt) return;
    const { cleared } = doubt;
    const at = now();
    if (at >= doubt.nextAskAt) {
      doubt.nextAskAt = at + doubt.interval;
      doubt.interval *= 2;
      options.askShared!().then(sharedAnswered, () => undefined);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cleared,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("The shared database pool did not answer")),
            options.probeTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const terminate = async ({ client }: Generation) => {
    await (client.terminate ?? client.close)().catch(() => undefined);
  };

  /**
   * Cancel what the database still runs for it, then drop its connection, or
   * keep it for as long as the doubt it `raised` lasts.
   */
  const retire = async (generation: Generation, raised: SharedDoubt | undefined) => {
    retiring.add(generation);
    const settled = Promise.allSettled(generation.running.keys()).then(() => {
      if (raised && doubt === raised && !closed) sharedAnswered();
    });
    generation.abandoned.abort(new Error("The readiness connection stopped answering"));
    // Closing first could overtake the cancel and leave the statement running.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      settled,
      new Promise((resolve) => (timer = setTimeout(resolve, options.probeTimeoutMs))),
    ]);
    clearTimeout(timer);
    await raised?.cleared;
    await terminate(generation);
    retiring.delete(generation);
  };

  const replaceable = (generation: Generation, at: number) => {
    const stuck = [...generation.running.values()].some(
      ({ startedAt }) => at - startedAt >= options.probeTimeoutMs,
    );
    if (!stuck) return false;
    if (replacedAt === undefined) return true;
    const interval = Math.min(
      READINESS_RECONNECT_MIN_INTERVAL_MS * 2 ** Math.max(0, replacementsSincePass - 1),
      READINESS_RECONNECT_MAX_INTERVAL_MS,
    );
    return at - replacedAt >= interval;
  };

  const generationAt = (at: number): Generation => {
    if (current && replaceable(current, at)) {
      const stuck = current;
      current = undefined;
      replacedAt = at;
      replacementsSincePass += 1;
      for (const run of stuck.running.values()) unproven.add(run.check);
      void retire(stuck, doubtShared(at));
    }
    return (current ??= {
      client: open(),
      abandoned: new AbortController(),
      running: new Map(),
    });
  };

  const check: ReadinessPool["check"] = (build) => {
    const checks = new WeakMap<Generation, { run: ReadinessCheck; inFlight?: Promise<void> }>();
    return async () => {
      if (closed) throw new Error("The readiness pool is closed");
      const at = now();
      const generation = generationAt(at);
      let own = checks.get(generation);
      if (!own) {
        own = { run: build(generation.client.db) };
        checks.set(generation, own);
      }
      if (own.inFlight) {
        await own.inFlight;
        return await confirmShared();
      }
      const running = withDatabaseQueryCancellation(
        generation.client.db,
        generation.abandoned.signal,
        own.run,
      );
      own.inFlight = running;
      generation.running.set(running, { startedAt: at, check: checks });
      try {
        await running;
        // A quick check that passes must not shorten the time a slow one gets.
        if (current === generation) {
          unproven.delete(checks);
          if (unproven.size === 0) replacementsSincePass = 0;
        }
      } finally {
        generation.running.delete(running);
        delete own.inFlight;
      }
      await confirmShared();
    };
  };

  return {
    check,
    ping: check((db) => async () => {
      await db.execute(sql`select 1`);
    }),
    sharedAnswered,
    // Nothing of a probe is worth waiting for at shutdown.
    close: async () => {
      closed = true;
      const generations = [...retiring, ...(current ? [current] : [])];
      current = undefined;
      await Promise.all(generations.map(terminate));
    },
  };
}
