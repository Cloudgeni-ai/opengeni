import { afterAll, beforeAll, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  prepareBrowserSessionCreate,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { Hono } from "hono";
import { registerBrowserSessionRoutes } from "../src/routes/browser-sessions";

const SECRET = "browser-downloads-refusals-test-secret";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: Hono;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("browser-downloads-refusals");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    return;
  }
  client = createDb(shared.appUrl, { max: 2 });
  app = new Hono();
  registerBrowserSessionRoutes(app, {
    settings: testSettings({ productAccessMode: "managed", delegationSecret: SECRET }),
    db: client.db,
    bus: new MemoryEventBus(),
    objectStorage: null,
  } as unknown as ApiRouteDeps);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

test("downloads of a missing browser are a 404, and of one that is not running a 409", async () => {
  if (!shared) return;
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `downloads-account-${suffix}`,
    accountName: "Downloads account",
    workspaceExternalSource: "test",
    workspaceExternalId: `downloads-workspace-${suffix}`,
    workspaceName: "Downloads workspace",
    subjectId: `downloads-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "download fixture",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const { session: browser } = await prepareBrowserSessionCreate(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    operationId: crypto.randomUUID(),
    associatedSessionId: session.id,
    actorSubjectId: grant.subjectId,
    name: "Not running",
    initialUrl: "https://example.com/",
    placement: { kind: "sandbox_group", sandboxGroupId: session.sandboxGroupId },
    driverId: "opengeni.cdp.v1",
    engine: "chromium",
    headless: true,
    identityId: null,
    baseRevisionId: null,
  });
  const authorization = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    permissions: ["sessions:read"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
  for (const [browserSessionId, expected] of [
    [crypto.randomUUID(), 404],
    [browser.id, 409],
  ] as const) {
    for (const path of ["downloads", `downloads/${crypto.randomUUID()}`]) {
      const response = await app.request(
        `/v1/workspaces/${grant.workspaceId}/browser-sessions/${browserSessionId}/${path}`,
        { headers: { authorization } },
      );
      expect({ path, status: response.status }).toEqual({ path, status: expected });
    }
  }
}, 60_000);
