// opengeni:test-bounds-tolerate-load: the one time limit is 10 s for a 0.1 s pause
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net, { type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql as statement } from "drizzle-orm";
import esm from "postgres";
import { createDb, dedicatedDatabasePoolFor } from "../src/database";
import {
  askDatabase,
  createUnansweredQueryMonitor,
  unansweredQueryMonitor,
  unansweredQueryOutcome,
  type UnansweredQueryTimings,
} from "../src/database/unanswered-queries";
import { startTestPooler } from "./pooler-fixture";
import {
  createCredentials,
  startDriverProxy,
  type Transport,
} from "./postgres-driver-proxy-fixture";

// Connections that really stop answering, next to queries that are only slow,
// against a real server. Times are the monitor's own, a hundred times shorter.

const require = createRequire(import.meta.url);
const cjs = require(
  join(dirname(require.resolve("postgres")), "../cjs/src/index.js"),
) as typeof esm;

const TIMINGS: UnansweredQueryTimings = {
  sweepMs: 50,
  dueMs: 300,
  checkIntervalMs: 300,
  maxCheckIntervalMs: 1_000,
  maxRepeatMs: 1_000,
  checkTimeoutMs: 1_000,
  closeTimeoutMs: 200,
};

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("unanswered-queries");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(what: string, ready: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await pause(10);
  }
}

const TCP_TABLE = "/proc/net/tcp";

/**
 * Whether the kernel runs a keepalive timer for the connection between these local
 * ports. Both are needed: an old connection elsewhere can still list the first one.
 */
function keepAliveTimer(fromPort: number, toPort: number): boolean {
  const [from, to] = [fromPort, toPort].map(
    (port) => `:${port.toString(16).toUpperCase().padStart(4, "0")}`,
  );
  const row = readFileSync(TCP_TABLE, "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find((columns) => columns[1]?.endsWith(from!) && columns[2]?.endsWith(to!));
  return row?.[5]?.startsWith("02:") ?? false;
}

/** A path to the server on which single connections can go silent. */
async function startNetwork(target: string) {
  const { hostname, port } = new URL(target);
  type Link = { open: boolean; silence(): void; cut(): void };
  const links: Link[] = [];
  const network = {
    links,
    /** What becomes of new connections. */
    accept: "pass" as "pass" | "silence" | "close",
    /** The connection open for longest first. */
    open: () => links.filter((link) => link.open),
    url: "",
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(port), hostname);
    let silent = false;
    const link: Link = {
      open: true,
      // Nothing arrives any more, as when a firewall forgets the flow: the
      // client doesn't even hear that the server closed.
      silence() {
        silent = true;
        client.unpipe();
        upstream.unpipe();
        client.resume();
        upstream.resume();
      },
      cut: () => void client.destroy(),
    };
    links.push(link);
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        if (socket === client) link.open = false;
        if (socket === client || !silent) other.destroy();
      });
    }
    if (network.accept === "close") return void client.destroy();
    client.pipe(upstream).pipe(client);
    if (network.accept === "silence") link.silence();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target);
  url.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  network.url = url.href;
  return network;
}

type Network = Awaited<ReturnType<typeof startNetwork>>;

/** A monitor over its own pools, and what it did. */
function startMonitor() {
  const checks = { started: 0, now: 0, most: 0 };
  const monitor = createUnansweredQueryMonitor(TIMINGS, {
    ask: async (...question) => {
      checks.started += 1;
      checks.most = Math.max(checks.most, (checks.now += 1));
      try {
        return await askDatabase(...question);
      } finally {
        checks.now -= 1;
      }
    },
  });
  const pools: { sql: esm.Sql; unwatch: () => void }[] = [];
  return {
    monitor,
    checks,
    pool(databaseUrl: string, options: esm.Options<{}> = {}) {
      const sql = esm(databaseUrl, { max: 4, onnotice() {}, ...options });
      const counted: string[] = [];
      const stopped: string[] = [];
      const unwatch = monitor.watch({
        databaseUrl,
        serviceName: "unanswered-test",
        client: sql,
        preparedStatements: true,
        listener: {
          counted: (outcome) => counted.push(outcome),
          stopped: (reason) => stopped.push(reason),
        },
      });
      pools.push({ sql, unwatch });
      return { sql, counted, stopped, unwatch };
    },
    async close() {
      for (const { unwatch } of pools) unwatch();
      await Promise.all(pools.map(({ sql }) => sql.end({ timeout: 0 })));
    },
  };
}

