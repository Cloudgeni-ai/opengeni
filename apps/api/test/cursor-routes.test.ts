/** Connecting personal Cursor accounts through the engine service, on a real database. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createDb, CURSOR_USAGE_URL, ensureManagedAccessForUser } from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { registerCursorRoutes } from "../src/routes/cursor";

setDefaultTimeout(180_000);
const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const origin = "https://app.example.test";
const serviceKey = "ab".repeat(32);
const userId = `cursor-${crypto.randomUUID()}`;
const email = `${userId}@example.test`;
const sessionId = crypto.randomUUID();
const subjectId = `user:${userId}`;
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb> | null = null;
let workspaceId = crypto.randomUUID() as string;
let sharedWorkspaceId = "";
let signedIn = true;
let calls = 0;
let answer: unknown = { status: "pending" };
let usage: (key: string) => Response = () => new Response(null, { status: 503 });
let usageReads = 0;
const listed = new Map<string, string[]>();
let modelReads = 0;
const cursorUsageFetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    usageReads++;
    expect(String(input)).toBe(CURSOR_USAGE_URL);
    return usage(new Headers(init?.headers).get("authorization")!);
  },
  { abortAndJoin: async () => undefined },
);

const service = Bun.serve({
  port: 0,
  fetch(request) {
    calls++;
    expect(request.headers.get("authorization")).toBe(`Bearer ${serviceKey}`);
    if (new URL(request.url).pathname.endsWith("/cursor/models")) {
      modelReads++;
      const models = listed.get(request.headers.get("x-cursor-key")!);
      return models ? Response.json({ models }) : new Response(null, { status: 502 });
    }
    return new URL(request.url).pathname.endsWith("/take")
      ? Response.json(answer)
      : Response.json({ id: crypto.randomUUID(), url: "https://cursor.example.test/login" });
  },
});
afterAll(() => service.stop(true));

function routes(enabled = true, only?: string[]) {
  const deps = {
    bus: new MemoryEventBus(),
    workflowClient: {},
    objectStorage: null,
    documentIndexer: { indexDocument: async () => undefined },
    getDocumentServices: () => ({}),
    db: client?.db,
    githubStateSecret: "fixture-state-secret",
    cursorUsageFetch,
    settings: testSettings({
      productAccessMode: "managed",
      publicBaseUrl: origin,
      sandboxBackend: "none",
      betterAuthSecret: "cursor-route-secret-at-least-32-bytes",
      environmentsEncryptionKey: Buffer.alloc(32, 55).toString("base64"),
      cursorSubscriptionEnabled: enabled,
      cursorSubscriptionUserIds: only,
      localEnginesUrl: `http://127.0.0.1:${service.port}/v1`,
      localEnginesKey: serviceKey,
    }),
    managedAuth: {
      api: {
        getSession: async () => ({
          headers: new Headers(),
          response: signedIn
            ? {
                session: { id: sessionId, userId, expiresAt: new Date(Date.now() + 3_600_000) },
                user: { id: userId, email, name: "Owner" },
              }
            : null,
        }),
      },
    },
  } as never;
  const app = client ? createApp(deps) : new Hono();
  if (!client) registerCursorRoutes(app, deps);
  return async (path: string, method = "GET", body?: unknown, id = workspaceId, source = origin) =>
    await app.request(`${origin}/v1/workspaces/${id}/cursor${path}`, {
      method,
      headers: {
        cookie: "better-auth.session_token=owner",
        origin: source,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
}
const account = (user: string, models = ["composer-2.5"]) => ({
  status: "connected",
  account: {
    apiKey: `key-of-${user}`,
    expiresAtMs: Date.now() + 90 * 86_400_000,
    userId: user,
    email: `${user}@example.test`,
    models,
  },
});

test("nothing is reachable while Cursor is off", async () => {
  const request = routes(false);
  expect((await request("/accounts")).status).toBe(404);
  expect((await request("/connect/start", "POST", { scope: "user" })).status).toBe(404);
  expect((await request("/connect/poll", "POST", { connectToken: "x" })).status).toBe(404);
  expect((await request("/accounts/x", "DELETE")).status).toBe(404);
  expect(calls).toBe(0);
});

describe.skipIf(!realDb)("Cursor sign-in on the restricted PostgreSQL role", () => {
  beforeAll(async () => {
    shared = await acquireSharedTestDatabase("api-cursor-routes");
    if (!shared) throw new Error("PostgreSQL required");
    client = createDb(shared.appUrl);
    await shared.admin`insert into auth_users (id,name,email,email_verified) values (${userId},'Owner',${email},true)`;
    await shared.admin`insert into auth_identities (id,user_id,provider_id,account_id) values (${crypto.randomUUID()},${userId},'credential',${userId})`;
    const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
    await shared.admin`insert into auth_sessions (id,user_id,token,expires_at,identity_id,identity_revision,auth_revision)
      values (${sessionId}, ${userId}, ${crypto.randomUUID()}, now()+interval '1 hour', ${identity.identityId},
        ${identity.identityRevision},${identity.authRevision})`;
    const accountId = (
      await ensureManagedAccessForUser(client.db, { userId, email, name: "Owner" })
    ).defaultAccountId!;
    const [personal] = await shared.admin<{ id: string }[]>`
      select personal_workspace_id::text as id from organization_memberships
      where account_id=${accountId}::uuid and subject_id=${subjectId}`;
    workspaceId = personal!.id;
    const [other] = await shared.admin<{ id: string }[]>`
      insert into workspaces (account_id,name) values (${accountId}::uuid,'Shared') returning id::text as id`;
    sharedWorkspaceId = other!.id;
    await shared.admin`insert into workspace_memberships (account_id,workspace_id,subject_id,role,permissions)
      values (${accountId}::uuid,${sharedWorkspaceId}::uuid,${subjectId},'member','["workspace:read","connections:write"]'::jsonb)`;
    await shared.admin`insert into workspace_inference_controls (account_id,workspace_id) values (${accountId}::uuid,${sharedWorkspaceId}::uuid) on conflict do nothing`;
  });
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  });

  const start = async (accountId?: string) => {
    const response = await routes()("/connect/start", "POST", { scope: "user", accountId });
    expect(response.status).toBe(200);
    return (await response.json()) as { authorizationUrl: string; connectToken: string };
  };
  const poll = async (connectToken: string) =>
    (await (await routes()("/connect/poll", "POST", { connectToken })).json()) as {
      outcome: string;
    };
  const list = async () => {
    const text = await (await routes()("/accounts")).text();
    expect(text).not.toContain("key-of-");
    return JSON.parse(text).accounts as Array<Record<string, any>>;
  };

  test("waits for approval, then keeps two accounts side by side", async () => {
    const { authorizationUrl, connectToken } = await start();
    expect(authorizationUrl).toBe("https://cursor.example.test/login");
    answer = { status: "pending" };
    expect((await poll(connectToken)).outcome).toBe("pending");
    expect(await list()).toEqual([]);
    answer = account("first");
    expect((await poll(connectToken)).outcome).toBe("connected");
    answer = account("second");
    expect((await poll((await start()).connectToken)).outcome).toBe("connected");
    const accounts = await list();
    expect(accounts.map((entry) => entry.email).sort()).toEqual([
      "first@example.test",
      "second@example.test",
    ]);
    expect(accounts[0]!.models).toEqual([
      { id: "cursor/composer-2.5", label: expect.stringContaining("2.5") },
    ]);
  });

  test("lists each account also when its usage can't be read, then what is used of the month", async () => {
    expect((await list()).map((entry) => entry.usage)).toEqual([null, null]);
    // A failed reading is not tried again on every listing.
    const failed = usageReads;
    await list();
    expect(usageReads).toBe(failed);
    const clock = spyOn(Date, "now");
    const later = (ms: number) => clock.mockReturnValue(new Date().getTime() + ms);
    later(6 * 60_000);
    usage = (bearer) =>
      bearer === "Bearer key-of-first"
        ? Response.json({
            billingCycleEnd: "4102444800000",
            planUsage: { autoPercentUsed: 34.5, apiPercentUsed: 80, totalPercentUsed: 50 },
          })
        : Response.json({ planUsage: { renamed: 1 } });
    const used = async () =>
      Object.fromEntries((await list()).map((entry) => [entry.email, entry.usage]));
    const read = await used();
    expect(read["first@example.test"]).toMatchObject({
      windows: [
        { id: "month", usedPercent: 34.5, resetsAt: "2100-01-01T00:00:00.000Z" },
        { id: "month_other_models", usedPercent: 80, resetsAt: "2100-01-01T00:00:00.000Z" },
      ],
      exhaustedUntil: null,
    });
    expect(read["second@example.test"]).toBeNull();
    // A recent reading is not read again, and neither is a recent failure.
    const before = usageReads;
    expect((await used())["first@example.test"]).toEqual(read["first@example.test"]);
    expect(usageReads - before).toBe(0);
    clock.mockRestore();
  });

  test("a model Cursor adds to an account appears without another sign-in", async () => {
    const before = await list();
    const byEmail = (rows: typeof before, name: string) =>
      rows.find((entry) => entry.email === `${name}@example.test`)!;
    const clock = spyOn(Date, "now");
    try {
      clock.mockReturnValue(new Date().getTime() + 61 * 60_000);
      listed.set("key-of-first", ["composer-2.5", "gpt-6.3-astra", "claude-opus-5-6"]);
      // A spent allowance still rests its model after the list changed.
      const until = Date.now() + 10 * 86_400_000;
      const rested = await shared!.admin`update subscription_connection_quota set
          quota = jsonb_set(quota, '{modelCooldowns}', ${shared!.admin.json({ "cursor/composer-2.5": until })}::jsonb)
        where connection_id = ${byEmail(before, "first").id}::uuid returning connection_id`;
      expect(rested).toHaveLength(1);
      // An empty answer never takes the models away.
      listed.set("key-of-second", []);
      const after = await list();
      const first = byEmail(after, "first");
      expect(first.models.map((model: { id: string }) => model.id)).toEqual([
        "cursor/gpt-6.3-astra",
        "cursor/claude-opus-5-6",
        "cursor/composer-2.5",
      ]);
      expect(first).toMatchObject({
        id: byEmail(before, "first").id,
        label: byEmail(before, "first").label,
        status: "active",
        signedInAt: byEmail(before, "first").signedInAt,
        expiresAt: byEmail(before, "first").expiresAt,
        allocatorEnabled: byEmail(before, "first").allocatorEnabled,
      });
      expect(
        Object.fromEntries(
          first.models.map((model: Record<string, string>) => [model.id, model.limitedUntil]),
        ),
      ).toEqual({
        "cursor/gpt-6.3-astra": undefined,
        "cursor/claude-opus-5-6": undefined,
        "cursor/composer-2.5": new Date(until).toISOString(),
      });
      expect(byEmail(after, "second").models).toEqual(byEmail(before, "second").models);
      // Not asked again within the hour.
      const reads = modelReads;
      await list();
      expect(modelReads).toBe(reads);
    } finally {
      clock.mockRestore();
    }
  });

  test("a failed, empty or different sign-in changes nothing", async () => {
    const before = await list();
    answer = { status: "failed" };
    expect((await poll((await start()).connectToken)).outcome).toBe("failed");
    answer = account("third", []);
    expect((await poll((await start()).connectToken)).outcome).toBe("no_models");
    const first = before.find((entry) => entry.email === "first@example.test")!;
    answer = account("stranger");
    expect((await poll((await start(first.id)).connectToken)).outcome).toBe("other_account");
    expect((await list()).map((entry) => entry.id).sort()).toEqual(
      before.map((entry) => entry.id).sort(),
    );
  });

  test("a list of people keeps everyone else out", async () => {
    const before = calls;
    const others = routes(true, ["someone-else"]);
    expect((await others("/accounts")).status).toBe(404);
    expect((await others("/connect/start", "POST", { scope: "user" })).status).toBe(404);
    expect(calls).toBe(before);
    expect((await routes(true, ["someone-else", userId])("/accounts")).status).toBe(200);
  });

  test("needs the signed-in owner, the same site and the same workspace", async () => {
    const { connectToken } = await start();
    answer = account("first");
    const request = routes();
    const body = { connectToken };
    expect((await request("/connect/poll", "POST", body, sharedWorkspaceId)).status).toBe(400);
    expect(
      (await request("/connect/poll", "POST", body, workspaceId, "https://other.test")).status,
    ).toBe(403);
    signedIn = false;
    try {
      expect((await request("/accounts")).status).toBe(401);
      expect((await request("/connect/poll", "POST", body)).status).toBe(401);
    } finally {
      signedIn = true;
    }
  });

  test("only a config read for a workspace says whether a limited Cursor is offered to you", async () => {
    const offered = async (only: string[] | undefined, query: string) =>
      (
        (await (await routes(true, only)(`/../../../config/client${query}`)).json()) as {
          cursorSubscriptionEnabled?: boolean;
        }
      ).cursorSubscriptionEnabled;
    const mine = `?workspaceId=${workspaceId}`;
    expect(await offered(undefined, "")).toBe(true);
    expect(await offered([userId], "")).toBeUndefined();
    expect(await offered([userId], mine)).toBe(true);
    expect(await offered(["someone-else"], mine)).toBeUndefined();
  });

  test("renames, turns off and disconnects one account only", async () => {
    usage = () => new Response(null, { status: 503 });
    const [one, two] = await list();
    const request = routes();
    expect((await request(`/accounts/${one!.id}`, "PATCH", { label: "Work" })).status).toBe(200);
    const off = await request(`/accounts/${one!.id}/allocator`, "PATCH", {
      enabled: false,
      expectedVersion: one!.allocatorVersion,
    });
    expect(off.status).toBe(200);
    expect((await list()).find((entry) => entry.id === one!.id)).toMatchObject({
      label: "Work",
      allocatorEnabled: false,
    });
    expect((await request(`/accounts/${one!.id}`, "DELETE")).status).toBe(200);
    expect((await list()).map((entry) => entry.id)).toEqual([two!.id]);
  });
});
