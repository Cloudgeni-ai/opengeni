import { describe, expect, test } from "bun:test";
import {
  createUnansweredQueryMonitor,
  unansweredQueryOutcome,
  UNANSWERED_QUERY_TIMINGS,
  type askDatabase,
  type UnansweredQueryListener,
  type WatchedPool,
} from "../src/database/unanswered-queries";

// When the monitor asks, whom, and what it counts. The questions themselves
// run against a real server in unanswered-queries-postgres.test.ts.

type Ask = typeof askDatabase;
type Answer = Awaited<ReturnType<Ask>>;
type Waiting = ReturnType<NonNullable<WatchedPool["client"]["unanswered"]>>[number];

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const running = { state: "active", waitEvent: "PgSleep", ageMs: 100 * MINUTE };
const idle = { state: "idle", waitEvent: "ClientRead", ageMs: 100 * MINUTE };

const waitingOn = (connection: number, over: Partial<Waiting> = {}): Waiting => ({
  connection,
  received: 1,
  pid: 100 + connection,
  ageMs: 100 * MINUTE,
  host: "db.example",
  address: "192.0.2.1",
  port: 5432,
  ...over,
});

function harness() {
  let clock = 0;
  const asked: {
    at: number;
    pids: number[];
    signal: AbortSignal;
    hold: (open: () => boolean) => void;
  }[] = [];
  let reply: (pids: number[]) => Answer | Promise<Answer> = (pids) =>
    new Map(pids.map((pid) => [pid, running]));
  const monitor = createUnansweredQueryMonitor(UNANSWERED_QUERY_TIMINGS, {
    now: () => clock,
    random: () => 0,
    ask: async (_pool, _connection, pids, { signal, hold }) => {
      asked.push({ at: clock, pids, signal, hold });
      return await reply(pids);
    },
  });
  return {
    monitor,
    asked,
    replyWith: (next: typeof reply) => void (reply = next),
    /** Let time pass in the monitor's own steps, each check settling at once. */
    async pass(ms: number) {
      for (const end = clock + ms; clock < end;) {
        clock += UNANSWERED_QUERY_TIMINGS.sweepMs;
        monitor.sweep();
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      }
    },
    /** A check that finds PostgreSQL itself at the pool's URL. */
    async confirm(watched: { waiting: Waiting[]; counted: string[] }) {
      watched.waiting = [waitingOn(99)];
      await this.pass(35 * SECOND);
      expect(watched.counted).toEqual(["still_running"]);
      watched.waiting = [];
      await this.pass(30 * SECOND);
      watched.counted.length = asked.length = 0;
    },
    pool(over: Partial<WatchedPool> = {}) {
      const counted: string[] = [];
      const stopped: string[] = [];
      const pool = {
        counted,
        stopped,
        waiting: [] as Waiting[],
        close: () => {},
      };
      const listener: UnansweredQueryListener = {
        counted: (outcome) => counted.push(outcome),
        stopped: (reason) => stopped.push(reason),
      };
      pool.close = monitor.watch({
        databaseUrl: "postgres://db.example/app",
        serviceName: "test",
        client: { unanswered: () => pool.waiting, options: {} },
        preparedStatements: true,
        listener,
        ...over,
      });
      return pool;
    },
  };
}

