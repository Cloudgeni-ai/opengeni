/**
 * A used Claude limit reset frees the chats that waited for it, on real
 * PostgreSQL as the application role. Claude's answers are scripted: after a
 * full reset its usage answer leaves out the five-hour window altogether.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { encryptEnvironmentValue } from "../src/environment-crypto";
import { failoverFixture } from "./helpers/subscription-core-failover-fixture";

setDefaultTimeout(180_000);
const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const db = await import("../src");

const key = Buffer.alloc(32, 71);
const settings = { environmentsEncryptionKey: key.toString("base64") } as Settings;
const provider = db.SUBSCRIPTION_CORE_CLAUDE;
const model = {
  id: "organization-claude-subscription/claude-opus-4-6",
  upstreamModelId: "claude-opus-4-6",
  provider: "claude",
  reasoningLevels: ["high"],
};
const GRANT = "full-reset-2612";
const ORGANIZATION_UUID = "00000000-0000-4000-8000-0000000000ab";
const ALL = ["five_hour", "seven_day", "seven_day_overage_included"];

let shared: SharedTestDatabase | null = null;
let fixture: ReturnType<typeof failoverFixture>;
beforeAll(async () => {
  if (!realDb) return;
  shared = await acquireSharedTestDatabase("subscription-core-claude-limit-reset-waits-v1");
  if (!shared) throw new Error("Real PostgreSQL is required");
  fixture = failoverFixture(shared, [provider], [model]);
});
afterAll(async () => {
  await fixture?.client.close();
  await shared?.release();
});

type Org = Awaited<ReturnType<typeof fixture.organization>>;
type Route = "organization" | "workspace" | "personal";

/** The usage answer after a full reset; `body` changes it. */
const afterReset = (body: Record<string, unknown> = {}) => ({
  seven_day: { utilization: 0, resets_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
  cedar_ember: {
    eligible: true,
    at_limit: false,
    exhausted: [],
    // A used full grant no longer names the five-hour window.
    grants: [{ id: GRANT, resets_total: 1, resets_left: 0, clears: ALL.slice(1), type: "weekly" }],
  },
  ...body,
});

function claude(claim: unknown, usage: () => Response = () => Response.json(afterReset())) {
  const sent: string[] = [];
  const fetchImpl = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/api/oauth/usage")) {
        sent.push("usage");
        return usage();
      }
      if (url.endsWith("/api/oauth/profile"))
        return Response.json({ organization: { uuid: ORGANIZATION_UUID } });
      if (url.endsWith(`/${ORGANIZATION_UUID}/reset_rate_limits`) && init?.method === "POST") {
        sent.push("claim");
        return claim instanceof Function ? claim() : Response.json(claim);
      }
      throw new Error(`unexpected request ${url}`);
    },
    { abortAndJoin: async () => {} },
  ) as unknown as typeof fetch;
  return { fetchImpl, sent };
}

async function connect(org: Org, route: Route): Promise<string> {
  const id = await fixture.connection(org, provider, { personal: route === "personal" });
  const credential = {
    version: 1,
    token: "sk-ant-oat01-synthetic",
    identity: { accountUuid: crypto.randomUUID(), deviceId: "d".repeat(64) },
    oauth: {
      refreshToken: "refresh-synthetic",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      scopes: ["user:inference", "user:profile"],
    },
  };
  await shared!.admin`update subscription_connections set
    credential_encrypted = ${encryptEnvironmentValue(key, JSON.stringify(credential))},
    provider_state = ${shared!.admin.json({ oauthScopes: ["user:inference", "user:profile"] })}::jsonb,
    expires_at = now() + interval '1 day' where id = ${id}::uuid`;
  return id;
}

type Block = { windowIds: string[] | null; observedAt?: number; exhaustion?: boolean };

/**
 * The stored quota before the reset: the five-hour window full and the week at
 * 98 percent, with one block and the unused grant.
 */
