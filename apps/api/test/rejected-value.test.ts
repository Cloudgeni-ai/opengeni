import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  createDb,
  dbSql as sql,
  SessionCommandIdempotencyError,
  SessionControlConflictError,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { installFallbackHandlers } from "../src/http/fallback-handlers";

/** Values PostgreSQL refuses are the caller's 400 only when the caller sent them. */

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-rejected-value");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("rejected value tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function appFailingWith(run: (c: Context) => Promise<unknown>) {
  const app = new Hono();
  app.all("/x/:id?", async (c) => {
    await run(c);
    return c.json({ ok: true });
  });
  installFallbackHandlers(app, {} as ApiRouteDeps, new WeakMap(), () => undefined);
  return app;
}

const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });

async function refusal(response: Response) {
  const { error } = (await response.json()) as {
    error: { code: string; retryable: boolean; details?: { code?: string } };
  };
  return [response.status, error.code, error.retryable, error.details?.code];
}

describe("a number too large for its column", () => {
  const tooLarge = [400, "validation_failed", false, "number_out_of_range"];

  test("is a 400 when the body, query or path holds it", async () => {
    if (!client) return;
    const db = client.db;
    const app = appFailingWith(async (c) => {
      const value =
        c.req.query("after") ??
        c.req.param("id") ??
        ((await c.req.json()) as { deep: { v: number }[] }).deep[0]!.v;
      await db.execute(sql`select ${Number(value)}::integer`);
    });
    expect(
      await refusal(await app.request("http://x/x", post({ deep: [{ v: 2_147_483_648 }] }))),
    ).toEqual(tooLarge);
    expect(await refusal(await app.request("http://x/x?after=3000000000"))).toEqual(tooLarge);
    expect(await refusal(await app.request("http://x/x/3000000000"))).toEqual(tooLarge);
  }, 60_000);

  test("stays a server error when the server produced it", async () => {
    if (!client) return;
    const db = client.db;
    const app = appFailingWith(async (c) => {
      if (c.req.method === "POST") await c.req.json();
      await db.execute(sql`select ${3_000_000_000}::integer`);
    });
    expect((await app.request("http://x/x?after=1")).status).toBe(500);
    // Text that merely looks like the number was never bound as one.
    expect((await app.request("http://x/x", post({ v: 1, name: "3000000000" }))).status).toBe(500);
  }, 60_000);
});

describe("half of a surrogate pair bound for jsonb", () => {
  test("is a 400 when the request holds it, and a 500 when the server made it", async () => {
    if (!client) return;
    const db = client.db;
    const app = appFailingWith(async (c) => {
      await c.req.json();
      const json = c.req.query("server") ? '{"v":"\\ud800"}' : await c.req.text();
      try {
        await db.execute(sql`select ${json}::jsonb`);
      } catch (cause) {
        // Routes that wrap a failure keep it as the cause.
        throw new HTTPException(500, { message: "Interaction resource request failed", cause });
      }
    });
    expect(await refusal(await app.request("http://x/x", post({ v: "\ud800" })))).toEqual([
      400,
      "validation_failed",
      false,
      "malformed_unicode",
    ]);
    expect((await app.request("http://x/x?server=1", post({ v: "😀" }))).status).toBe(500);
  }, 60_000);
});

describe("conflicts a route does not map itself", () => {
  test("a reused operation key, a lost control race and a taken operation id are 409", async () => {
    const taken = new HTTPException(500, {
      message: "Interaction resource request failed",
      cause: new Error("Failed query", {
        cause: Object.assign(new Error("duplicate key value violates unique constraint"), {
          code: "23505",
          constraint_name: "interaction_resource_operations_pkey",
        }),
      }),
    });
    for (const [error, code] of [
      [new SessionCommandIdempotencyError(), "IDEMPOTENCY_KEY_REUSED"],
      [new SessionControlConflictError(), "CONTROL_CHANGED"],
      [taken, undefined],
    ] as const) {
      const app = appFailingWith(async () => {
        throw error;
      });
      expect(await refusal(await app.request("http://x/x", post({})))).toEqual([
        409,
        "conflict",
        false,
        code,
      ]);
    }
  });
});