describe("when PostgreSQL is asked", () => {
  test("only about a query that waited 30 seconds", async () => {
    const { pool, pass, asked } = harness();
    const { counted, waiting } = pool();
    await pass(10 * MINUTE);
    expect(asked).toEqual([]);

    waiting.push(waitingOn(1));
    await pass(30 * SECOND);
    expect(asked).toEqual([]);
    await pass(5 * SECOND);
    expect(asked.map(({ pids }) => pids)).toEqual([[101]]);
    expect(counted).toEqual(["still_running"]);
  });

  test("a connection that keeps receiving is never asked about", async () => {
    const { pool, pass, asked } = harness();
    const watched = pool();
    for (let received = 0; received < 100; received += 1) {
      watched.waiting = [waitingOn(1, { received })];
      await pass(20 * SECOND);
    }
    expect(asked).toEqual([]);
  });

  test("less often the longer one query waits, and once for all pools of a server", async () => {
    const { pool, pass, asked } = harness();
    pool().waiting.push(waitingOn(1), waitingOn(2));
    pool().waiting.push(waitingOn(3));
    await pass(60 * MINUTE);
    expect(asked[0]!.pids).toEqual([101, 102, 103]);
    const gaps = asked.slice(1).map(({ at }, index) => (at - asked[index]!.at) / MINUTE);
    expect(gaps).toEqual([0.5, 1, 2, 4, 8, 15, 15]);
  });

  test("one server at a time, the longest waiting first", async () => {
    const { pool, pass, asked } = harness();
    pool().waiting.push(waitingOn(1), waitingOn(2, { address: "192.0.2.2" }));
    pool({ databaseUrl: "postgres://db.example/other" }).waiting.push(waitingOn(3));
    await pass(100 * SECOND);
    expect(asked.map(({ pids }) => pids)).toEqual([[101], [102], [103]]);
    const gaps = asked.slice(1).map(({ at }, index) => at - asked[index]!.at);
    expect(gaps).toEqual([30 * SECOND, 30 * SECOND]);
  });

  test("never twice at once, however long the answer takes", async () => {
    const { pool, pass, asked, replyWith } = harness();
    replyWith(() => new Promise<Answer>(() => {}));
    pool().waiting.push(waitingOn(1));
    pool({ databaseUrl: "postgres://db.example/other" }).waiting.push(waitingOn(2));
    await pass(60 * MINUTE);
    expect(asked).toHaveLength(1);
  });

  test("not again before the last check's connection has closed", async () => {
    const started = harness();
    const { monitor, pool, pass, asked, replyWith } = started;
    const [first, second] = [pool(), pool({ databaseUrl: "postgres://db.example/other" })];
    await started.confirm(first);
    await started.confirm(second);
    let open = true;
    replyWith(() => {
      asked.at(-1)!.hold(() => open);
      return Promise.reject(new Error("The check took too long"));
    });
    first.waiting.push(waitingOn(1));
    await pass(35 * SECOND);
    second.waiting.push(waitingOn(2));
    await pass(60 * MINUTE);
    expect(asked).toHaveLength(1);
    expect([first.counted, second.counted]).toEqual([["unknown"], ["unknown"]]);

    open = false;
    replyWith((pids) => new Map(pids.map((pid) => [pid, running])));
    await pass(60 * MINUTE);
    expect(asked.length).toBeGreaterThan(1);
    expect(first.counted).toEqual(["unknown", "still_running"]);
    expect(monitor.state().checking).toBe(false);
  });

  test("a connection still open is dropped with the last pool of its database", async () => {
    const { monitor, pool, pass, asked, replyWith } = harness();
    replyWith(() => {
      asked.at(-1)!.hold(() => true);
      return Promise.reject(new Error("The check took too long"));
    });
    const [watched] = [pool(), pool({ databaseUrl: "postgres://db.example/other" })];
    watched.waiting.push(waitingOn(1));
    await pass(35 * SECOND);
    expect(monitor.state().checking).toBe(true);
    watched.close();
    expect(asked[0]!.signal.aborted).toBe(true);
    expect(monitor.state()).toMatchObject({ pools: 1, checking: false });
  });

  test("at most every five minutes while asking fails, and as before once it works", async () => {
    const started = harness();
    const { pool, pass, asked, replyWith } = started;
    const watched = pool();
    await started.confirm(watched);
    replyWith(() => Promise.reject(new Error("refused")));
    // A new query every time, so that only the failures space the checks.
    let received = 0;
    const busy = async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 40 * SECOND) {
        watched.waiting = [waitingOn(1, { received: (received += 1) })];
        await pass(40 * SECOND);
      }
    };
    await busy(60 * MINUTE);
    const gaps = asked.slice(1).map(({ at }, index) => at - asked[index]!.at);
    expect(gaps.length).toBeGreaterThan(10);
    expect(gaps[0]).toBeGreaterThanOrEqual(60 * SECOND);
    expect(Math.min(...gaps.slice(4))).toBeGreaterThanOrEqual(300 * SECOND);
    expect(new Set(watched.counted)).toEqual(new Set(["unknown"]));

    replyWith((pids) => new Map(pids.map((pid) => [pid, running])));
    await busy(6 * MINUTE);
    const before = asked.length;
    await busy(4 * MINUTE);
    expect(asked.length - before).toBe(6);
  });
});

describe("what is counted", () => {
  test("a query found gone, once it stayed silent for two more looks", async () => {
    const { pool, pass, replyWith } = harness();
    replyWith((pids) => new Map(pids.map((pid) => [pid, idle])));
    const { counted, waiting } = pool();
    waiting.push(waitingOn(1), waitingOn(2));
    await pass(35 * SECOND);
    expect(counted).toEqual([]);
    // The second one's answer was on its way.
    waiting[1] = waitingOn(2, { received: 2 });
    await pass(5 * SECOND);
    expect(counted).toEqual([]);
    await pass(5 * SECOND);
    expect(counted).toEqual(["gone"]);
    await pass(20 * SECOND);
    expect(counted).toEqual(["gone"]);
  });

  test("nothing when the answer or the pool's end came during the check", async () => {
    const { pool, pass, replyWith } = harness();
    const [answered, closed] = [pool(), pool()];
    answered.waiting.push(waitingOn(1));
    closed.waiting.push(waitingOn(2));
    // "Still running" counts at once, "gone" only two looks later.
    replyWith((pids) => {
      answered.waiting = [waitingOn(1, { received: 2 })];
      closed.close();
      return new Map(pids.map((pid) => [pid, running]));
    });
    await pass(35 * SECOND);
    expect([answered.counted, closed.counted]).toEqual([[], []]);
  });

  test("each query once per outcome, also when its connection dies later", async () => {
    const { pool, pass, replyWith } = harness();
    const { counted, waiting } = pool();
    waiting.push(waitingOn(1));
    await pass(10 * MINUTE);
    expect(counted).toEqual(["still_running"]);
    replyWith(() => new Map());
    await pass(60 * MINUTE);
    expect(counted).toEqual(["still_running", "gone"]);
    // The next query on the same connection.
    waiting[0] = waitingOn(1, { received: 2 });
    await pass(2 * MINUTE);
    expect(counted).toEqual(["still_running", "gone", "gone"]);
  });

  test("a listener that throws stops nothing", async () => {
    const { pool, pass, asked } = harness();
    const watched = pool({
      listener: {
        counted() {
          throw new Error("no metrics");
        },
      },
    });
    watched.waiting.push(waitingOn(1), waitingOn(2));
    await pass(5 * MINUTE);
    expect(asked.length).toBeGreaterThan(1);
  });
});

