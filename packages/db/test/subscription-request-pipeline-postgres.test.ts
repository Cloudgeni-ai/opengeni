import { afterAll, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import type { SubscriptionCoreFailoverModel } from "../src/subscription-core/failover-world";
import { fakeApiKeyProvider } from "./fixtures/subscription-core-fake-api-key";
import { refuseEachStatementOnce } from "./helpers/refuse-each-statement";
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
const { subscriptionCoreTurnActor } = await import("../src/subscription-core/turns");
const { askSubscriptionCoreAcceptedTurn } =
  await import("../src/subscription-core-placement-world");
const { createDb, rawRows, withRlsContext, withSessionRlsActorContext } =
  await import("../src/database");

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
  ["fence earlier requests", /as unresolved where /],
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
  // Everything it asks leaves with BEGIN, everything it writes with COMMIT.
  expect(reserving.flights).toBe(2);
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

test("a statement refused as stale repeats the reservation or settlement as a whole", async () => {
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
  let operation = await reserve();
  await refuseEachStatementOnce(proxy, async () => {
    await settle(operation);
    return async () => {
      operation = await reserve();
    };
  });
  await settle(operation);
  await refuseEachStatementOnce(proxy, async () => {
    operation = await reserve();
    return async () => await settle(operation);
  });
  // Every request is there once and settled: no repeat left another behind.
  const rows = await shared.admin<{ request_outcome: string; count: number }[]>`
    select request_outcome, count(*)::int as count from subscription_operation_leases
    where turn_id = ${work.identity.turnId} and request_id is not null group by 1`;
  expect(rows).toHaveLength(1);
  expect(rows[0]!.request_outcome).toBe("response_received");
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
  expect(proxy.flights()).toBe(2);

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

test("a turn without access reads and locks nothing", async () => {
  const { work, lease, attempt } = await placedTurn();
  const reserve = (identity: typeof work.identity) =>
    subscriptionCoreRequests(home).reserveSubscriptionCoreRequest(client.db, identity, lease, {
      requestId: "without-access",
      transportAttempt: 1,
      ...attempt,
    });
  const stranger = {
    ...work.identity,
    initiatingHumanSubjectId: "user:stranger",
    // Accepted for personal use too, so that every question is asked.
    acceptedAuthorityV2: {
      version: 2 as const,
      personal: [
        {
          provider: home.adapter.provider as "xai",
          ownerMembershipId: work.identity.sessionOwnerMembershipId!,
          authorityGeneration: 1,
        },
      ],
    },
  };

  // Everything a reservation locks is held elsewhere: it would wait if it tried.
  proxy.reset();
  await shared.admin.begin(async (holder) => {
    await holder`select 1 from session_turns where id = ${work.identity.turnId} for update`;
    await holder`select 1 from subscription_session_bindings
      where session_id = ${work.identity.sessionId} for update`;
    await holder`select 1 from subscription_leases
      where turn_id = ${work.identity.turnId} for update`;
    await holder`select pg_advisory_xact_lock(
      hashtextextended(${`subscription-refresh:${lease.connectionId}`}, 0))`;
    await expect(reserve(stranger)).rejects.toThrow(home.errors.accessLost().message);
  });
  const sent = proxy.statements();
  const access = sent.findIndex((text) => steps[2]![1].test(text));
  expect(access).toBe(2);
  expect(sent.at(-1)).toMatch(/^rollback/i);
  const questions = sent.slice(access + 1, -1);
  expect(questions).toHaveLength(8);
  expect(questions.filter((text) => steps[3]![1].test(text))).toHaveLength(1);
  for (const text of questions)
    expect(text).toContain("current_setting('opengeni.accepted_subscription_turn', true) = $");

  // What that condition does: PostgreSQL decides it before it opens the tables.
  const planned = async (identity: typeof work.identity) =>
    await withSessionRlsActorContext(subscriptionCoreTurnActor(identity), () =>
      withRlsContext(client.db, identity, async (tx) => {
        const { ask } = askSubscriptionCoreAcceptedTurn(identity);
        const [answer] = await rawRows<{ authorized: boolean }>(tx, ask.access);
        const plan = await rawRows<{ "QUERY PLAN": string }>(
          tx,
          sql`explain (analyze, costs off, timing off) ${ask.authority}`,
        );
        return { ...answer!, scans: plan.filter((row) => / on session/.test(row["QUERY PLAN"])) };
      }),
    );
  const refused = await planned(stranger);
  expect(refused.authorized).toBe(false);
  expect(refused.scans.length).toBeGreaterThanOrEqual(2);
  for (const row of refused.scans) expect(row["QUERY PLAN"]).toContain("(never executed)");
  const granted = await planned(work.identity);
  expect(granted.authorized).toBe(true);
  for (const row of granted.scans) expect(row["QUERY PLAN"]).toContain("actual rows=1");

  // Access, but not the authority the turn was accepted with.
  await expect(
    reserve({ ...work.identity, sessionOwnerMembershipId: crypto.randomUUID() }),
  ).rejects.toThrow("does not match its session");
  const rows = await shared.admin`
    select 1 from subscription_operation_leases
    where turn_id = ${work.identity.turnId} and request_id is not null`;
  expect(rows).toHaveLength(0);
});
