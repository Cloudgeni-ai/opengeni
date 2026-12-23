import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDb, dbSql as sql, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { Hono, type Context } from "hono";
import { nullCharacterHttpError } from "../src/http/null-character";

/**
 * PostgreSQL text cannot hold U+0000. A chat title or a search containing one
 * failed on its statement and answered a retryable 500; it is the caller's 400.
 */

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-null-character");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("null character tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function appFailingWith(run: (c: Context) => Promise<unknown>) {
  const app = new Hono();
  app.all("/x", async (c) => {
    await run(c);
    return c.json({ ok: true });
  });
  app.onError(async (error, c) => {
    const mapped = await nullCharacterHttpError(error, c);
    return mapped
      ? c.json({ code: mapped.code, retryable: mapped.retryable }, mapped.status as 400)
      : c.json({ code: "internal" }, 500);
  });
  return app;
}

const refused = { code: "validation_failed", retryable: false };

describe("a null character in the request", () => {
  test("PostgreSQL's real refusals become a 400 when the request holds the character", async () => {
    if (!client) return;
    const db = client.db;
    const text = appFailingWith(async (c) => {
      const value =
        c.req.method === "GET" ? c.req.query("q")! : ((await c.req.json()) as { v: string }).v;
      await db.execute(sql`select ${value}::text`);
    });
    const search = await text.request("http://x/x?q=a%00b");
    expect(search.status).toBe(400);
    expect(await search.json()).toMatchObject(refused);
    const body = await text.request("http://x/x", {
      method: "POST",
      body: JSON.stringify({ v: "a\u0000b" }),
    });
    expect(body.status).toBe(400);

    const json = appFailingWith(async (c) => {
      await db.execute(sql`select ${await c.req.text()}::jsonb->>'v'`);
    });
    const escaped = await json.request("http://x/x", {
      method: "POST",
      body: JSON.stringify({ v: "a\u0000b" }),
    });
    expect(escaped.status).toBe(400);
  }, 60_000);

  test("a null character the server produced stays a server error", async () => {
    if (!client) return;
    const db = client.db;
    const app = appFailingWith(async (c) => {
      if (c.req.method === "POST") await c.req.text();
      await db.execute(sql`select ${"stored\u0000text"}::text`);
    });
    expect((await app.request("http://x/x")).status).toBe(500);
    expect((await app.request("http://x/x", { method: "POST", body: '{"v":"ok"}' })).status).toBe(
      500,
    );
  }, 60_000);

  test("other errors are untouched", async () => {
    const other = Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0xff'), {
      code: "22021",
    });
    for (const error of [other, new Error("boom")]) {
      const app = appFailingWith(async () => {
        throw error;
      });
      expect((await app.request("http://x/x?q=%00")).status).toBe(500);
    }
  });
});
