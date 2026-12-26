import { afterAll, beforeAll, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  reconcileAttachedBrowserInventory,
  type DbClient,
} from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { Hono } from "hono";
import postgres from "postgres";
import { installFallbackHandlers } from "../src/http/fallback-handlers";
import { registerBrowserSessionRoutes } from "../src/routes/browser-sessions";

// Opening a browser with a connected machine's id as the deviceId: the refusal
// says so only to someone who can use that machine. Real schema and roles.
const SECRET = "machine-as-attached-browser-delegation-secret";
let shared: SharedTestDatabase;
let client: DbClient;
let runtime: ReturnType<typeof postgres>;
let app: Hono;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("machine-as-attached-browser");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  runtime = postgres(shared.appUrl, { max: 2, prepare: false, onnotice: () => undefined });
  app = new Hono();
  const deps = {
    db: client.db,
    settings: testSettings({ productAccessMode: "managed", delegationSecret: SECRET }),
    managedAuth: null,
  } as unknown as ApiRouteDeps;
  registerBrowserSessionRoutes(app, deps);
  // The real error answer, which cuts a long message off.
  installFallbackHandlers(app, deps, new WeakMap(), () => undefined);
}, 180_000);

afterAll(async () => {
  await runtime?.end({ timeout: 5 }).catch(() => undefined);
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

async function workspace() {
  const userId = `machine-owner-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Machine owner",
  });
  const grant = access.workspaceGrants.find(
    (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
  );
  if (!grant) throw new Error("owner has no shared workspace grant");
  const memberId = `workspace-member-${crypto.randomUUID()}`;
  await ensureManagedAccessForUser(client.db, {
    userId: memberId,
    email: `${memberId}@example.test`,
    name: "Workspace member",
  });
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId };
  const chat = await createSession(client.db, {
    ...scope,
    initialMessage: "Use my Chrome",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  });
  return { ...scope, sessionId: chat.id, owner: `user:${userId}`, member: `user:${memberId}` };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

/** A live machine of the owner's, with these connected Chrome profiles. */
async function machine(
  target: Workspace,
  input: { name: string; scope: "user" | "workspace"; profiles: string[]; browser?: string },
) {
  const [created] = (await runtime.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${target.accountId}, true),
      set_config('opengeni.workspace_id', ${target.workspaceId}, true),
      set_config('opengeni.subject_id', ${target.owner}, true)`;
    return await tx`
      select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
      from finalize_scoped_enrollment(
        ${target.accountId}::uuid, ${target.workspaceId}::uuid, ${input.scope},
        ${`ed25519:${crypto.randomUUID()}`}, true, false, 'macos', 'arm64', ${input.name}, false)`;
  })) as unknown as Array<{ enrollmentId: string; sandboxId: string }>;
  const { enrollmentId, sandboxId } = created!;
  await shared.admin`
    update enrollments set connection_instance_id = 'connection-1',
      connection_lease_expires_at = now() + interval '1 hour', workspace_root = '/srv/workspace'
    where id = ${enrollmentId}`;
  const deviceIds = input.profiles.map(() => crypto.randomUUID());
  if (deviceIds.length > 0) {
    await reconcileAttachedBrowserInventory(client.db, {
      accountId: target.accountId,
      workspaceId: target.workspaceId,
      enrollmentId,
      snapshot: {
        bridgeGeneration: "bridge-1",
        revision: 1,
        devices: deviceIds.map((id, index) => ({
          id,
          name: input.browser ?? "Chrome",
          profileLabel: input.profiles[index]!,
          browserName: "Google Chrome",
          browserVersion: "151.0.7922.108",
          extensionVersion: "1.0.0",
          platform: "macos",
          architecture: "arm64",
          connectionGeneration: "extension-1",
          inventoryRevision: 1,
          tabCount: 1,
          capabilities: {
            tabInventory: true,
            debuggerAttachment: true,
            semanticObservation: true,
            screenshots: true,
            liveFrames: true,
            humanInput: true,
            diagnostics: true,
            rawCdp: false,
            linkedComputer: true,
          },
        })),
      },
    });
  }
  return { enrollmentId, sandboxId, deviceIds };
}

async function open(target: Workspace, subjectId: string, deviceId: string) {
  const token = await signDelegatedAccessToken(SECRET, {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    subjectId,
    principalKind: "human_session",
    permissions: ["sessions:read", "sessions:create", "sessions:control"],
    exp: Math.floor(Date.now() / 1000) + 600,
  });
  const response = await app.request(
    `http://x/v1/workspaces/${target.workspaceId}/browser-sessions`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        sessionId: target.sessionId,
        headless: false,
        placement: { kind: "attached_device", deviceId },
      }),
    },
  );
  const { error } = (await response.json()) as { error: { message: string } };
  return { status: response.status, text: error.message };
}