async function atLimit(org: Org, connectionId: string, block: Block): Promise<number> {
  const now = Date.now();
  const until = now + 50 * 60_000;
  const claim = block.windowIds
    ? { until, observedAt: block.observedAt ?? now - 3 * 3_600_000, windowIds: block.windowIds }
    : null;
  const ids = db.subscriptionCoreClaudeProductModelIds(model.upstreamModelId);
  const each = <T>(value: T) => Object.fromEntries(ids.map((id) => [id, value]));
  const grant = {
    id: GRANT,
    label: null,
    type: "full",
    kind: "full",
    resetsTotal: 1,
    resetsLeft: 1,
    startsAt: null,
    endsAt: null,
    clears: ALL,
    paused: false,
    usableNow: true,
    useRequiresLimit: false,
    givesBackWeekly: false,
    percentUsed: {},
    blocking: [],
    unavailableReason: null,
  };
  const quota = {
    windows: [
      { id: "five_hour", usedPercent: 100, resetsAt: until, status: "warning" },
      { id: "seven_day", usedPercent: 98, resetsAt: now + 86_400_000, status: "ok" },
    ],
    modelCooldowns: block.exhaustion ? {} : each(until),
    ...(claim && !block.exhaustion ? { modelCooldownClaims: each(claim) } : {}),
    exhaustedUntil: block.exhaustion ? until : null,
    exhaustedKind: block.exhaustion ? "quota" : null,
    ...(claim && block.exhaustion ? { exhaustedClaim: claim } : {}),
    source: "usage_endpoint",
    providerDetails: {
      limitResets: {
        observedAt: now - 1_000,
        value: {
          eligible: true,
          ineligibleReason: null,
          atLimit: true,
          exhausted: ["five_hour"],
          grants: [grant],
          nextGrantId: GRANT,
          weeklyResetsAt: null,
          cooldownUntil: null,
          observedAt: new Date(now - 1_000).toISOString(),
        },
      },
    },
  };
  if (block.exhaustion) quota.windows[0]!.status = "exhausted";
  await shared!.admin`insert into subscription_connection_quota
    (account_id, connection_id, quota, observed_refresh_generation, revision, updated_at)
    select account_id, id, ${shared!.admin.json(quota)}::jsonb, refresh_generation, 1,
      ${new Date(now - 1_000).toISOString()}::timestamptz
    from subscription_connections where account_id = ${org.accountId}::uuid and id = ${connectionId}::uuid
    on conflict (connection_id) do update set quota = excluded.quota, updated_at = excluded.updated_at`;
  return until;
}

type StoredQuota = {
  windows: Record<string, unknown>[];
  modelCooldowns: Record<string, number>;
  exhaustedUntil: number | null;
};

async function stored(connectionId: string) {
  const [row] = await shared!.admin<{ quota: StoredQuota; updated_at: Date }[]>`
    select quota, updated_at from subscription_connection_quota
    where connection_id = ${connectionId}::uuid`;
  return row!;
}
const blocked = (quota: StoredQuota) =>
  quota.exhaustedUntil !== null || Object.keys(quota.modelCooldowns).length > 0;

async function claimReset(
  org: Org,
  route: Route,
  connectionId: string,
  account: ReturnType<typeof claude>,
) {
  const claim = { grantId: GRANT, requestId: "request-1" };
  const deps = { fetchImpl: account.fetchImpl };
  if (route === "organization") {
    const who = { organizationId: org.accountId, subjectId: org.subjectId };
    const row = await db.readSubscriptionCoreClaudeOrganizationUsageRow(fixture.client.db, {
      ...who,
      accountIdParam: connectionId,
    });
    return await db.claimSubscriptionCoreClaudeOrganizationLimitReset(
      fixture.client.db,
      settings,
      { ...who, row: row!, ...claim },
      deps,
    );
  }
  const who = {
    accountId: org.accountId,
    workspaceId: route === "personal" ? org.personalWorkspaceId : org.workspaceId,
    subjectId: org.subjectId,
  };
  const target = await db.readSubscriptionCoreClaudeWorkspaceUsageTarget(fixture.client.db, {
    ...who,
    accountIdParam: connectionId,
  });
  return await db.claimSubscriptionCoreClaudeWorkspaceLimitReset(
    fixture.client.db,
    settings,
    { ...who, target: target!, ...claim },
    deps,
  );
}

