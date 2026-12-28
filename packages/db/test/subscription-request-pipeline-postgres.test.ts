import { afterAll, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import type { SubscriptionCoreFailoverModel } from "../src/subscription-core/failover-world";
import { fakeApiKeyProvider } from "./fixtures/subscription-core-fake-api-key";
import {
  admitTestSubscriptionCoreProvider,
  testSubscriptionCoreProviderModules,
} from "./helpers/subscription-core-test-provider";

// Every model call reserves its request before it is sent and settles it after.
// The checks travel together, so each costs a few waits on the database instead
// of one per statement, in the order the locks have always been taken.

setDefaultTimeout(120_000);

const home = {
  ...fakeApiKeyProvider,
  adapter: {
    ...fakeApiKeyProvider.adapter,
    provider: "failover_home",
    modelPolicyProviderId: "home-wire",
    modelTier: () => "standard" as const,
  },
};
for (const [specifier, factory] of testSubscriptionCoreProviderModules(home))
  mock.module(specifier, factory);
const { failoverFixture } = await import("./helpers/subscription-core-failover-fixture");
const { placeSubscriptionCoreTurnWithFailover } = await import("../src/subscription-core/failover");
const { subscriptionCoreRequests } = await import("../src/subscription-core/requests");
const { createDb } = await import("../src");

const models: SubscriptionCoreFailoverModel[] = [
  {
    id: "home/model",
    provider: "failover_home",
    upstreamModelId: "home-upstream",
    reasoningLevels: ["low", "high"],
  },
];

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: ReturnType<typeof createDb>;
let fixture: ReturnType<typeof failoverFixture>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("subscription-request-pipeline");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await admitTestSubscriptionCoreProvider(shared.admin, home);
  fixture = failoverFixture(shared, [home], models);
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await fixture?.client.close();
  await proxy?.close();
  await shared?.release();
}, 60_000);

async function placedTurn() {
  const organization = await fixture.organization();
  await fixture.connection(organization, home);
  const work = await fixture.turn(organization);
  const placement = await placeSubscriptionCoreTurnWithFailover(fixture.client.db, home, work);
  if (placement.kind !== "run") throw new Error(`Not placed: ${placement.kind}`);
  const lease = {
    connectionId: placement.connectionId,
    holderId: work.holderId,
    generation: work.executionGeneration,
  };
  const attempt = {
    attemptId: work.attemptId,
    executionGeneration: work.executionGeneration,
  };
  return { work, lease, attempt };
}

const steps: [name: string, statement: RegExp][] = [
  ["begin", /^begin/i],
  ["scope", /^with parent as/i],
  ["authorize the session", /authorize_subscription_(ownerless_|service_)?session_access/],
  ["authorize personal use", /authorize_subscription_personal_placement_access/],
  ["read the turn", /session\.visibility\s+from sessions session/],
  ["lock the turn", /from session_turns[\s\S]*for share$/],
  ["fence earlier requests", /as unresolved$/],
  ["lock the binding", /from subscription_session_bindings[\s\S]*for update$/],
  ["lock the source", /pg_advisory_xact_lock_shared/],
  ["read the source", /from subscription_connections/],
  ["hold the lease", /for key share of lease/],
  ["reserve", /^insert into subscription_operation_leases/],
  ["settle", /^update subscription_operation_leases/],
  ["advance the cache clock", /^update subscription_session_bindings/],
  ["commit", /^commit/i],
];
const order = () =>
  proxy.statements().map((text) => {
    const step = steps.find(([, statement]) => statement.test(text.trim()));
    return step?.[0] ?? text.trim();
  });