const notABrowser = (name: string) =>
  `This deviceId is the connected machine "${name}", not an attached browser. `;
const managedInstead = (sandboxId: string) =>
  `To open a managed browser on that machine, use placement kind connected_machine with sandboxId ${sandboxId}; this chat then runs there too. `;
const noneConnected =
  "No attached browser you can use is connected right now. Leave out deviceId to get the steps for connecting one.";

test("a machine's id given as a deviceId names the machine and the browsers to use", async () => {
  const target = await workspace();
  const laptop = await machine(target, { name: "Laptop", scope: "user", profiles: ["Work"] });
  const server = await machine(target, { name: "Server", scope: "workspace", profiles: [] });
  const browser = `"Chrome" ("Work") on "Laptop", deviceId ${laptop.deviceIds[0]}`;
  const laptopAnswer = {
    status: 404,
    text: `${notABrowser("Laptop")}${managedInstead(laptop.sandboxId)}Attached browsers you can use: ${browser}.`,
  };
  expect(await open(target, target.owner, laptop.sandboxId)).toEqual(laptopAnswer);
  expect(await open(target, target.owner, laptop.enrollmentId)).toEqual(laptopAnswer);
  expect(await open(target, target.owner, server.sandboxId)).toEqual({
    status: 404,
    text: `${notABrowser("Server")}${managedInstead(server.sandboxId)}Attached browsers you can use: ${browser}.`,
  });
  // The machine's own browser comes first, and the two are named whole.
  const desktop = await machine(target, { name: "Desktop", scope: "user", profiles: ["Home"] });
  for (const [wanted, first, second] of [
    [laptop, laptop, desktop],
    [desktop, desktop, laptop],
  ] as const) {
    const { text } = await open(target, target.owner, wanted.sandboxId);
    expect(text).toEndWith(`${second.deviceIds[0]}.`);
    expect(text.indexOf(first.deviceIds[0]!)).toBeGreaterThan(0);
    expect(text.indexOf(first.deviceIds[0]!)).toBeLessThan(text.indexOf(second.deviceIds[0]!));
  }
});

test("the answer never cuts off an id, however many browsers and however long the names", async () => {
  for (const [name, browser, label] of [
    ["office-mac-mini", "Google Chrome", "Work"],
    ["ø".repeat(200), "🙂".repeat(50), "é".repeat(90)],
  ] as const) {
    const target = await workspace();
    const profiles = Array.from({ length: 6 }, (_, index) => `${label} ${index}`);
    const own = await machine(target, { name, scope: "user", profiles, browser });
    const { text } = await open(target, target.owner, own.sandboxId);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(512);
    expect(text).toContain(`with sandboxId ${own.sandboxId}; `);
    const named = [...text.matchAll(/, deviceId ([^\s;.]+)/gu)].map((match) => match[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const id of named) expect(own.deviceIds).toContain(id);
    expect(text).toEndWith(`; and ${6 - named.length} more.`);
  }
});

test("an id the caller can't use as a machine is refused like an unknown one", async () => {
  const target = await workspace();
  const personal = await machine(target, { name: "Laptop", scope: "user", profiles: ["Work"] });
  const team = await machine(target, { name: "Server", scope: "workspace", profiles: [] });
  const refused = await open(target, target.owner, crypto.randomUUID());
  expect(refused).toEqual({ status: 404, text: "Attached browser not found" });
  // The owner's personal machine, and its browser, for someone else.
  for (const id of [personal.sandboxId, personal.enrollmentId, personal.deviceIds[0]!])
    expect(await open(target, target.member, id)).toEqual(refused);
  // A machine both can use; the owner's browser is not named to the other.
  expect(await open(target, target.member, team.sandboxId)).toEqual({
    status: 404,
    text: `${notABrowser("Server")}${noneConnected}`,
  });
  // A machine of another organization, and one that was removed.
  const elsewhere = await workspace();
  const foreign = await machine(elsewhere, {
    name: "Elsewhere",
    scope: "workspace",
    profiles: ["Work"],
  });
  expect(await open(target, target.owner, foreign.sandboxId)).toEqual(refused);
  await shared.admin`
    update enrollments set status = 'revoked', revoked_at = now(), connection_instance_id = null,
      connection_lease_expires_at = null
    where id = ${team.enrollmentId}`;
  expect(await open(target, target.owner, team.sandboxId)).toEqual(refused);
});