async function withNetwork(
  run: (network: Network, started: ReturnType<typeof startMonitor>) => Promise<void>,
  target = shared.adminUrl,
) {
  const network = await startNetwork(target);
  const started = startMonitor();
  try {
    await run(network, started);
  } finally {
    await started.close();
    network.close();
  }
}

/** Let a first check find that PostgreSQL itself is there. */
async function confirm({ sql, counted }: { sql: esm.Sql; counted: string[] }) {
  await sql`select pg_sleep(0.8)`;
  await until("it is counted", () => counted.length === 1);
  expect(counted).toEqual(["still_running"]);
  counted.length = 0;
}

/** How a query ends, without failing the test when the pool closes under it. */
const outcomeOf = (query: PromiseLike<unknown>) => {
  const seen = { settled: false };
  void Promise.resolve(query)
    .catch(() => {})
    .then(() => (seen.settled = true));
  return seen;
};

describe("a silent connection next to a slow query", () => {
  for (const [role, target] of [
    ["an administrator", () => shared.adminUrl],
    ["the runtime role", () => shared.appUrl],
  ] as const) {
    test(`${role} sees which is which, and neither is touched`, async () => {
      await withNetwork(async (network, { pool, checks }) => {
        const { sql, counted, stopped } = pool(network.url);
        // Its answer gets lost: PostgreSQL finishes and waits for the next query.
        await sql`select 1`;
        const lost = outcomeOf(sql`select 1 from pg_sleep(0.1)`);
        await until("it is sent", () => network.open().length === 1);
        await pause(30);
        network.links[0]!.silence();
        const slow = sql`select 'slow' as answer from pg_sleep(3)`;
        const slowResult = slow.then(([row]) => row!.answer);

        await until("both are counted", () => counted.length === 2);
        expect([...counted].sort()).toEqual(["gone", "still_running"]);
        expect(await slowResult).toBe("slow");
        // The caller still waits, its connection is still open, and the pool
        // still works beside it.
        expect(lost.settled).toBe(false);
        expect(network.links[0]!.open).toBe(true);
        expect((await sql`select 7 as value`)[0]!.value).toBe(7);
        await pause(1_500);
        expect([...counted].sort()).toEqual(["gone", "still_running"]);
        expect(checks.most).toBe(1);
        expect(stopped).toEqual([]);
        // Only the pool's own connections are left.
        await until("the check has ended", () => checks.now === 0);
        await until("its connection is closed", () => network.open().length <= 2);
      }, target());
    }, 20_000);
  }

  test("in a transaction, with parameters, and one that never reached the server", async () => {
    await withNetwork(async (network, { pool }) => {
      const { sql, counted } = pool(network.url);
      const held = await Promise.all([0, 1, 2].map(() => sql.reserve()));
      await held[0]!`begin`;
      for (const link of network.open()) link.silence();
      const lost = [
        outcomeOf(held[0]!`select 1`),
        outcomeOf(held[1]!`select ${"a"}::text`),
        outcomeOf(held[2]!`select 1`),
      ];
      await until("all are counted", () => counted.length === 3);
      expect(counted).toEqual(["gone", "gone", "gone"]);
      expect(lost.some(({ settled }) => settled)).toBe(false);
    });
  }, 20_000);

  test("a backend that was stopped while its connection was silent", async () => {
    await withNetwork(async (network, { pool }) => {
      const { sql, counted } = pool(network.url);
      const [{ pid }] = await sql<[{ pid: number }]>`select pg_backend_pid() as pid`;
      network.links[0]!.silence();
      const lost = outcomeOf(sql`select 1`);
      await shared.admin`select pg_terminate_backend(${pid})`;
      await until("it is counted", () => counted.length === 1);
      expect(counted).toEqual(["gone"]);
      expect(lost.settled).toBe(false);
    });
  }, 20_000);
});

