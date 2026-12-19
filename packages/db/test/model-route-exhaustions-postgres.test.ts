import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  claimModelRouteProbe,
  clearModelRouteExhaustion,
  createDb,
  ensureManagedAccessForUser,
  readEffectiveModelFallbackOrder,
  readModelRouteExhaustions,
  recordModelRouteExhaustion,
  type DbClient,
} from "../src";

// The organization-wide exhaustion state of API-key model routes, on the
// restricted runtime role the worker uses: skip, claim one probe, switch back.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "model-route-exhaustions",
    "model_route_exhaustions",
  );
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function organization() {
  const userId = `route-exhaustion-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Route exhaustion fixture",
  });
  return {
    accountId: access.workspaceGrants[0]!.accountId,
    workspaceId: access.workspaceGrants[0]!.workspaceId!,
  };
}

const MINUTE = 60_000;

test("an exhausted route is skipped, probed once after its cooldown, then cleared", async () => {
  if (!shared) return;
  const { accountId } = await organization();
  const db = client!.db;
  const routeIds = ["organization-openai", "organization-azure-openai"];
  expect(await readModelRouteExhaustions(db, { accountId, routeIds })).toEqual([]);

  const before = Date.now();
  const probeAfter = await recordModelRouteExhaustion(db, {
    accountId,
    routeId: "organization-openai",
    scope: "quota",
    cooldownMs: 5 * MINUTE,
  });
  expect(probeAfter.getTime()).toBeGreaterThan(before + 4 * MINUTE);
  expect(await readModelRouteExhaustions(db, { accountId, routeIds })).toEqual([
    { routeId: "organization-openai", probeAfter },
  ]);
  // In its cooldown no worker may probe it.
  const early = await claimModelRouteProbe(db, {
    accountId,
    routeId: "organization-openai",
    cooldownMs: 5 * MINUTE,
  });
  expect(early?.getTime()).toBe(probeAfter.getTime());

  // Due now: exactly one of two racing workers claims the probe.
  await shared.admin`update model_route_exhaustions set probe_after = now() - interval '1 second'
    where account_id = ${accountId}::uuid and route_id = 'organization-openai'`;
  const claims = await Promise.all(
    [0, 1].map(() =>
      claimModelRouteProbe(db, {
        accountId,
        routeId: "organization-openai",
        cooldownMs: 5 * MINUTE,
      }),
    ),
  );
  expect(claims.filter((claim) => claim === null)).toHaveLength(1);
  expect(claims.find((claim) => claim !== null)!.getTime()).toBeGreaterThan(Date.now());

  // A refused probe keeps when the route first ran out.
  const [first] = await shared.admin<{ exhausted_at: Date }[]>`
    select exhausted_at from model_route_exhaustions
    where account_id = ${accountId}::uuid and route_id = 'organization-openai'`;
  await recordModelRouteExhaustion(db, {
    accountId,
    routeId: "organization-openai",
    scope: "credits",
    cooldownMs: 5 * MINUTE,
  });
  const [again] = await shared.admin<{ exhausted_at: Date; scope: string }[]>`
    select exhausted_at, scope from model_route_exhaustions
    where account_id = ${accountId}::uuid and route_id = 'organization-openai'`;
  expect(again).toEqual({ exhausted_at: first!.exhausted_at, scope: "credits" });

  // The first request the route serves switches back.
  await clearModelRouteExhaustion(db, { accountId, routeId: "organization-openai" });
  expect(await readModelRouteExhaustions(db, { accountId, routeIds })).toEqual([]);
  expect(
    await claimModelRouteProbe(db, {
      accountId,
      routeId: "organization-openai",
      cooldownMs: 5 * MINUTE,
    }),
  ).toBeNull();
});

test("one organization's exhausted routes are invisible to another", async () => {
  if (!shared) return;
  const first = await organization();
  const second = await organization();
  const db = client!.db;
  await recordModelRouteExhaustion(db, {
    accountId: first.accountId,
    routeId: "organization-openai",
    scope: "quota",
    cooldownMs: 5 * MINUTE,
  });
  expect(
    await readModelRouteExhaustions(db, {
      accountId: second.accountId,
      routeIds: ["organization-openai"],
    }),
  ).toEqual([]);
  // Clearing in another organization's context touches nothing.
  await clearModelRouteExhaustion(db, {
    accountId: second.accountId,
    routeId: "organization-openai",
  });
  expect(
    await readModelRouteExhaustions(db, {
      accountId: first.accountId,
      routeIds: ["organization-openai"],
    }),
  ).toHaveLength(1);
});

test("the worker reads the workspace's effective fallback order, route entries included", async () => {
  if (!shared) return;
  const { accountId, workspaceId } = await organization();
  const db = client!.db;
  const order = {
    "organization-openai/*": ["organization-azure-openai/*"],
    "codex/model-a": ["claude/model-b"],
  };
  await shared.admin`update subscription_settings set fallback_order = ${shared.admin.json(order)}::jsonb
    where account_id = ${accountId}::uuid and workspace_id is null`;
  expect(await readEffectiveModelFallbackOrder(db, { accountId, workspaceId })).toEqual(order);
  // A workspace entry overrides the organization's entry for that key only.
  await shared.admin`insert into subscription_settings (account_id, workspace_id, fallback_order)
    values (${accountId}::uuid, ${workspaceId}::uuid,
      ${shared.admin.json({ "organization-openai/*": [] })}::jsonb)`;
  expect(await readEffectiveModelFallbackOrder(db, { accountId, workspaceId })).toEqual({
    ...order,
    "organization-openai/*": [],
  });
});
