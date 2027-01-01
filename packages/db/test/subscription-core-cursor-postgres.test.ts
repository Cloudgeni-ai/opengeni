/** Several personal Cursor accounts on the shared core, on a real database. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { quotaCapacity } from "@opengeni/subscriptions";
import * as db from "../src";

setDefaultTimeout(180_000);
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof db.createDb> | null = null;
const encryptionKey = Buffer.alloc(32, 61);

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("subscription-core-cursor");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("A real database is required");
    return;
  }
  client = db.createDb(shared.appUrl);
});

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

test("a person connects two Cursor accounts, turns one off and signs one in again", async () => {
  // The undocumented number is shown, but never blocks or prefers an account.
  const quota = db.decodeCursorUsage({
    response: {
      billingCycleEnd: "4102444800000",
      planUsage: { autoPercentUsed: 120, apiPercentUsed: 3 },
    },
    observedAt: 1,
    refreshGeneration: 1,
  });
  expect(quota?.windows.map((window) => window.usedPercent)).toEqual([120, 3]);
  expect(quotaCapacity(quota, 2).kind).toBe("unknown");
  for (const response of [null, {}, { planUsage: {} }, { planUsage: { autoPercentUsed: "3" } }])
    expect(db.decodeCursorUsage({ response, observedAt: 1, refreshGeneration: 1 })).toBeNull();
  if (!client || !shared) return;
  const userId = `cursor-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const access = await db.ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Cursor fixture",
  });
  const accountId = access.workspaceGrants[0]!.accountId;
  await shared.admin`update subscription_settings set personal_connections_allowed = true
    where account_id = ${accountId}::uuid and workspace_id is null`;
  const [member] = await shared.admin<{ workspace: string }[]>`
    select personal_workspace_id::text as workspace from organization_memberships
    where account_id = ${accountId}::uuid and subject_id = ${subjectId} and status = 'active'`;
  const owner = { accountId, workspaceId: member!.workspace, subjectId };
  const signIn = (user: string, apiKey: string) => ({
    credential: { apiKey, expiresAtMs: Date.now() + 90 * 86_400_000 },
    userId: user,
    email: `${user}@example.test`,
    models: ["composer-2.5"],
  });
  const connect = (
    user: string,
    apiKey: string,
    reconnect?: { connectionId: string; expectedVersion: number },
  ) =>
    db.connectSubscriptionCoreCursorConnection(client!.db, {
      ...owner,
      encryptionKey,
      signIn: signIn(user, apiKey),
      ...(reconnect ? { reconnect } : {}),
    });

  const first = await connect("first", "key-first");
  const second = await connect("second", "key-second");
  expect([first.kind, second.kind]).toEqual(["connected", "connected"]);
  const accounts = await db.readCursorAccounts(client.db, owner);
  expect(accounts.map((account) => account.account_email).sort()).toEqual([
    "first@example.test",
    "second@example.test",
  ]);
  expect(accounts.every((a) => a.allowed_model_ids?.includes("cursor/composer-2.5"))).toBe(true);
  expect(JSON.stringify(accounts)).not.toContain("key-first");

  const off = accounts.find((account) => account.account_email === "first@example.test")!;
  await db.setSubscriptionCoreAllocator(client.db, db.SUBSCRIPTION_CORE_CURSOR, {
    ...owner,
    connectionId: off.id,
    enabled: false,
    expectedVersion: Number(off.allocator_version),
  });
  const after = await db.readCursorAccounts(client.db, owner);
  expect(after.filter((account) => account.allocator_enabled).map((a) => a.account_email)).toEqual([
    "second@example.test",
  ]);

  const again = after.find((account) => account.account_email === "second@example.test")!;
  const renewed = await connect("second", "key-renewed", {
    connectionId: again.id,
    expectedVersion: again.version!,
  });
  expect(renewed).toMatchObject({ kind: "connected", id: again.id });
  expect(await db.readCursorAccounts(client.db, owner)).toHaveLength(2);
});