describe("when it stops", () => {
  test("until a check has reached PostgreSQL itself: nothing counts, said once", async () => {
    const { pool, pass, asked, replyWith } = harness();
    replyWith(() => Promise.reject(new Error("The check took too long")));
    const [first, second] = [pool(), pool()];
    first.waiting.push(waitingOn(1));
    second.waiting.push(waitingOn(2));
    await pass(30 * MINUTE);
    expect(asked.length).toBeGreaterThan(2);
    expect([...first.counted, ...second.counted]).toEqual([]);
    expect([...first.stopped, ...second.stopped]).toEqual(["unconfirmed"]);

    replyWith((pids) => new Map(pids.map((pid) => [pid, running])));
    await pass(30 * MINUTE);
    expect([first.counted, second.counted]).toEqual([["still_running"], ["still_running"]]);
    // From here on a check without an answer says something about the database.
    replyWith(() => Promise.reject(new Error("refused")));
    await pass(30 * MINUTE);
    expect(first.counted).toEqual(["still_running", "unknown"]);
    expect([...first.stopped, ...second.stopped]).toEqual(["unconfirmed"]);
  });

  test("behind a pooler: for every pool of that database, said once", async () => {
    const { monitor, pool, pass, asked, replyWith } = harness();
    replyWith(() => "pooler");
    const [first, second] = [pool(), pool()];
    const other = pool({ databaseUrl: "postgres://db.example/other" });
    first.waiting.push(waitingOn(1));
    await pass(10 * MINUTE);
    expect(asked).toHaveLength(1);
    expect([first.counted, first.stopped, second.stopped, other.stopped]).toEqual([
      [],
      ["pooler"],
      [],
      [],
    ]);
    expect(monitor.state()).toMatchObject({ pools: 1 });
    expect(pool().stopped).toEqual([]);
    expect(monitor.state()).toMatchObject({ pools: 1 });
  });

  test("without prepared statements or our driver patch it never starts", () => {
    const { monitor, pool } = harness();
    expect(pool({ preparedStatements: false }).stopped).toEqual(["pooler"]);
    expect(pool({ preparedStatements: false }).stopped).toEqual([]);
    expect(pool({ client: { options: {} } }).stopped).toEqual(["driver"]);
    expect(monitor.state()).toEqual({ pools: 0, timer: false, checking: false });
  });

  test("with the last pool, its timer and running check end", async () => {
    const { monitor, pool, pass, asked, replyWith } = harness();
    expect(monitor.state().timer).toBe(false);
    replyWith(() => new Promise<Answer>(() => {}));
    const [first, second] = [pool(), pool()];
    first.waiting.push(waitingOn(1));
    await pass(35 * SECOND);
    expect(monitor.state()).toEqual({ pools: 2, timer: true, checking: true });
    first.close();
    expect(asked[0]!.signal.aborted).toBe(false);
    second.close();
    expect(asked[0]!.signal.aborted).toBe(true);
    expect(monitor.state()).toMatchObject({ pools: 0, timer: false });
  });
});

test("what a backend's state says about the query we wait for", () => {
  const age = 10 * MINUTE;
  const backend = { state: "active", waitEvent: null, ageMs: age } as const;
  const cases: [string, Parameters<typeof unansweredQueryOutcome>[1], string][] = [
    ["computing", backend, "still_running"],
    ["waiting for a lock", { ...backend, waitEvent: "transactionid" }, "still_running"],
    ["no such backend", undefined, "gone"],
    ["done, waiting for the next query", { ...backend, state: "idle" }, "gone"],
    ["the same in a transaction", { ...backend, state: "idle in transaction" }, "gone"],
    ["after an error", { ...backend, state: "idle in transaction (aborted)" }, "gone"],
    ["waiting for us within a statement", { ...backend, waitEvent: "ClientRead" }, "gone"],
    ["sending", { ...backend, waitEvent: "ClientWrite" }, "unknown"],
    ["another connection with its id", { ...backend, ageMs: age - MINUTE }, "gone"],
    ["a clock a little off", { ...backend, ageMs: age - SECOND }, "still_running"],
    ["another role's", { state: null, waitEvent: null, ageMs: null }, "unknown"],
    ["activity not tracked", { ...backend, state: "disabled" }, "unknown"],
  ];
  for (const [name, seen, outcome] of cases) {
    expect([name, unansweredQueryOutcome(age, seen)]).toEqual([name, outcome]);
  }
});
