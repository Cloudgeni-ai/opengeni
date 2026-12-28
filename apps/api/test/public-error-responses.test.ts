import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ObjectStorageDependency, SessionWorkflowClient } from "@opengeni/core";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createApp, type AppDependencies } from "../src/app";

// Requests a caller got wrong answered a retryable 5xx. Each is exercised
// through the whole API against PostgreSQL as the restricted application
// role, next to the real server failures that must stay 5xx.
const DELEGATION_SECRET = "public-error-responses-delegation";
const SLACK_SIGNING_SECRET = "public-error-responses-slack";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("public-error-responses");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("public error response tests require PostgreSQL");
    }
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
  const noop = async () => undefined;
  app = createApp({
    db: client.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: DELEGATION_SECRET,
      slackSigningSecret: SLACK_SIGNING_SECRET,
    }),
    objectStorage: {
      getObjectBytes: async () => null,
      headObject: async () => null,
    } as unknown as ObjectStorageDependency,
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
  } as unknown as AppDependencies);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `errors-account-${suffix}`,
    accountName: "Errors account",
    workspaceExternalSource: "test",
    workspaceExternalId: `errors-workspace-${suffix}`,
    workspaceName: "Errors workspace",
    subjectId: `errors-subject-${suffix}`,
  });
  return access.workspaceGrants[0]!;
}

/** Run with the application role unable to read `workspaces` at all. */
async function withoutWorkspaceRead(run: () => Promise<void>) {
  await shared!.admin`revoke select on workspaces from opengeni_app`;
  try {
    await run();
  } finally {
    await shared!.admin`grant select on workspaces to opengeni_app`;
  }
}

const assetPath = (workspaceId: string) =>
  `/v1/app-assets/${workspaceId}/${crypto.randomUUID()}/${"t".repeat(32)}/app.js`;
const webhookPath = (workspaceId: string) =>
  `/v1/webhooks/apps/${workspaceId}/${crypto.randomUUID()}`;
const deliver = (path: string) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer unknown" },
    body: "{}",
  });

describe("a public address whose workspace is gone", () => {
  test("app assets answer the same uncached 404 as an unknown version", async () => {
    if (!shared) return;
    const { workspaceId } = await fixture();
    const answers = [];
    for (const id of [workspaceId, crypto.randomUUID()]) {
      const response = await app.request(assetPath(id));
      const { error } = (await response.json()) as { error: Record<string, unknown> };
      answers.push({
        status: response.status,
        cache: response.headers.get("cache-control"),
        error: { ...error, requestId: null },
      });
    }
    expect(answers[0]).toMatchObject({ status: 404, error: { message: "File not found" } });
    expect(answers[1]).toEqual(answers[0]);
  }, 60_000);

  test("an app webhook answers the same 404 as an unknown webhook", async () => {
    if (!shared) return;
    const { workspaceId } = await fixture();
    for (const id of [workspaceId, crypto.randomUUID()]) {
      const response = await deliver(webhookPath(id));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not found" });
    }
  }, 60_000);

  test("a database that refuses the read stays a server error", async () => {
    if (!shared) return;
    const { workspaceId } = await fixture();
    await withoutWorkspaceRead(async () => {
      for (const id of [workspaceId, crypto.randomUUID()]) {
        expect((await app.request(assetPath(id))).status).toBe(500);
        expect((await deliver(webhookPath(id))).status).toBe(500);
      }
    });
  }, 60_000);
});