describe("the check itself", () => {
  test("opens nothing while every query answers in time", async () => {
    await withNetwork(async (network, { pool, checks }) => {
      const { sql, counted } = pool(network.url);
      const end = Date.now() + 1_500;
      while (Date.now() < end) {
        await Promise.all([1, 2, 3, 4].map(() => sql`select 1 from pg_sleep(0.05)`));
      }
      expect(checks.started).toBe(0);
      expect(counted).toEqual([]);
      expect(network.links).toHaveLength(4);
    });
  }, 20_000);

  test("is one connection for all pools of the process, not a slot of theirs", async () => {
    await withNetwork(async (network, { pool, checks }) => {
      const pools = [1, 2, 3].map(() => pool(network.url, { max: 2 }));
      const slow = pools.flatMap(({ sql }) => [1, 2].map(() => sql`select pg_sleep(2)`));
      let most = 0;
      const watching = setInterval(() => (most = Math.max(most, network.open().length)), 5);
      await Promise.all(slow);
      clearInterval(watching);
      expect(pools.map(({ counted }) => counted)).toEqual(
        pools.map(() => ["still_running", "still_running"]),
      );
      expect(checks.started).toBeGreaterThan(1);
      expect(most).toBe(7);
    });
  }, 20_000);

  test('ends and counts "unknown" when the server closes it, then recovers', async () => {
    await withNetwork(async (network, { pool, checks }) => {
      const watched = pool(network.url);
      const { sql, counted } = watched;
      await confirm(watched);
      network.links[0]!.silence();
      network.accept = "close";
      const lost = outcomeOf(sql`select 1`);
      await until("it is counted", () => counted.length === 1);
      expect(counted).toEqual(["unknown"]);
      await until("it asked again", () => checks.started >= 4);
      expect(checks.most).toBe(1);
      await until("the check has ended", () => checks.now === 0);
      // One connection per check: the driver may not try again by itself.
      expect(network.links).toHaveLength(1 + checks.started);
      await until("its connection is closed", () => network.open().length === 1);
      network.accept = "pass";
      await until("the server is asked", () => counted.length === 2);
      expect(counted).toEqual(["unknown", "gone"]);
      expect(lost.settled).toBe(false);
    });
  }, 20_000);

  test("keeps the one whose login gets no answer, and opens no other until it closes", async () => {
    await withNetwork(async (network, { pool, monitor, checks }) => {
      const watched = pool(network.url);
      const { sql, counted } = watched;
      await confirm(watched);
      const before = checks.started;
      network.links[0]!.silence();
      network.accept = "silence";
      const lost = [outcomeOf(sql`select 1`)];
      await until("it is counted", () => counted.length === 1);
      // The next one would get through, but the server may still hold the first.
      network.accept = "pass";
      lost.push(outcomeOf(sql`select pg_sleep(5)`));
      await until("the other is counted", () => counted.length === 2);
      await pause(1_500);
      expect(counted).toEqual(["unknown", "unknown"]);
      expect(checks.started).toBe(before + 1);
      expect(network.open()).toHaveLength(3);
      expect(monitor.state().checking).toBe(true);

      network.open()[1]!.cut();
      await until("the server is asked", () => counted.length === 4);
      expect([...counted].sort()).toEqual(["gone", "still_running", "unknown", "unknown"]);
      expect(lost[0]!.settled).toBe(false);
    });
  }, 30_000);

  for (const [silent, query, greeting] of [
    ["its login", "", undefined],
    ["its login over TLS", "?sslmode=require", undefined],
    ["its login over direct TLS", "?sslmode=require&sslnegotiation=direct", undefined],
    // Login accepted, a process id, ready for a query.
    ["its question", "", "5200000008000000004b0000000c00000001000000025a0000000549"],
  ] as const) {
    test(`takes no longer than its time when ${silent} gets no answer, and says what is open`, async () => {
      const sockets: net.Socket[] = [];
      const server = net.createServer((socket) => {
        sockets.push(socket);
        socket.on("error", () => {}).resume();
        if (greeting) socket.once("data", () => socket.write(Buffer.from(greeting, "hex")));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      let open = () => false;
      try {
        const check = askDatabase(
          {
            databaseUrl: `postgres://app:secret@127.0.0.1:${port}/app${query}`,
            serviceName: "test",
            client: { options: {} },
          },
          { host: "127.0.0.1", address: "127.0.0.1", port },
          [1],
          {
            signal: new AbortController().signal,
            timeoutMs: 200,
            closeTimeoutMs: 50,
            hold: (still) => (open = still),
          },
        );
        await expect(check).rejects.toThrow("took too long");
        await pause(100);
        expect(open()).toBe(true);
        expect(sockets.map(({ destroyed }) => destroyed)).toEqual([false]);
        // Without keepalive it would stay open for good once its server vanished.
        if (existsSync(TCP_TABLE)) expect(keepAliveTimer(sockets[0]!.remotePort!, port)).toBe(true);
        sockets[0]!.destroy();
        await until("it is closed", () => !open());
        expect(sockets).toHaveLength(1);
      } finally {
        for (const socket of sockets) socket.destroy();
        server.close();
      }
    }, 20_000);
  }

  test("drops the connection it left open when the pool closes", async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {}).resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const abort = new AbortController();
    let open = () => false;
    try {
      const check = askDatabase(
        {
          databaseUrl: `postgres://app:secret@127.0.0.1:${port}/app`,
          serviceName: "test",
          client: { options: {} },
        },
        { host: "127.0.0.1", address: "127.0.0.1", port },
        [1],
        {
          signal: abort.signal,
          timeoutMs: 200,
          closeTimeoutMs: 50,
          hold: (still) => (open = still),
        },
      );
      await expect(check).rejects.toThrow("took too long");
      expect(open()).toBe(true);
      abort.abort();
      expect(open()).toBe(false);
      await until("the server sees the close", () => sockets.every(({ destroyed }) => destroyed));
      expect(sockets).toHaveLength(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  }, 20_000);

  test("ends with the pool", async () => {
    await withNetwork(async (network, { pool, monitor, checks }) => {
      const { sql, counted, unwatch } = pool(network.url);
      await sql`select 1`;
      network.links[0]!.silence();
      network.accept = "silence";
      void outcomeOf(sql`select 1`);
      await until("it asks", () => checks.now === 1);
      unwatch();
      await sql.end({ timeout: 0 });
      await until("the check has ended", () => checks.now === 0, 500);
      expect(monitor.state()).toEqual({ pools: 0, timer: false, checking: false });
      await until("its connections are closed", () => network.open().length === 0);
      expect(counted).toEqual([]);
    });
  }, 20_000);

  test("can't be told anything about another role's connection", async () => {
    const sql = esm(shared.adminUrl, { max: 1, onnotice() {} });
    const asking = esm(shared.appUrl, { max: 1, onnotice() {} });
    try {
      const running = sql`select pg_sleep(1)`.execute();
      await until("it waits", () => sql.unanswered().length === 1);
      await pause(50);
      const [waiting] = sql.unanswered();
      const backends = await askDatabase(
        { databaseUrl: shared.appUrl, serviceName: "test", client: asking },
        waiting!,
        [waiting!.pid],
        { signal: new AbortController().signal, timeoutMs: 2_000, closeTimeoutMs: 200, hold() {} },
      );
      if (backends === "pooler") throw new Error("There is no pooler");
      expect(unansweredQueryOutcome(waiting!.ageMs, backends.get(waiting!.pid))).toBe("unknown");
      await running;
    } finally {
      await Promise.all([sql.end(), asking.end()]);
    }
  }, 20_000);
});

test("behind a real PgBouncer it stops after one look and counts nothing", async () => {
  const pooler = await startTestPooler(shared.appUrl);
  const { pool, monitor, checks, close } = startMonitor();
  try {
    const url = new URL(shared.appUrl);
    url.host = `127.0.0.1:${pooler.port}`;
    const [first, second] = [pool(url.href, { max: 2 }), pool(url.href, { max: 2 })];
    const slow = [first, second].map(({ sql }) => sql`select 'slow' as answer from pg_sleep(1.5)`);
    const answers = await Promise.all(slow);
    expect(answers.map(([row]) => row!.answer)).toEqual(["slow", "slow"]);
    expect(checks.started).toBe(1);
    expect([first.counted, second.counted]).toEqual([[], []]);
    expect([...first.stopped, ...second.stopped]).toEqual(["pooler"]);
    expect(monitor.state()).toMatchObject({ pools: 0, timer: false });
  } finally {
    await close();
    await pooler.close();
  }
}, 120_000);

test("behind a PgBouncer too busy to answer it counts nothing and says so once", async () => {
  const pooler = await startTestPooler(shared.appUrl, { OPENGENI_POOLER_POOL_SIZE: "1" });
  const { pool, checks, close } = startMonitor();
  try {
    const url = new URL(shared.appUrl);
    url.host = `127.0.0.1:${pooler.port}`;
    const { sql, counted, stopped } = pool(url.href, { max: 20 });
    for (let query = 0; query < 20; query += 1) void outcomeOf(sql`select pg_sleep(4)`);
    await until("a check got no answer", () => stopped.length > 0);
    expect(stopped).toEqual(["unconfirmed"]);
    await pause(1_500);
    expect(counted).toEqual([]);
    expect(stopped).toEqual(["unconfirmed"]);
    expect(checks.most).toBe(1);
  } finally {
    await close();
    await pooler.close();
  }
}, 120_000);

describe("pools made by createDb", () => {
  test("are watched only with a listener, until they close", async () => {
    const idle = { pools: 0, timer: false, checking: false };
    expect(unansweredQueryMonitor.state()).toEqual(idle);
    const plain = createDb(shared.appUrl);
    await plain.db.execute(statement`select 1`);
    expect(unansweredQueryMonitor.state()).toEqual(idle);

    const listener = { counted() {}, stopped() {} };
    const watched = createDb(shared.appUrl, { unansweredQueries: listener });
    expect(unansweredQueryMonitor.state()).toMatchObject({ pools: 1, timer: true });
    // A dedicated pool has a name of its own to count under.
    const unnamed = dedicatedDatabasePoolFor(watched.db, 1)!;
    expect(unansweredQueryMonitor.state().pools).toBe(1);
    const named = dedicatedDatabasePoolFor(watched.db, 1, { unansweredQueries: listener })!;
    expect(unansweredQueryMonitor.state().pools).toBe(2);
    await Promise.all([plain.close(), unnamed.close(), named.close()]);
    expect(unansweredQueryMonitor.state().pools).toBe(1);
    await watched.terminate!();
    expect(unansweredQueryMonitor.state()).toEqual(idle);
  }, 20_000);

  test("are not watched where prepared statements are off", async () => {
    const stopped: string[] = [];
    const pooled = createDb(shared.appUrl, {
      preparedStatements: false,
      unansweredQueries: { counted() {}, stopped: (reason) => stopped.push(reason) },
    });
    expect(stopped).toEqual(["pooler"]);
    expect(unansweredQueryMonitor.state().pools).toBe(0);
    await pooled.close();
  });
});

const variants: [string, Transport, typeof esm][] = [
  ["esm", "plain", esm],
  ["esm", "tls", esm],
  ["esm", "direct tls", esm],
  ["cjs", "plain", cjs],
  ["cjs", "tls", cjs],
];

describe.each(variants)("unanswered() of the %s driver over %s", (_build, transport, postgres) => {
  test("names the backend each busy connection waits for, and nothing else", async () => {
    const proxy = await startDriverProxy(shared.adminUrl, transport, await createCredentials());
    const url = new URL(shared.adminUrl);
    url.host = `127.0.0.1:${proxy.port}`;
    const sql = postgres(url.href, {
      max: 2,
      onnotice() {},
      ...(transport === "plain" ? {} : { ssl: "require" }),
      ...(transport === "direct tls" ? { sslnegotiation: "direct" } : {}),
    } as esm.Options<{}>);
    try {
      expect(sql.unanswered()).toEqual([]);
      const [{ pid }] = await sql<[{ pid: number }]>`select pg_backend_pid() as pid`;
      expect(sql.unanswered()).toEqual([]);
      const slow = sql`select pg_sleep(0.3)`.execute();
      await pause(100);
      const [waiting, ...others] = sql.unanswered();
      expect(others).toEqual([]);
      expect(waiting).toEqual({
        connection: expect.any(Number),
        received: expect.any(Number),
        pid,
        ageMs: expect.any(Number),
        host: "127.0.0.1",
        address: "127.0.0.1",
        port: proxy.port,
      });
      expect(waiting!.ageMs).toBeGreaterThan(90);
      expect(waiting!.ageMs).toBeLessThan(10_000);
      expect(sql.unanswered()[0]!.received).toBe(waiting!.received);
      await slow;
      expect(sql.unanswered()).toEqual([]);

      const next = sql`select pg_sleep(0.3)`.execute();
      await pause(100);
      expect(sql.unanswered()[0]!.received).toBeGreaterThan(waiting!.received);
      const cancelled = next.catch((error: { code: string }) => error.code);
      next.cancel();
      expect(sql.unanswered()).toEqual([]);
      expect((await cancelled) as unknown).toBe("57014");

      // The program may take its time between a cursor's rows.
      for await (const _rows of sql`select generate_series(1, 2)`.cursor(1)) {
        await pause(20);
        expect(sql.unanswered()).toEqual([]);
      }
    } finally {
      await sql.end({ timeout: 0 });
      proxy.close();
    }
  }, 20_000);
});