describe.skipIf(!realDb)("a used Claude limit reset", () => {
  for (const route of ["organization", "workspace"] as const)
    test(`${route} route: the chat that waited starts at once`, async () => {
      const org = await fixture.organization();
      const connectionId = await connect(org, route);
      const until = await atLimit(org, connectionId, { windowIds: ["five_hour"] });
      const turn = await fixture.turn(org);
      const evaluate = () =>
        db.subscriptionCoreTurns(provider).evaluateSubscriptionCorePlacement(fixture.client.db, {
          identity: turn.identity,
          productModelId: turn.productModelId,
          reasoningLevel: "high",
          now: new Date(),
        });
      const waiting = await evaluate();
      if (waiting.kind !== "wait") throw new Error("expected a wait");
      expect(waiting.earliestResetAt?.getTime()).toBe(until);
      const session = {
        accountId: org.accountId,
        workspaceId: turn.identity.workspaceId,
        sessionId: turn.identity.sessionId,
      };
      const armed = await db.armSubscriptionCoreCapacityWait(fixture.client.db, "claude", {
        ...session,
        turnId: turn.identity.turnId,
        attemptId: turn.attemptId,
        waitReason: waiting.reason,
        earliestResetAt: waiting.earliestResetAt,
        failurePayload: { code: "subscription_capacity_unavailable" },
      });
      if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);

      const outcome = await claimReset(
        org,
        route,
        connectionId,
        claude({ result: "reset", cleared: ALL }),
      );
      expect(outcome).toMatchObject({ claim: { result: "reset" }, recovered: true });
      expect(outcome.usage.windows.find((window) => window.id === "seven_day")?.usedPercent).toBe(
        0,
      );
      expect(blocked((await stored(connectionId)).quota)).toBe(false);

      await db.deliverSubscriptionCoreProviderWake(fixture.client.db, "claude", {
        accountId: org.accountId,
        reason: "usage_recovered",
      });
      const evaluated = await evaluate();
      expect(evaluated).toMatchObject({ kind: "run", connectionId });
      const resumed = await db.reconcileSubscriptionCoreCapacityWait(fixture.client.db, {
        ...session,
        waiterId: armed.waiter.waiterId,
        generation: 1,
        evaluatedWakeRevision: 2,
        provider: "claude",
        evaluation: { kind: "run" },
      });
      expect(resumed.action).toBe("resumed");
      const attempt = await fixture.claim(session.workspaceId, session.sessionId);
      expect(attempt.turnId).toBe(turn.identity.turnId);
      expect(
        await db
          .subscriptionCoreTurns(provider)
          .placeSubscriptionCoreTurn(fixture.client.db, { ...turn, ...attempt }),
      ).toMatchObject({ kind: "run", connectionId });
    });

  test("personal account: the same record through the owner's own writer", async () => {
    const org = await fixture.organization();
    const connectionId = await connect(org, "personal");
    await atLimit(org, connectionId, { windowIds: ["five_hour"], exhaustion: true });
    // The reading fails: only the record of the claim can have ended the block.
    const failing = claude(
      { result: "reset", cleared: ALL },
      () => new Response("", { status: 500 }),
    );
    expect((await claimReset(org, "personal", connectionId, failing)).recovered).toBe(true);
    const { quota } = await stored(connectionId);
    expect(blocked(quota)).toBe(false);
    expect(quota.windows[0]).toEqual({
      id: "five_hour",
      usedPercent: null,
      resetsAt: null,
      status: "unknown",
    });
  });

  test("a reset that names no limit clears what the unused grant listed", async () => {
    const org = await fixture.organization();
    const connectionId = await connect(org, "organization");
    await atLimit(org, connectionId, { windowIds: ["five_hour"] });
    const failing = claude(
      { result: "reset", cleared: [] },
      () => new Response("", { status: 500 }),
    );
    await claimReset(org, "organization", connectionId, failing);
    expect(blocked((await stored(connectionId)).quota)).toBe(false);
  });

  test("a retry answered as already used repairs a state that is still stuck", async () => {
    const org = await fixture.organization();
    const connectionId = await connect(org, "organization");
    await atLimit(org, connectionId, { windowIds: ["five_hour"], exhaustion: true });
    const used = { result: "already_used", reason: "already_used" };
    // Not without a reading: nothing says when the grant was used.
    await claimReset(
      org,
      "organization",
      connectionId,
      claude(used, () => new Response("", { status: 500 })),
    );
    expect(blocked((await stored(connectionId)).quota)).toBe(true);
    // Not when Claude's reset status is missing, or still lists the limit.
    for (const cedar_ember of [
      undefined,
      { ...afterReset().cedar_ember, at_limit: true, exhausted: ["five_hour"] },
    ]) {
      await claimReset(
        org,
        "organization",
        connectionId,
        claude(used, () => Response.json(afterReset({ cedar_ember }))),
      );
      expect(blocked((await stored(connectionId)).quota)).toBe(true);
    }
    expect((await claimReset(org, "organization", connectionId, claude(used))).recovered).toBe(
      true,
    );
    expect(blocked((await stored(connectionId)).quota)).toBe(false);
  });

  for (const route of ["organization", "workspace", "personal"] as const)
    test(`${route} route: a reset whose answer is lost still frees the chats`, async () => {
      const org = await fixture.organization();
      const connectionId = await connect(org, route);
      const lost = () => new Response("", { status: 503 });
      // Claude's reset status still lists the limit: the grant was not used.
      await atLimit(org, connectionId, { windowIds: ["five_hour"] });
      const unused = claude(lost, () => Response.json(afterReset({ cedar_ember: spentFiveHour })));
      expect(await claimReset(org, route, connectionId, unused)).toMatchObject({
        claim: { result: "error", retryable: true },
        recovered: false,
      });
      expect(blocked((await stored(connectionId)).quota)).toBe(true);
      // The grant was used: the reading shows it, so nobody is offered a retry.
      await atLimit(org, connectionId, { windowIds: ["five_hour"] });
      expect(await claimReset(org, route, connectionId, claude(lost))).toMatchObject({
        claim: { result: "error", retryable: true },
        recovered: true,
      });
      expect(blocked((await stored(connectionId)).quota)).toBe(false);
    });

  const spentFiveHour = {
    ...afterReset().cedar_ember,
    at_limit: true,
    exhausted: ["five_hour"],
  };
  const stands: [string, Block, string[], Record<string, unknown>][] = [
    [
      "a Fable reset leaves the five-hour limit",
      { windowIds: ["five_hour"] },
      ["seven_day_overage_included"],
      { cedar_ember: spentFiveHour },
    ],
    [
      "a block that also names another limit stands",
      { windowIds: ["five_hour", "seven_day_opus"] },
      ["five_hour"],
      {
        seven_day_opus: {
          utilization: 100,
          resets_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
      },
    ],
    ["a block without a claim stands", { windowIds: null }, ALL, {}],
    [
      "a refusal after the reset stands",
      { windowIds: ["five_hour"], observedAt: Date.now() + 600_000 },
      ALL,
      {},
    ],
  ];
  for (const [name, block, cleared, body] of stands)
    test(name, async () => {
      const org = await fixture.organization();
      const connectionId = await connect(org, "organization");
      await atLimit(org, connectionId, block);
      await claimReset(
        org,
        "organization",
        connectionId,
        claude({ result: "reset", cleared }, () => Response.json(afterReset(body))),
      );
      expect(blocked((await stored(connectionId)).quota)).toBe(true);
    });

  test("a usage answer requested before the reset does not bring the full window back", async () => {
    const org = await fixture.organization();
    const connectionId = await connect(org, "organization");
    await atLimit(org, connectionId, { windowIds: ["five_hour"], exhaustion: true });
    let answer!: (response: Response) => void;
    let asked!: () => void;
    const requested = new Promise<void>((resolve) => (asked = resolve));
    const slow = claude(null, () => {
      asked();
      return new Promise<Response>((resolve) => (answer = resolve)) as unknown as Response;
    });
    const who = { organizationId: org.accountId, subjectId: org.subjectId };
    const read = db.refreshSubscriptionCoreClaudeOrganizationUsage(
      fixture.client.db,
      settings,
      {
        ...who,
        row: (await db.readSubscriptionCoreClaudeOrganizationUsageRow(fixture.client.db, {
          ...who,
          accountIdParam: connectionId,
        }))!,
      },
      { fetchImpl: slow.fetchImpl, force: true },
    );
    await requested;
    await claimReset(org, "organization", connectionId, claude({ result: "reset", cleared: ALL }));
    const before = await stored(connectionId);
    answer(
      Response.json({
        five_hour: { utilization: 100, resets_at: new Date(Date.now() + 3_000_000).toISOString() },
        seven_day: { utilization: 98, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      }),
    );
    expect((await read).usage.refreshStatus).toBe("available");
    expect(await stored(connectionId)).toEqual(before);
    expect(blocked(before.quota)).toBe(false);
  });
});