describe("Slack bodies that are not UTF-8", () => {
  const timestamp = () => String(Math.floor(Date.now() / 1000));
  const send = (route: string, body: Uint8Array, signature?: string) => {
    const at = timestamp();
    return app.request(`/v1/integrations/slack/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": at,
        "x-slack-signature":
          signature ??
          `v0=${createHmac("sha256", SLACK_SIGNING_SECRET).update(`v0:${at}:`).update(body).digest("hex")}`,
      },
      body: body as unknown as BodyInit,
    });
  };

  for (const route of ["events", "interactions", "commands"]) {
    test(`${route} answers 400, signed or not, and still checks the signature of readable text`, async () => {
      if (!shared) return;
      const undecodable = new Uint8Array([...new TextEncoder().encode("marker="), 0xff, 0xfe]);
      for (const signature of [undefined, `v0=${"0".repeat(64)}`]) {
        const response = await send(route, undecodable, signature);
        const text = await response.text();
        expect(response.status, text).toBe(400);
        expect(JSON.parse(text)).toMatchObject({
          error: { message: "invalid Slack request body", retryable: false },
        });
        expect(text).not.toContain("marker");
      }
      const readable = new TextEncoder().encode("text=bl%C3%A5b%C3%A6r blåbær");
      expect((await send(route, readable, `v0=${"0".repeat(64)}`)).status).toBe(401);
    }, 60_000);
  }

  test("a signed readable event is still answered", async () => {
    if (!shared) return;
    const body = JSON.stringify({ type: "url_verification", challenge: "blåbær" });
    const response = await send("events", new TextEncoder().encode(body));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: "blåbær" });
  }, 60_000);
});

describe("HEAD on a session", () => {
  const allowed = {
    "": "GET, PATCH, DELETE",
    "/events": "GET, POST",
    "/goal": "GET, PATCH, DELETE",
    "/composer-draft": "GET, PUT",
    "/queue": "GET",
  };

  async function setup() {
    const grant = await fixture();
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "head fixture",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const authorization = `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      permissions: ["sessions:read"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`;
    const url = (sessionId: string, suffix: string) =>
      `/v1/workspaces/${grant.workspaceId}/sessions/${sessionId}${suffix}`;
    return { session, authorization, url };
  }

  test("is a 405 naming the methods, whether or not the session exists", async () => {
    if (!shared) return;
    const { session, authorization, url } = await setup();
    for (const [suffix, allow] of Object.entries(allowed)) {
      for (const sessionId of [session.id, crypto.randomUUID()]) {
        const response = await app.request(url(sessionId, suffix), {
          method: "HEAD",
          headers: { authorization },
        });
        expect({
          suffix,
          status: response.status,
          allow: response.headers.get("allow"),
          body: await response.text(),
        }).toEqual({ suffix, status: 405, allow, body: "" });
      }
    }
  }, 60_000);

  test("the sign-in and workspace gates still answer everyone else first", async () => {
    if (!shared) return;
    const { session, url } = await setup();
    const outsider = await setup();
    for (const suffix of Object.keys(allowed)) {
      for (const sessionId of [session.id, crypto.randomUUID()]) {
        const anonymous = await app.request(url(sessionId, suffix), { method: "HEAD" });
        const stranger = await app.request(url(sessionId, suffix), {
          method: "HEAD",
          headers: { authorization: outsider.authorization },
        });
        expect({ suffix, anonymous: anonymous.status, stranger: stranger.status }).toEqual({
          suffix,
          anonymous: 401,
          stranger: 403,
        });
        expect(anonymous.headers.get("allow")).toBeNull();
        expect(stranger.headers.get("allow")).toBeNull();
      }
    }
  }, 60_000);

  test("names the same methods when a host mounts the API under a prefix", async () => {
    if (!shared) return;
    const { session, authorization, url } = await setup();
    const hosts = [new Hono().route("/geni", app), new Hono().mount("/geni", app.fetch)];
    for (const host of hosts) {
      const response = await host.request(`/geni${url(session.id, "/goal")}`, {
        method: "HEAD",
        headers: { authorization },
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe(allowed["/goal"]);
    }
  }, 60_000);

  test("leaves reads and every other unclassified request as they were", async () => {
    if (!shared) return;
    const { session, authorization, url } = await setup();
    const read = await app.request(url(session.id, ""), { headers: { authorization } });
    expect(read.status).toBe(200);
    expect((await app.request(url(session.id, ""))).status).toBe(401);
    for (const suffix of ["/turns", "/events/stream", "/lineage"]) {
      const response = await app.request(url(session.id, suffix), {
        method: "HEAD",
        headers: { authorization },
      });
      expect({ suffix, status: response.status }).toEqual({ suffix, status: 503 });
      expect(response.headers.get("allow")).toBeNull();
    }
    const malformed = await app.request(url("not-a-session", ""), {
      method: "HEAD",
      headers: { authorization },
    });
    expect(malformed.status).toBe(404);
  }, 60_000);
});
