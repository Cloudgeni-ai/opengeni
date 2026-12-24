import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { createConnection, createServer, type Socket } from "node:net";

import { createDb, rawRows } from "../src/database";

// A pooler or a server that restarts closes connections a pool still holds. A
// transaction that has not begun yet moves to the next one; one that has begun
// never runs twice.

let shared: SharedTestDatabase;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("reopen");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);
afterAll(async () => {
  await shared?.release();
});

/** What a server or PgBouncer sends a client before it closes its connection. */
function goodbye(message: string, code: string): Buffer {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${message}\0\0`);
  const header = Buffer.alloc(5);
  header.write("E");
  header.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([header, fields]);
}

/** Passes everything on, except that it drops a connection that sends `text`. */
async function startCutter() {
  let cuts: { text: string; times: number; message?: string | undefined; code: string } | undefined;
  let made = 0;
  const target = new URL(shared.adminUrl);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port) });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
    }
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    upstream.pipe(client);
    client.on("data", (chunk) => {
      if (cuts && cuts.times > 0 && chunk.toString("latin1").toLowerCase().includes(cuts.text)) {
        cuts.times -= 1;
        made += 1;
        if (cuts.message) client.end(goodbye(cuts.message, cuts.code));
        else client.destroy();
        return;
      }
      upstream.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(shared.adminUrl);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as { port: number }).port);
  return {
    url: url.toString(),
    cut(text: string, times: number, message?: string, code = "08P01") {
      made = 0;
      cuts = { text, times, message, code };
    },
    made: () => made,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("a transaction moves to another connection only before it has begun", async () => {
  const cutter = await startCutter();
  const client = createDb(cutter.url, { max: 2, rlsStrategy: "scoped" });
  try {
    await client.db.execute(sql`create table reopen_probe (id int primary key, note text)`);
    let entered = 0;
    const insert = (id: number) =>
      client.db.transaction(async (tx) => {
        entered += 1;
        await tx.execute(sql`insert into reopen_probe values (${id})`);
      });
    const ids = async () =>
      (await rawRows<{ id: number }>(client.db, sql`select id from reopen_probe order by id`)).map(
        (row) => row.id,
      );

    // Lost before BEGIN was answered: the caller never notices.
    cutter.cut("begin", 1);
    await insert(1);
    expect(cutter.made()).toBe(1);
    expect(entered).toBe(1);
    expect(await ids()).toEqual([1]);

    // Lost inside: the caller learns of it, and its work ran once.
    entered = 0;
    cutter.cut("values (2, 'inside')", 1);
    await expect(
      client.db.transaction(async (tx) => {
        entered += 1;
        // Not prepared yet, so its text travels.
        await tx.execute(sql`insert into reopen_probe values (2, 'inside')`);
      }),
    ).rejects.toThrow();
    expect(cutter.made()).toBe(1);
    expect(entered).toBe(1);

    // Lost at COMMIT, where the outcome is unknown: never repeated.
    entered = 0;
    cutter.cut("commit", 1);
    await expect(insert(3)).rejects.toThrow();
    expect(cutter.made()).toBe(1);
    expect(entered).toBe(1);
    expect(await ids()).toEqual([1]);

    // Every connection of the pool can be dead, and the one after them works.
    entered = 0;
    cutter.cut("begin", 2);
    await insert(5);
    expect(cutter.made()).toBe(2);
    expect(entered).toBe(1);

    // PgBouncer says why before it closes, which must not become the caller's error.
    for (const [index, message] of ["client_idle_timeout", "query_wait_timeout"].entries()) {
      entered = 0;
      cutter.cut("begin", 1, message);
      await insert(10 + index);
      expect(cutter.made()).toBe(1);
      expect(entered).toBe(1);
    }
    expect(await ids()).toEqual([1, 5, 10, 11]);

    // PostgreSQL can stop while the connection for a transaction is logging in.
    const fresh = createDb(cutter.url, { max: 1, rlsStrategy: "scoped" });
    try {
      entered = 0;
      cutter.cut("application_name", 1, "terminating connection", "57P01");
      await fresh.db.transaction(async (tx) => {
        entered += 1;
        await tx.execute(sql`insert into reopen_probe values (20)`);
      });
      expect(cutter.made()).toBe(1);
      expect(entered).toBe(1);
      expect(await ids()).toEqual([1, 5, 10, 11, 20]);
    } finally {
      await fresh.close();
    }

    // A server that keeps dropping connections fails the caller.
    entered = 0;
    cutter.cut("begin", 100);
    await expect(insert(4)).rejects.toThrow();
    expect(cutter.made()).toBe(3);
    expect(entered).toBe(0);
  } finally {
    await client.close();
    await cutter.close();
  }
}, 60_000);
