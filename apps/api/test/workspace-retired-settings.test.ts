import { afterAll, beforeAll, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import { bootstrapWorkspace, createDb } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

// Retired workspace settings stay accepted so existing callers never break,
// even though nothing reads them any more.

const secret = "synthetic-retired-settings-delegation-secret";
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let app: ReturnType<typeof createApp>;
let grant: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-retired-settings");
  if (!acquired) throw new Error("PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Synthetic account",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Synthetic workspace",
    subjectId: `user:${id}`,
  });
  grant = access.workspaceGrants[0]!;
  app = createApp({
    settings: testSettings({ productAccessMode: "managed", delegationSecret: secret }),
    db: client.db,
    bus: new MemoryEventBus(),
  });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function settings(patch?: unknown) {
  const path = patch === undefined ? "" : "/settings";
  const token = await signDelegatedAccessToken(secret, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    permissions: ["workspace:read", "workspace:admin"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  return app.request(`http://test/v1/workspaces/${grant.workspaceId}${path}`, {
    method: patch === undefined ? "GET" : "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(patch === undefined ? {} : { body: JSON.stringify(patch) }),
  });
}

test("earlierTurnToolOutput is still accepted and stored, alongside real settings", async () => {
  for (const value of ["clear", "keep", null]) {
    const response = await settings({
      earlierTurnToolOutput: value,
      agentHumanInputEnabled: false,
    });
    expect(response.status).toBe(200);
  }
  expect((await settings({ earlierTurnToolOutput: "summarize" })).status).toBe(400);
  expect((await settings({ earlierTurnToolOutput: "clear" })).status).toBe(200);
  const read = await settings();
  expect(read.status).toBe(200);
  const body = (await read.json()) as { settings: Record<string, unknown> };
  const stored = body.settings;
  // The stored value is left as is; the other setting in the same patch applied.
  expect(stored.earlierTurnToolOutput).toBe("clear");
  expect(stored.agentHumanInputEnabled).toBe(false);
}, 30_000);
