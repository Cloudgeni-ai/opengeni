import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { sql as statement } from "drizzle-orm";
import esm from "postgres";
import { createDb, withDatabaseQueryCancellation } from "../src/index";
import {
  createCredentials,
  startDriverProxy,
  type Credentials,
  type Transport,
} from "./postgres-driver-proxy-fixture";

// The driver hands a connection on when the server has answered what it was
// sent. A query that is never sent, or an answer given to the wrong query,
// leaves the connection and everyone waiting for it stuck without an error.
// Each case here once did that; our driver patch closes them.

const require = createRequire(import.meta.url);
const cjs = require(
  join(dirname(require.resolve("postgres")), "../cjs/src/index.js"),
) as typeof esm;

let shared: SharedTestDatabase;
let credentials: Credentials;

beforeAll(async () => {
  credentials = await createCredentials();
  const acquired = await acquireSharedTestDatabase("postgres-driver-queue");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await shared.admin`create table driver_queue_gate (value int)`;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

type Sql = esm.Sql;
type Proxy = Awaited<ReturnType<typeof startDriverProxy>>;
type Options = Omit<esm.Options<Record<string, never>>, "host" | "port"> & {
  host?: string[];
  port?: number[];
  sslnegotiation?: "direct";
  socket?: () => unknown;
};
type Settled = { value: unknown } | { code: unknown };

/** The first column of the first row, or the error code. */
const settled = (query: PromiseLike<readonly esm.Row[]>): Promise<Settled> =>
  Promise.resolve(query).then(
    (rows) => ({ value: Object.values(rows[0]!)[0] }),
    (error: { code?: unknown }) => ({ code: error.code }),
  );

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sent = () => pause(20);

const cancelled = { code: "57014" };

const unencodable = {
  toString() {
    throw Object.assign(new Error("this value has no text"), { code: "NO_TEXT" });
  },
} as unknown as string;

const variants: [string, Transport, typeof esm][] = [
  ["esm", "plain", esm],
  ["esm", "tls", esm],
  ["esm", "direct tls", esm],
  ["cjs", "tls", cjs],
];

describe.each(variants)("%s driver over %s", (_build, transport, postgres) => {
  async function withDriver(
    max: number,
    run: (sql: Sql, proxy: Proxy) => Promise<void>,
    options: Options = {},
  ) {
    const proxy = await startDriverProxy(shared.adminUrl, transport, credentials);
    const url = new URL(shared.adminUrl);
    url.host = `127.0.0.1:${proxy.port}`;
    const sql = postgres(url.href, {
      max,
      onnotice() {},
      ...(transport === "plain" ? {} : { ssl: "require" }),
      ...(transport === "direct tls" ? { sslnegotiation: "direct" } : {}),
      ...options,
    } as never);
    try {
      await run(sql, proxy);
    } finally {
      await sql.end({ timeout: 0 });
      proxy.close();
    }
  }

  test("a statement cancelled while it waits in a transaction lets the ones behind it run", async () => {
    await withDriver(1, async (sql) => {
      // A transaction whose statement was cancelled does not commit.
      const transaction = sql.begin(async (tx) => {
        // Described before it runs, so the connection takes nothing else meanwhile.
        const running = settled(tx`select ${1}::int from pg_sleep(0.1)`);
        const waiting = tx`select 2`;
        const outcome = settled(waiting);
        const behind = settled(tx`select 3`);
        await sent();
        await waiting.cancel();
        expect(await outcome).toEqual(cancelled);
        expect([await running, await behind]).toEqual([{ value: 1 }, { value: 3 }]);
        expect(await settled(tx`select 4`)).toEqual({ value: 4 });
      });
      await expect(transaction).rejects.toMatchObject(cancelled);
      expect(await settled(sql`select 5`)).toEqual({ value: 5 });
    });
  }, 10_000);

  test("a query cancelled before it was sent leaves its connection to others", async () => {
    await withDriver(1, async (sql) => {
      const opening = sql`select 1`;
      const whileOpening = settled(opening);
      await new Promise((resolve) => setImmediate(resolve));
      await opening.cancel();
      expect(await whileOpening).toEqual(cancelled);
      expect(await settled(sql`select 2`)).toEqual({ value: 2 });

      const unsent = sql`select 3`;
      const beforeSending = settled(unsent);
      await unsent.cancel();
      expect(await beforeSending).toEqual(cancelled);
      expect(await settled(sql`select 4`)).toEqual({ value: 4 });

      const reserved = await sql.reserve();
      const inReservation = reserved`select 5`;
      const reservedOutcome = settled(inReservation);
      await inReservation.cancel();
      expect(await reservedOutcome).toEqual(cancelled);
      expect(await settled(reserved`select 6`)).toEqual({ value: 6 });
      reserved.release();
    });
  }, 10_000);

  test("every query keeps its own answer when one of several in flight is cancelled", async () => {
    await withDriver(1, async (sql) => {
      await sql`select 1`;
      const running = settled(sql`select 2 from pg_sleep(0.1)`);
      const slow = sql`select 3 from pg_sleep(8)`;
      const slowOutcome = settled(slow);
      const behind = settled(sql`select 4`);
      await sent();
      const cancellation = slow.cancel();
      expect(await Promise.all([running, slowOutcome, behind])).toEqual([
        { value: 2 },
        cancelled,
        { value: 4 },
      ]);
      await cancellation;
      expect(await settled(sql`select 5`)).toEqual({ value: 5 });
    });
  }, 7_000);

  test("a value that cannot be encoded fails its own query only", async () => {
    const failed = { code: "NO_TEXT" };
    await withDriver(1, async (sql) => {
      const encode = (on: Sql | esm.TransactionSql) => settled(on`select ${unencodable} as value`);
      expect(await settled(sql`select ${0}::int`)).toEqual({ value: 0 });
      // The first time PostgreSQL describes the statement before the value is
      // encoded. From then on it is encoded while other queries are in flight.
      expect(await encode(sql)).toEqual(failed);
      expect(await encode(sql)).toEqual(failed);
      expect(
        await Promise.all([
          settled(sql`select ${1}::int`),
          encode(sql),
          settled(sql`select 2`),
          encode(sql),
          settled(sql`select ${3}::int`),
        ]),
      ).toEqual([{ value: 1 }, failed, { value: 2 }, failed, { value: 3 }]);

      // It fails its transaction, as a statement the server refuses does.
      const transaction = sql.begin(async (tx) => {
        expect(
          await Promise.all([settled(tx`select ${4}::int`), encode(tx), settled(tx`select 5`)]),
        ).toEqual([{ value: 4 }, failed, { code: "25P02" }]);
      });
      await expect(transaction).rejects.toMatchObject(failed);
      expect(await settled(sql`select ${6}::int`)).toEqual({ value: 6 });
    });
  }, 10_000);

  test("a transaction whose last statement failed unseen does not report success", async () => {
    await withDriver(1, async (sql) => {
      await sql`create temp table saved_together (id int primary key)`;
      const add = (tx: esm.TransactionSql, id: number) =>
        tx`insert into saved_together values (${id})`.execute();
      await sql.begin((tx) => add(tx, 1));
      // Sent together with COMMIT: nobody waits for the answers of the inserts.
      const work = sql.begin(async (tx) => {
        void add(tx, 2);
        void add(tx, 1);
        void add(tx, 3);
      });
      await expect(work).rejects.toMatchObject({ code: "23505" });
      expect(await settled(sql`select count(*)::int from saved_together`)).toEqual({ value: 1 });
    });
  }, 10_000);

  test("a cancel request that arrives after its query finished stops nothing else", async () => {
    await withDriver(1, async (sql, proxy) => {
      proxy.onCancel = (_client, deliver) => setTimeout(deliver, 150);
      await sql`select 1`;
      const finished = sql`select 2 from pg_sleep(0.05)`;
      const outcome = settled(finished);
      await sent();
      await Promise.all([finished.cancel(), outcome]);
      const cancelledLate = sql`select 3 from pg_sleep(0.05)`;
      const lateOutcome = settled(cancelledLate);
      await sent();
      void cancelledLate.cancel();
      expect(await settled(sql`select 4 from pg_sleep(0.3)`)).toEqual({ value: 4 });
      expect([await outcome, await lateOutcome]).toEqual([{ value: 2 }, { value: 3 }]);

      // Its transaction, and the one that gets the connection next.
      await sql.begin(async (tx) => {
        const inTransaction = tx`select 5 from pg_sleep(0.05)`;
        const transactionOutcome = settled(inTransaction);
        await sent();
        void inTransaction.cancel();
        expect(await transactionOutcome).toEqual({ value: 5 });
      });
      expect(await sql.begin((tx) => settled(tx`select 6 from pg_sleep(0.3)`))).toEqual({
        value: 6,
      });
    });
  }, 10_000);

  test("a reservation gets a connection that opened for it", async () => {
    await withDriver(2, async (sql) => {
      // The first connection fetched the array types; the second one skips that.
      await sql`select 1`;
      // Busy until the reservation has been used.
      const gate = await shared.admin.reserve();
      await gate`select pg_advisory_lock(1)`;
      const first = settled(sql`select 2 from pg_advisory_xact_lock(1)`);
      await sent();
      const reserved = await sql.reserve();
      expect(await settled(reserved`select 3`)).toEqual({ value: 3 });
      reserved.release();
      await gate`select pg_advisory_unlock(1)`;
      gate.release();
      expect(await first).toEqual({ value: 2 });
    });
  }, 10_000);

  test("a transaction opens as the last query a full pipeline takes", async () => {
    // The driver sends at most 100 queries ahead of their answers.
    for (const ahead of [99, 100, 101]) {
      await withDriver(1, async (sql) => {
        await sql`select 1`;
        const running = [settled(sql`select 2 from pg_sleep(0.1)`)];
        while (running.length < ahead) running.push(settled(sql`select 2`));
        await sent();
        expect(await sql.begin((tx) => settled(tx`select 3`))).toEqual({ value: 3 });
        expect(await Promise.all(running)).toEqual(running.map(() => ({ value: 2 })));
        // Nobody inherits a transaction that was left open.
        expect(await settled(sql`savepoint left_open`)).toEqual({ code: "25P01" });
      });
    }
  }, 20_000);

  test("a transaction sends nothing before its opening query is answered, also on a new connection", async () => {
    await withDriver(1, async (sql) => {
      // The opening query's description waits for this lock, long after BEGIN.
      const gate = shared.admin.begin(async (tx) => {
        await tx`lock table driver_queue_gate in access exclusive mode`;
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await sent();
      let opened: Promise<Settled> | undefined;
      const first = await sql.begin("", (tx) => settled(tx`select 1`), {
        opening: (opening) => {
          opened = settled(
            opening`select ${2}::int from (select count(*) from driver_queue_gate) g`,
          );
        },
      });
      expect([first, await opened]).toEqual([{ value: 1 }, { value: 2 }]);
      await gate;
    });
  }, 10_000);

  /** The error code of a transaction, and how often its callback ran. */
  async function openedWith(
    sql: Sql,
    opening: (opened: Sql) => void,
    run: (tx: esm.TransactionSql) => Promise<unknown> = () => Promise.resolve(),
  ) {
    let ran = 0;
    const code = await sql
      .begin("", (tx) => ((ran += 1), run(tx)), { opening })
      .then(
        () => "committed",
        (error: { code?: string }) => error.code,
      );
    return { code, ran };
  }

  test("an opening callback that throws fails its own transaction only", async () => {
    await withDriver(1, async (sql) => {
      const failure = Object.assign(new Error("cannot open"), { code: "NO_OPENING" });
      expect(await settled(sql`select ${0}::int`)).toEqual({ value: 0 });
      for (const sends of [false, true]) {
        const ahead = settled(sql`select ${1}::int from pg_sleep(0.1)`);
        const opened = openedWith(sql, (opening) => {
          if (sends) void opening`select ${2}::int`.execute();
          throw failure;
        });
        const behind = [3, 4].map((value) => settled(sql`select ${value}::int`));
        expect(await Promise.all([ahead, opened, ...behind])).toEqual([
          { value: 1 },
          { code: "NO_OPENING", ran: 0 },
          { value: 3 },
          { value: 4 },
        ]);
        await sql`insert into driver_queue_gate (value) values (${sends ? 6 : 5})`;
        expect(await settled(sql`savepoint left_open`)).toEqual({ code: "25P01" });
      }
      const saved = await shared.admin`delete from driver_queue_gate returning value`;
      expect(saved.map((row) => row.value).sort()).toEqual([5, 6]);
    });
  }, 10_000);

  test("an opening query that fails fails its transaction, also when nobody awaits it", async () => {
    await withDriver(1, async (sql) => {
      // The first time the value is encoded after BEGIN is answered and the
      // callback has started; from then on before anything of it is sent.
      const encoded = (opening: Sql) => void opening`select ${unencodable} as value`.execute();
      const refused = (opening: Sql) => void opening`select 1 / ${0}::int`.execute();
      const write = async (tx: esm.TransactionSql) =>
        void (await tx`insert into driver_queue_gate (value) values (${7})`);
      const writeAnyhow = (tx: esm.TransactionSql) => write(tx).catch(() => {});
      for (const [opening, code] of [
        [encoded, "NO_TEXT"],
        [refused, "22012"],
      ] as const) {
        for (const run of [undefined, write, writeAnyhow, undefined]) {
          expect((await openedWith(sql, opening, run)).code).toBe(code);
        }
      }
      expect((await openedWith(sql, encoded)).ran).toBe(0);
      expect(await openedWith(sql, (opening) => void opening`select 1`.execute())).toEqual({
        code: "committed",
        ran: 1,
      });
      expect(await settled(sql`savepoint left_open`)).toEqual({ code: "25P01" });
      expect(await shared.admin`select value from driver_queue_gate`).toHaveLength(0);
    });
  }, 10_000);

  /** What becomes of a cancel, its query and the queries after them. */
  async function cancelOutcome(sql: Sql) {
    const [before] = await sql`select pg_backend_pid() as pid`;
    const query = sql`select 1 from pg_sleep(0.4)`;
    const answer = settled(query);
    await sent();
    const started = performance.now();
    const cancellation = await query.cancel().then(
      () => "taken",
      (error: { code?: string }) => error.code,
    );
    const waited = performance.now() - started;
    const answered = await answer;
    const [after] = await sql`select pg_backend_pid() as pid`;
    expect(await sql.begin((tx) => settled(tx`select 2`))).toEqual({ value: 2 });
    return { cancellation, answered, reused: before!.pid === after!.pid, waited };
  }

  test("a cancel that the server takes ends its query and keeps the connection", async () => {
    await withDriver(1, async (sql) => {
      expect(await cancelOutcome(sql)).toMatchObject({
        cancellation: "taken",
        answered: cancelled,
        reused: true,
      });
    });
  }, 10_000);

  test("a cancel that never left changes nothing else", async () => {
    let refused = 0;
    // The first connection carries the queries, the second one the cancel.
    const socketFor = (second: () => unknown): Options => {
      let sockets = 0;
      return {
        connect_timeout: 1,
        socket: () => {
          sockets += 1;
          if (sockets === 2) return second();
          const socket = net.connect(port, "127.0.0.1");
          return new Promise((resolve) => socket.once("connect", () => resolve(socket)));
        },
      };
    };
    let port = 0;
    const unavailable: [string, Options][] = [
      [
        "ECONNREFUSED",
        socketFor(() => {
          refused += 1;
          throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        }),
      ],
      ["CONNECT_TIMEOUT", socketFor(() => new Promise(() => {}))],
    ];
    for (const [code, options] of unavailable) {
      await withDriver(
        1,
        async (sql, proxy) => {
          port = proxy.port;
          const result = await cancelOutcome(sql);
          expect(result).toMatchObject({
            cancellation: code,
            answered: { value: 1 },
            reused: true,
          });
          expect(result.waited).toBeLessThan(2_000);
        },
        options,
      );
    }
    expect(refused).toBe(1);
  }, 20_000);

  test("a cancel connection that fails while it opens never holds its query back", async () => {
    // Direct TLS starts without a request the server could answer wrongly.
    if (transport === "direct tls") return;
    const failures: [string, (client: net.Socket) => void][] = [
      ["dropped", (client) => client.destroy()],
      ["silent", () => {}],
      ["TLS refused", (client) => client.once("data", () => client.end("N"))],
      ["no TLS spoken", (client) => client.once("data", () => client.end("Sno TLS here"))],
    ];
    for (const [name, fail] of failures) {
      await withDriver(
        1,
        async (sql, proxy) => {
          let connections = 0;
          proxy.onConnection = (client) => {
            connections += 1;
            if (connections !== 2) return false;
            fail(client);
            return true;
          };
          const result = await cancelOutcome(sql);
          expect({ name, answered: result.answered }).toEqual({ name, answered: { value: 1 } });
          expect(result.waited).toBeLessThan(2_000);
          // Over TLS the request was never sent, so the connection is safe to keep.
          if (transport === "tls") {
            expect({ name, ...result }).toMatchObject({ name, reused: true });
            expect(result.cancellation).not.toBe("taken");
          }
        },
        { connect_timeout: 1 },
      );
    }
  }, 30_000);

  test("a cancel follows the connection's own server and TLS preference", async () => {
    await withDriver(
      1,
      async (sql) => {
        expect((await cancelOutcome(sql)).answered).toEqual(cancelled);
      },
      { ssl: "prefer" },
    );
    // The first of the two servers is down.
    const free = net.createServer();
    await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
    const down = (free.address() as net.AddressInfo).port;
    await new Promise((resolve) => free.close(resolve));
    const target = await startDriverProxy(shared.adminUrl, transport, credentials);
    try {
      await withDriver(
        1,
        async (sql) => {
          expect((await cancelOutcome(sql)).answered).toEqual(cancelled);
        },
        { host: ["127.0.0.1", "127.0.0.1"], port: [down, target.port] },
      );
    } finally {
      target.close();
    }
  }, 10_000);

  test("a connection whose cancel may still arrive is replaced after the answer", async () => {
    await withDriver(
      1,
      async (sql, proxy) => {
        // Accepted, and never closed: the wait ends with connect_timeout.
        proxy.onCancel = () => {};
        const result = await cancelOutcome(sql);
        expect(result).toMatchObject({
          cancellation: "CONNECT_TIMEOUT",
          answered: { value: 1 },
          reused: false,
        });
        expect(result.waited).toBeLessThan(2_000);

        // A transaction can't move to another connection, so it ends.
        const transaction = sql.begin(async (tx) => {
          const query = tx`select 1 from pg_sleep(0.1)`;
          const answer = settled(query);
          await sent();
          void query.cancel().catch(() => {});
          expect(await answer).toEqual({ value: 1 });
          return settled(tx`select 2`);
        });
        await expect(transaction).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
        expect(await settled(sql`select 3`)).toEqual({ value: 3 });
      },
      { connect_timeout: 1 },
    );
  }, 20_000);

  test("a cancelled query is not sent again when the server asks for a retry", async () => {
    await withDriver(1, async (sql) => {
      await shared.admin`drop table if exists driver_queue_retry`;
      await shared.admin`create table driver_queue_retry (value int)`;
      await sql`select * from driver_queue_retry`;
      await shared.admin`alter table driver_queue_retry add column more int`;
      const running = settled(sql`select 1 from pg_sleep(0.1)`);
      const waiting = sql`select * from driver_queue_retry`;
      const answer = settled(waiting);
      const behind = settled(sql`select 2`);
      await sent();
      await waiting.cancel();
      expect([await running, await answer, await behind]).toEqual([
        { value: 1 },
        cancelled,
        { value: 2 },
      ]);
    });
  }, 10_000);

  test("a statement that fails after its first rows leaves none of them to the next one", async () => {
    await withDriver(1, async (sql) => {
      const wide = "repeat('x', 100) from generate_series(1, 5000) n";
      const next = async () => [...(await sql`select 7 as value`)];
      expect(await settled(sql.unsafe(`select 1 / (4000 - n), ${wide}`))).toEqual({
        code: "22012",
      });
      expect(await next()).toEqual([{ value: 7 }]);

      // The connection dies while its rows arrive; its replacement starts clean.
      const [{ pid }] = (await sql`select pg_backend_pid() as pid`) as unknown as [{ pid: number }];
      const dying = settled(sql.unsafe(`select pg_sleep((n / 4000) * 5), ${wide}`));
      await pause(100);
      await shared.admin`select pg_terminate_backend(${pid})`;
      expect(await dying).toHaveProperty("code");
      expect(await next()).toEqual([{ value: 7 }]);
    });
  }, 10_000);

  test("a cancel of a statement waiting behind another settles when its connection dies", async () => {
    await withDriver(1, async (sql) => {
      const [{ pid }] = (await sql`select pg_backend_pid() as pid`) as unknown as [{ pid: number }];
      const running = settled(sql`select pg_sleep(5)`);
      const waiting = sql`select 2`;
      const outcome = settled(waiting);
      await sent();
      const cancellation = waiting.cancel().then(
        () => "settled",
        () => "settled",
      );
      await shared.admin`select pg_terminate_backend(${pid})`;
      expect(await Promise.race([cancellation, pause(2_000).then(() => "pending")])).toBe(
        "settled",
      );
      expect(await outcome).toHaveProperty("code");
      expect(await running).toHaveProperty("code");
      expect(await settled(sql`select 3`)).toEqual({ value: 3 });
    });
  }, 10_000);

  test("a transaction that ended sends nothing more, also from a savepoint it left running", async () => {
    const ended = { code: "TRANSACTION_ENDED" };
    await withDriver(1, async (sql) => {
      let kept: esm.TransactionSql | undefined;
      await sql.begin(async (tx) => {
        kept = tx;
      });
      expect(await settled(kept!`select 1`)).toEqual(ended);
      await expect(kept!.savepoint((sp) => sp`select 1`)).rejects.toMatchObject(ended);

      // The savepoint gives up only after the next transaction holds the
      // connection and opened a savepoint of the same name.
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      let late: Promise<unknown> | undefined;
      await sql.begin(async (tx) => {
        late = tx.savepoint(async (sp) => {
          await sp`select 1`;
          await gate;
          throw new Error("the savepoint gave up");
        });
        late.catch(() => {});
        await pause(50);
      });
      const next = await sql.begin(async (tx) => {
        await tx`create temporary table driver_queue_kept (value int) on commit drop`;
        return tx.savepoint(async (sp) => {
          await sp`insert into driver_queue_kept values (1)`;
          release();
          await expect(late).rejects.toMatchObject(ended);
          return settled(sp`select count(*)::int from driver_queue_kept`);
        });
      });
      expect(next).toEqual({ value: 1 });
    });
  }, 10_000);

  test("a statement waiting in a transaction settles when its connection dies", async () => {
    await withDriver(1, async (sql) => {
      let waiting: Promise<Settled> | undefined;
      const transaction = sql
        .begin(async (tx) => {
          const [{ pid }] = (await tx`select pg_backend_pid() as pid`) as unknown as [
            { pid: number },
          ];
          // Described before it runs, so the next one waits in the transaction.
          const running = settled(tx`select pg_sleep(1), ${1}::int`);
          waiting = settled(tx`select 2`);
          await sent();
          await shared.admin`select pg_terminate_backend(${pid})`;
          await running;
        })
        .catch((error: { code?: unknown }) => error.code);
      expect(await transaction).toBe("CONNECTION_CLOSED");
      expect(await Promise.race([waiting!, pause(2_000).then(() => "pending")])).toHaveProperty(
        "code",
      );
      expect(await settled(sql`select 3`)).toEqual({ value: 3 });
    });
  }, 10_000);

  test("a savepoint inside one that ended sends nothing more", async () => {
    const ended = { code: "TRANSACTION_ENDED" };
    await withDriver(1, async (sql) => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      let inner: Promise<unknown> | undefined;
      const count = await sql.begin(async (tx) => {
        await tx`create temporary table driver_queue_nested (value int) on commit drop`;
        await tx
          .savepoint(async (middle) => {
            inner = middle.savepoint(async (sp) => {
              await gate;
              await sp`insert into driver_queue_nested values (99)`;
            });
            inner.catch(() => {});
            await pause(20);
            throw new Error("the middle savepoint gave up");
          })
          .catch(() => {});
        release();
        await expect(inner).rejects.toMatchObject(ended);
        return settled(tx`select count(*)::int from driver_queue_nested`);
      });
      expect(count).toEqual({ value: 0 });
    });
  }, 10_000);
});

describe.each([
  ["esm", esm],
  ["cjs", cjs],
] as const)("%s driver sends what does not wait for an answer together", (_build, postgres) => {
  /** The waits of `run` in one transaction whose statements the connection already knows. */
  async function waits(run: (tx: esm.TransactionSql) => Promise<unknown>, opening?: string) {
    const proxy = await startPgWireProxy(shared.adminUrl);
    const sql = postgres(proxy.url, { max: 1, onnotice() {} });
    const begin = () =>
      (sql.begin as (...args: unknown[]) => Promise<unknown>)("", run, {
        opening: (first: esm.TransactionSql) => {
          if (opening) void first.unsafe(opening).execute();
        },
      });
    try {
      await begin();
      proxy.setDelayMs(40);
      proxy.reset();
      await begin();
      return proxy.serialWaits();
    } finally {
      await sql.end({ timeout: 0 });
      await proxy.close();
    }
  }
  const three = (tx: esm.TransactionSql) =>
    Promise.all([tx`select ${1}::int`, tx`select ${2}::int`, tx`select ${3}::int`]);

  test("statements that waited behind the opening of their transaction", async () => {
    // BEGIN with its opening, the three, COMMIT.
    expect(await waits(three, "select 1 from pg_sleep(0.05)")).toBe(3);
  });

  test("a savepoint and the first statements inside it", async () => {
    // BEGIN, the savepoint with the three, COMMIT.
    expect(await waits((tx) => tx.savepoint(three))).toBe(3);
  });

  async function withSql(run: (sql: Sql) => Promise<void>) {
    const sql = postgres(shared.adminUrl, { max: 1, onnotice() {} });
    try {
      await run(sql);
    } finally {
      await sql.end({ timeout: 0 });
    }
  }

  test("a savepoint whose first statement fails is undone alone", async () => {
    await withSql(async (sql) => {
      const kept = await sql.begin(async (tx) => {
        await tx`create temporary table kept (value int) on commit drop`;
        await tx`insert into kept values (1)`;
        const inner = await tx
          .savepoint((sp) => Promise.all([sp`insert into kept values (2)`, sp`select 1 / 0`]))
          .catch((error: { code?: string }) => error.code);
        return [inner, ...(await tx`select value from kept`).map((row) => row.value)];
      });
      expect(kept).toEqual(["22012", 1]);
    });
  });

  test("a savepoint in a transaction that already failed reports the first failure", async () => {
    await withSql(async (sql) => {
      const inner: unknown[] = [];
      const outcome = sql.begin(async (tx) => {
        await tx`select 1 / 0`.catch(() => undefined);
        await tx
          .savepoint((sp) => sp`select 1`)
          .catch((error: { code?: string }) => {
            inner.push(error.code);
            throw error;
          });
      });
      await expect(outcome).rejects.toMatchObject({ code: "22012" });
      expect(inner).toEqual(["25P02"]);
      expect(await settled(sql`select 2`)).toEqual({ value: 2 });
      expect(await settled(sql`savepoint left_open`)).toEqual({ code: "25P01" });
    });
  });

  test("a savepoint settles when its connection dies", async () => {
    await withSql(async (sql) => {
      const outcome = sql.begin((tx) =>
        tx.savepoint(async (sp) => {
          await sp`select pg_terminate_backend(pg_backend_pid())`;
        }),
      );
      await expect(outcome).rejects.toBeInstanceOf(Error);
      expect(await settled(sql`select 2`)).toEqual({ value: 2 });
    });
  }, 10_000);
});

test("a caller that gave up gets its own reason, also when its cancel was never sent", async () => {
  const proxy = await startDriverProxy(shared.appUrl, "tls", credentials);
  const url = new URL(shared.appUrl);
  url.host = `127.0.0.1:${proxy.port}`;
  url.search = "?sslmode=require&connect_timeout=1";
  const client = createDb(url.href, { max: 1 });
  const { onConnection } = proxy;
  const giveUp = async () => {
    const gone = new AbortController();
    setTimeout(() => gone.abort(new Error("the caller left")), 100);
    const error = await withDatabaseQueryCancellation(client.db, gone.signal, () =>
      client.db.transaction((tx) => tx.execute(statement`select pg_sleep(0.4)`)),
    ).catch((failure: unknown) => failure);
    proxy.onConnection = onConnection;
    expect(await client.db.execute(statement`select 1 as x`)).toMatchObject([{ x: 1 }]);
    return JSON.stringify([String(error), String((error as Error).cause)]);
  };
  try {
    await client.db.execute(statement`select 1`);
    expect(await giveUp()).toContain("the caller left");

    proxy.onConnection = (socket) => {
      socket.destroy();
      return true;
    };
    expect(await giveUp()).toContain("the caller left");

    // Sent, but its outcome stays unknown: the transaction loses its connection.
    proxy.onCancel = () => {};
    expect(await giveUp()).toContain("CONNECTION_CLOSED");
  } finally {
    await client.close();
    proxy.close();
  }
}, 20_000);

/** A pool of one connection behind a TLS proxy, as `createDb` builds it. */
async function withClient(
  run: (db: ReturnType<typeof createDb>["db"], proxy: Proxy) => Promise<void>,
  search = "?sslmode=require",
) {
  const proxy = await startDriverProxy(shared.appUrl, "tls", credentials);
  const url = new URL(shared.appUrl);
  url.host = `127.0.0.1:${proxy.port}`;
  url.search = search;
  const client = createDb(url.href, { max: 1 });
  try {
    await client.db.execute(statement`select 1`);
    await run(client.db, proxy);
  } finally {
    await client.close();
    proxy.close();
  }
}

/** An error and its cause, as one string. */
const failure = (error: unknown) =>
  JSON.stringify([String(error), String((error as Error | undefined)?.cause)]);

const leaves = (afterMs: number) => {
  const gone = new AbortController();
  setTimeout(() => gone.abort(new Error("the caller left")), afterMs);
  return gone.signal;
};

const backendPid = async (db: ReturnType<typeof createDb>["db"]) =>
  ((await db.execute(statement`select pg_backend_pid() as pid`)) as unknown as [{ pid: number }])[0]
    .pid;

test("two statements in flight in a cancelled transaction stop nothing of the next caller", async () => {
  await withClient(async (db, proxy) => {
    // Each cancel arrives well after it was asked for, so one that is still on
    // its way when the transaction ends would meet the next caller's statement.
    let cancels = 0;
    proxy.onCancel = (_client, deliver) => {
      cancels += 1;
      setTimeout(deliver, 150);
    };
    for (let run = 0; run < 3; run += 1) {
      const transaction = withDatabaseQueryCancellation(db, leaves(50), () =>
        db.transaction((tx) =>
          Promise.all([
            tx.execute(statement`select pg_sleep(1)`),
            tx.execute(statement`select 2 as value`),
          ]),
        ),
      ).catch((error: unknown) => error);
      // Waits for the pool's only connection.
      const next = db.execute(statement`select 3 as value from pg_sleep(0.3)`);
      expect(failure(await transaction)).toContain("the caller left");
      expect(await next).toMatchObject([{ value: 3 }]);
    }
    expect(cancels).toBe(6);
  });
}, 20_000);

test("a transaction ends only after the cancel of a statement or savepoint it left running", async () => {
  type Tx = Parameters<Parameters<ReturnType<typeof createDb>["db"]["transaction"]>[0]>[0];
  const leftRunning: [string, (tx: Tx) => Promise<unknown>][] = [
    ["statement", (tx) => tx.execute(statement`select pg_sleep(0.3)`)],
    ["savepoint", (tx) => tx.transaction((sp) => sp.execute(statement`select pg_sleep(0.3)`))],
  ];
  for (const [kind, start] of leftRunning) {
    await withClient(async (db, proxy) => {
      let delivered = 0;
      let rollbackSent = 0;
      proxy.onCancel = (_client, deliver) =>
        setTimeout(() => {
          delivered = performance.now();
          deliver();
        }, 150);
      proxy.onClientData = (data) => {
        if (!rollbackSent && data.includes("rollback")) rollbackSent = performance.now();
      };
      const outcome = await withDatabaseQueryCancellation(db, leaves(50), () =>
        db.transaction(async (tx) => {
          // Still running when the callback gives up.
          void start(tx).catch(() => {});
          await pause(20);
          throw new Error("the callback gave up");
        }),
      ).catch((error: unknown) => error);
      expect({ kind, outcome: failure(outcome) }).toMatchObject({
        kind,
        outcome: expect.stringContaining("the callback gave up"),
      });
      expect({ kind, delivered: delivered > 0 }).toEqual({ kind, delivered: true });
      // Nothing that ends the transaction was on the wire while the cancel was.
      expect({ kind, after: rollbackSent > delivered }).toEqual({ kind, after: true });
      expect(await db.execute(statement`select 4 as value from pg_sleep(0.3)`)).toMatchObject([
        { value: 4 },
      ]);
    });
  }
}, 30_000);

test("a statement started after its transaction ended stops nothing of the next caller", async () => {
  await withClient(async (db, proxy) => {
    proxy.onCancel = (_client, deliver) => setTimeout(deliver, 300);
    let late: Promise<unknown> | undefined;
    const first = withDatabaseQueryCancellation(db, leaves(350), () =>
      db.transaction(async (tx) => {
        late = (async () => {
          await tx.execute(statement`select pg_sleep(0.2)`);
          // Starts after the transaction ended, on the connection it gave back.
          await pause(60);
          return await tx.execute(statement`select pg_sleep(0.3)`);
        })();
        late.catch(() => {});
        await pause(20);
        throw new Error("the callback gave up");
      }),
    ).catch((error: unknown) => error);
    expect(failure(await first)).toContain("the callback gave up");
    // Never cancellable; it comes while the late statement may still run, and
    // runs when the late statement's cancel arrives.
    await pause(100);
    const next = db.execute(statement`select 5 as value from pg_sleep(0.6)`);
    expect(await next).toMatchObject([{ value: 5 }]);
    expect(failure(await late!.catch((error: unknown) => error))).toMatch(
      /TRANSACTION_ENDED|the caller left/,
    );
  });
}, 20_000);

test("a cancel the server never confirms holds its transaction for a few seconds at most", async () => {
  // The driver's own connect_timeout (30 s) applies to connecting; it is not set here.
  await withClient(async (db, proxy) => {
    // Accepted, and never passed on or closed.
    proxy.onCancel = () => {};
    const before = await backendPid(db);
    const started = performance.now();
    const outcome = await withDatabaseQueryCancellation(db, leaves(100), () =>
      db.transaction((tx) => tx.execute(statement`select pg_sleep(0.4)`)),
    ).catch((error: unknown) => error);
    const waited = performance.now() - started;
    expect(failure(outcome)).toContain("CONNECTION_CLOSED");
    expect(waited).toBeGreaterThan(4_000);
    expect(waited).toBeLessThan(7_000);
    // The cancel may still arrive, so its connection was not used again.
    expect(await backendPid(db)).not.toBe(before);
    expect(await db.execute(statement`select 5 as value from pg_sleep(0.3)`)).toMatchObject([
      { value: 5 },
    ]);
  });
}, 40_000);

test("a cancel whose connection opens slowly still stops its statement", async () => {
  await withClient(async (db, proxy) => {
    let cancels = 0;
    proxy.onCancel = (_client, deliver) => {
      cancels += 1;
      deliver();
    };
    // Opening the cancel's own connection takes longer than an answer may wait
    // for it, as on a server that is slow to accept connections.
    proxy.onConnection = (client) => {
      client.pause();
      setTimeout(() => client.resume(), 6_000);
      return false;
    };
    const started = performance.now();
    const outcome = await withDatabaseQueryCancellation(db, leaves(100), () =>
      db.transaction((tx) => tx.execute(statement`select pg_sleep(12)`)),
    ).catch((error: unknown) => error);
    const waited = performance.now() - started;
    expect(failure(outcome)).toContain("the caller left");
    expect(cancels).toBe(1);
    expect(waited).toBeGreaterThan(5_500);
    expect(waited).toBeLessThan(9_000);
    proxy.onConnection = () => false;
    expect(await db.execute(statement`select 6 as value`)).toMatchObject([{ value: 6 }]);
  });
}, 40_000);

test("a query outside a transaction is never cancelled, also inside a cancellation scope", async () => {
  // Queries from different callers share a pool connection's pipeline, so a
  // cancel there could stop whoever's statement runs when it arrives.
  await withClient(async (db, proxy) => {
    let cancels = 0;
    proxy.onCancel = (_client, deliver) => {
      cancels += 1;
      deliver();
    };
    const signal = leaves(100);
    // Sent inside the scope: a Drizzle query starts only when it is awaited.
    const rows = await withDatabaseQueryCancellation(
      db,
      signal,
      async () => await db.execute(statement`select 6 as value from pg_sleep(0.3)`),
    );
    expect(signal.aborted).toBe(true);
    expect(rows).toMatchObject([{ value: 6 }]);
    expect(cancels).toBe(0);

    const inTransaction = await withDatabaseQueryCancellation(db, leaves(100), () =>
      db.transaction((tx) => tx.execute(statement`select pg_sleep(0.3)`)),
    ).catch((error: unknown) => error);
    expect(failure(inTransaction)).toContain("the caller left");
    expect(cancels).toBe(1);
  });
}, 20_000);