test("a request is reserved and settled in few waits and in lock order", async () => {
  const { work, lease, attempt } = await placedTurn();
  const requests = subscriptionCoreRequests(home);
  const reserve = () =>
    requests.reserveSubscriptionCoreRequest(client.db, work.identity, lease, {
      requestId: crypto.randomUUID(),
      transportAttempt: 1,
      ...attempt,
    });
  const settle = (operation: { operationId: string }) =>
    requests.settleSubscriptionCoreRequest(client.db, work.identity, lease, {
      ...operation,
      ...attempt,
      outcome: "response_received",
    });
  // The first use of a connection also prepares each statement.
  await settle(await reserve());

  proxy.reset();
  const operation = await reserve();
  const reserving = { order: order(), flights: proxy.flights() };
  proxy.reset();
  await settle(operation);
  const settling = { order: order(), flights: proxy.flights() };

  expect(reserving.order).toEqual([
    "begin",
    "scope",
    "authorize the session",
    "read the turn",
    "lock the turn",
    "fence earlier requests",
    "lock the binding",
    "lock the source",
    "read the source",
    "hold the lease",
    "reserve",
    "advance the cache clock",
    "commit",
  ]);
  // BEGIN with the scope, access, the turn, the checks, the writes, COMMIT.
  // Access stays a wait of its own: a refused turn must not read the session.
  expect(reserving.flights).toBeLessThanOrEqual(6);
  expect(settling.order).toEqual([
    "begin",
    "scope",
    "authorize the session",
    "read the turn",
    "settle",
    "commit",
  ]);
  expect(settling.flights).toBeLessThanOrEqual(5);
});

test("a reservation settles the answered request before it in the same commit and waits", async () => {
  const { work, lease, attempt } = await placedTurn();
  const requests = subscriptionCoreRequests(home);
  const reserve = (answeredOperationIds?: string[], ref = lease) =>
    requests.reserveSubscriptionCoreRequest(client.db, work.identity, ref, {
      requestId: crypto.randomUUID(),
      transportAttempt: 1,
      ...attempt,
      ...(answeredOperationIds ? { answeredOperationIds } : {}),
    });
  const outcomes = async () =>
    Object.fromEntries(
      (
        await shared.admin<{ operation_id: string; request_outcome: string }[]>`
          select operation_id, request_outcome from subscription_operation_leases
          where turn_id = ${work.identity.turnId} and request_id is not null`
      ).map((row) => [row.operation_id, row.request_outcome]),
    );
  const first = (await reserve()).operationId;
  const second = (await reserve([first])).operationId;
  expect(await outcomes()).toEqual({ [first]: "response_received", [second]: "reserved" });

  proxy.reset();
  const third = (await reserve([second])).operationId;
  expect(order().slice(-5)).toEqual([
    "hold the lease",
    "settle",
    "reserve",
    "advance the cache clock",
    "commit",
  ]);
  expect(order().filter((step) => step === "begin")).toHaveLength(1);
  expect(proxy.flights()).toBeLessThanOrEqual(6);

  // A refused reservation settles nothing: the answer stays the attempt's own.
  await expect(reserve([third], { ...lease, holderId: "someone-else" })).rejects.toThrow(
    home.errors.leaseLost().message,
  );
  expect(await outcomes()).toEqual({
    [first]: "response_received",
    [second]: "response_received",
    [third]: "reserved",
  });

  // An outcome already decided is never overwritten by a later request.
  await requests.settleSubscriptionCoreRequest(client.db, work.identity, lease, {
    operationId: third,
    ...attempt,
    outcome: "refused",
  });
  const fourth = (await reserve([third])).operationId;
  expect((await outcomes())[third]).toBe("refused");
  expect((await outcomes())[fourth]).toBe("reserved");
});

test("a refused request writes nothing, and the connection serves the next one", async () => {
  const { work, lease, attempt } = await placedTurn();
  const requests = subscriptionCoreRequests(home);
  const request = { transportAttempt: 1, ...attempt };
  await expect(
    requests.reserveSubscriptionCoreRequest(client.db, work.identity, lease, {
      ...request,
      requestId: "replaced-attempt",
      attemptId: crypto.randomUUID(),
    }),
  ).rejects.toThrow(home.errors.leaseLost().message);
  await expect(
    requests.reserveSubscriptionCoreRequest(
      client.db,
      work.identity,
      { ...lease, holderId: "someone-else" },
      { ...request, requestId: "someone-else" },
    ),
  ).rejects.toThrow(home.errors.leaseLost().message);
  const rows = await shared.admin<{ request_id: string }[]>`
    select request_id from subscription_operation_leases
    where turn_id = ${work.identity.turnId} and request_id is not null`;
  expect(rows).toHaveLength(0);
  await requests.reserveSubscriptionCoreRequest(client.db, work.identity, lease, {
    ...request,
    requestId: "current",
  });
});
