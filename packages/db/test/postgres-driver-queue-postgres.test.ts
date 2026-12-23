import { afterAll, beforeAll, expect, test } from "bun:test";
import { connect, createServer, type AddressInfo } from "node:net";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";

// The driver hands a connection on when the server has answered what it was
// sent. A query that is never sent, or an answer given to the wrong query,
// leaves the connection and everyone waiting for it stuck without an error.
// Each case here once did that; our driver patch closes them.

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("postgres-driver-queue");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await shared.admin`create table driver_queue_gate (value int)`;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

type Sql = postgres.Sql;
type Settled = { value: unknown } | { code: unknown };

async function withDriver(max: number, run: (sql: Sql) => Promise<void>, url = shared.adminUrl) {
  const sql = postgres(url, { max, onnotice() {} });
  try {
    await run(sql);
  } finally {
    await sql.end({ timeout: 0 });
  }
}

/** The first column of the first row, or the error code. */
const settled = (query: PromiseLike<readonly postgres.Row[]>): Promise<Settled> =>
  Promise.resolve(query).then(
    (rows) => ({ value: Object.values(rows[0]!)[0] }),
    (error: { code?: unknown }) => ({ code: error.code }),
  );

/** Runs with a database URL whose cancel requests reach the server `delay` ms late. */
async function withLateCancels(delay: number, run: (url: string) => Promise<void>) {
  const target = new URL(shared.adminUrl);
  const proxy = createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", async (first) => {
      client.pause();
      if (first.length === 16) await new Promise((resolve) => setTimeout(resolve, delay));
      const server = connect(Number(target.port), target.hostname);
      server.on("error", () => client.destroy());
      server.write(first);
      client.pipe(server).pipe(client);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = new URL(shared.adminUrl);
  url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  try {
    await run(url.href);
  } finally {
    proxy.close();
  }
}

const sent = () => new Promise((resolve) => setTimeout(resolve, 20));

const cancelled = { code: "57014" };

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

test("a cancel request that arrives after its query finished stops nothing else", async () => {
  await withLateCancels(150, (url) =>
    withDriver(
      1,
      async (sql) => {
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
      },
      url,
    ),
  );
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
        opened = settled(opening`select ${2}::int from (select count(*) from driver_queue_gate) g`);
      },
    });
    expect([first, await opened]).toEqual([{ value: 1 }, { value: 2 }]);
    await gate;
  });
}, 10_000);
