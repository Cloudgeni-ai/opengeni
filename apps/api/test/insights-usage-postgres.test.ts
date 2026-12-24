import { afterAll, beforeAll, expect, test, spyOn } from "bun:test";
import * as core from "@opengeni/core";
import { signDelegatedAccessToken, type Permission } from "@opengeni/contracts";
import { InsightsCallsResponse, InsightsUsageResponse } from "@opengeni/contracts/insights-usage";
import { requireAccessGrant, type ApiRouteDeps } from "@opengeni/core";
import {
  applyCreditLedgerEntry,
  compactAutomationRunCounters,
  createApiKey,
  createDb,
  createOrganizationApiKey,
  createScheduledTask,
  createSession,
  createChannel,
  setSessionChannel,
  deleteSessionTreeIfQuiescent,
  ensureManagedAccessForUser,
  recordModelCallFact,
  recordScheduledTaskAdmissionRefusal,
  updateSessionTitle,
  updateOrganizationApiKey,
  transitionSessionVisibility,
  getOrganizationPrivateSessionSettings,
  updateOrganizationPrivateSessionSettings,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
  withDatabaseStatementTimeout,
  type DbClient,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { withAccessGrantSessionRlsContext } from "../src/access-grant-rls";
import { registerInsightsUsageRoutes } from "../src/routes/insights-usage";
import { createApp } from "../src/app";
import { automationRunMetrics, registerPrometheusMetricsRoute } from "../src/http/metrics-listener";

const secret = "insights-unified-http-postgres-fixture";
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("insights-unified-http");
  if (!acquired) throw new Error("Unified Insights HTTP verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function fixture() {
  const userId = `insights-http-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Insights HTTP owner",
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = crypto.randomUUID();
  await shared.admin`insert into workspaces(id,account_id,name)
    values (${workspaceId},${grant.accountId},'Shared Insights HTTP fixture')`;
  await shared.admin`insert into workspace_inference_controls(workspace_id,account_id)
    values (${workspaceId},${grant.accountId})`;
  await shared.admin`insert into workspace_memberships(account_id,workspace_id,subject_id,role,permissions)
    values (${grant.accountId},${workspaceId},${subjectId},'owner','[]'::jsonb)`;
  return { accountId: grant.accountId, workspaceId, subjectId };
}
type Scope = Awaited<ReturnType<typeof fixture>>;

async function bearer(scope: Scope, permissions: Permission[]) {
  return `Bearer ${await signDelegatedAccessToken(secret, {
    ...scope,
    permissions,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
}

function api() {
  const app = new Hono();
  const deps = {
    db: client.db,
    settings: testSettings({ productAccessMode: "managed", delegationSecret: secret }),
  } as ApiRouteDeps;
  // Reuse the production workspace actor wrapper, including its provenance rules.
  app.use("/v1/workspaces/:workspaceId/*", async (c, next) => {
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId")!);
    await withAccessGrantSessionRlsContext(deps, grant, next);
  });
  registerInsightsUsageRoutes(app, deps);
  return app;
}

function path(scope: Scope, organization: boolean, leaf: "usage" | "calls", query = "range=ytd") {
  const parent = organization
    ? `organizations/${scope.accountId}`
    : `workspaces/${scope.workspaceId}`;
  return `http://insights.test/v1/${parent}/insights/${leaf}?${query}`;
}

test("actual-auth response cache hits, isolates keys/scopes/queries, expires, reauthorizes and invalidates hidden metadata", async () => {
  const scope = await fixture();
  await shared.admin`insert into session_tenancy_activations(account_id,activation_version,inventory_digest,parity_digest,activated_by)
    values(${scope.accountId},1,${"0".repeat(64)},${"1".repeat(64)},'isolated-cache-privacy-test')`;
  const session = await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
    createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "Cache fixture",
      resources: [],
      metadata: {},
      model: "fixture",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: scope.subjectId },
      createdByContext: {},
    }),
  );
  await withSessionRlsActorContext({ subjectId: scope.subjectId }, async () => {
    await updateSessionTitle(client.db, {
      workspaceId: scope.workspaceId,
      sessionId: session.id,
      title: "CACHE PRIVATE TITLE",
      source: "user",
    });
    await recordModelCallFact(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sessionId: session.id,
      turnId: crypto.randomUUID(),
      sourceKey: crypto.randomUUID(),
      provider: "cache-provider",
      providerApi: "responses",
      model: "cache-model",
      billingPath: "external",
      pricedCostMicros: 0,
    });
  });
  async function key() {
    const raw = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
    const permissions: Permission[] = [
      "billing:read",
      "workspace:read",
      "workspace:admin",
      "sessions:read",
    ];
    const created = await createOrganizationApiKey(client.db, {
      accountId: scope.accountId,
      name: "Cache test key",
      prefix: raw.slice(0, 14),
      keyHash: createHash("sha256").update(raw).digest("hex"),
      permissions,
      policy: {
        preset: "custom",
        permissions,
        workspaceScope: { kind: "selected", workspaceIds: [scope.workspaceId] },
      },
    });
    return { authorization: `Bearer ${raw}`, id: created.id };
  }
  const firstKey = await key(),
    secondKey = await key(),
    app = api();
  const originalUsage = core.getInsightsUsage,
    originalCalls = core.listInsightsCalls;
  const usageRead = spyOn(core, "getInsightsUsage").mockImplementation(originalUsage);
  const callsRead = spyOn(core, "listInsightsCalls").mockImplementation(originalCalls);
  const request = (
    authorization: string,
    org = false,
    leaf: "usage" | "calls" = "usage",
    query = "range=ytd&groupBy=rootSession",
  ) => app.request(path(scope, org, leaf, query), { headers: { authorization } });
  try {
    const first = await request(firstKey.authorization);
    expect(first.status, await first.clone().text()).toBe(200);
    const body = await first.json();
    expect(first.headers.get("x-opengeni-insights-max-staleness-seconds")).toBe("60");
    expect(await (await request(firstKey.authorization)).json()).toEqual(body);
    expect(usageRead).toHaveBeenCalledTimes(1);
    await request(secondKey.authorization);
    expect(usageRead).toHaveBeenCalledTimes(2);
    await request(firstKey.authorization, true);
    expect(usageRead).toHaveBeenCalledTimes(3);
    await request(firstKey.authorization, true);
    expect(usageRead).toHaveBeenCalledTimes(3);
    await request(firstKey.authorization, false, "usage", "range=ytd&groupBy=model");
    expect(usageRead).toHaveBeenCalledTimes(4);
    const now = Date.now(),
      clock = spyOn(Date, "now").mockReturnValue(now + 60_001);
    try {
      await request(firstKey.authorization);
    } finally {
      clock.mockRestore();
    }
    expect(usageRead).toHaveBeenCalledTimes(5);
    await shared.admin`update api_keys set revoked_at=now() where id=${firstKey.id}`;
    expect([401, 403]).toContain((await request(firstKey.authorization)).status);
    expect(usageRead).toHaveBeenCalledTimes(5);

    const visibleCalls = await request(secondKey.authorization, false, "calls", "range=ytd");
    expect((await visibleCalls.json()).calls).toHaveLength(1);
    await request(secondKey.authorization, false, "calls", "range=ytd");
    expect(callsRead).toHaveBeenCalledTimes(1);
    await updateOrganizationApiKey(client.db, scope.accountId, secondKey.id, {
      policy: {
        preset: "custom",
        permissions: ["billing:read", "workspace:read", "workspace:admin"],
        workspaceScope: { kind: "selected", workspaceIds: [scope.workspaceId] },
      },
    });
    expect(
      (await (await request(secondKey.authorization, false, "calls", "range=ytd")).json()).calls,
    ).toEqual([]);
    await updateOrganizationApiKey(client.db, scope.accountId, secondKey.id, {
      policy: {
        preset: "custom",
        permissions: ["billing:read", "workspace:read", "workspace:admin", "sessions:read"],
        workspaceScope: { kind: "selected", workspaceIds: [scope.workspaceId] },
      },
    });
    const projectQuery = "range=ytd&groupBy=project";
    const unfiled = await (
      await request(secondKey.authorization, false, "usage", projectQuery)
    ).json();
    expect(unfiled.groups.some((g: { kind: string }) => g.kind === "unfiled")).toBe(true);
    const project = await createChannel(client.db, { ...scope, name: "Live cache project" });
    await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
      setSessionChannel(client.db, {
        workspaceId: scope.workspaceId,
        sessionId: session.id,
        channelId: project.id,
      }),
    );
    const moved = await (
      await request(secondKey.authorization, false, "usage", projectQuery)
    ).json();
    expect(moved.groups.some((g: { key: string }) => g.key === `item:${project.id}`)).toBe(true);
    const setting = await getOrganizationPrivateSessionSettings(client.db, {
      organizationId: scope.accountId,
      actorSubjectId: scope.subjectId,
    });
    if (!setting.enabled)
      await updateOrganizationPrivateSessionSettings(client.db, {
        organizationId: scope.accountId,
        actorSubjectId: scope.subjectId,
        enabled: true,
        expectedVersion: setting.version,
        operationId: crypto.randomUUID(),
      });
    await transitionSessionVisibility(client.db, {
      workspaceId: scope.workspaceId,
      sessionId: session.id,
      actorSubjectId: scope.subjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: crypto.randomUUID(),
    });
    const hidden = await request(secondKey.authorization);
    expect(hidden.status).toBe(200);
    const hiddenText = await hidden.text();
    expect(hiddenText).not.toContain(session.id);
    expect(hiddenText).not.toContain("CACHE PRIVATE TITLE");
    expect(
      (await (await request(secondKey.authorization, false, "calls", "range=ytd")).json()).calls,
    ).toEqual([]);
    expect(callsRead).toHaveBeenCalledTimes(3);

    await transitionSessionVisibility(client.db, {
      workspaceId: scope.workspaceId,
      sessionId: session.id,
      actorSubjectId: scope.subjectId,
      targetVisibility: "workspace_shared",
      expectedAuthorityEpoch: 2,
      operationKey: crypto.randomUUID(),
    });
    expect(await (await request(secondKey.authorization)).text()).toContain("CACHE PRIVATE TITLE");
    expect(
      (await (await request(secondKey.authorization, false, "calls", "range=ytd")).json()).calls,
    ).toHaveLength(1);
    // Settle the isolated session without running a provider turn, using the normal commit gate.
    await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
      withWorkspaceSessionActivityRls(client.db, scope.workspaceId, async (bounded) => {
        await bounded.execute(
          sql`update sessions set status='idle',updated_at=now() where id=${session.id}::uuid`,
        );
      }),
    );
    const deleted = await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId: scope.workspaceId,
      subjectId: scope.subjectId,
      sessionId: session.id,
    });
    expect(deleted.status).toBe("deleted");
    const afterDelete = await (
      await request(secondKey.authorization, false, "usage", projectQuery)
    ).text();
    expect(afterDelete).not.toContain(session.id);
    expect(afterDelete).not.toContain("CACHE PRIVATE TITLE");
    expect(
      (await (await request(secondKey.authorization, false, "calls", "range=ytd")).json()).calls,
    ).toEqual([]);

    usageRead.mockImplementation(async () => {
      await withDatabaseStatementTimeout(client.db, 10, async (bounded) => {
        await bounded.execute(sql`select pg_sleep(0.1)`);
      });
      throw new Error("Expected real PostgreSQL cancellation");
    });
    const before = usageRead.mock.calls.length;
    const timeoutApp = createApp({
      db: client.db,
      settings: testSettings({ productAccessMode: "managed", delegationSecret: secret }),
      bus: new MemoryEventBus(),
      workflowClient: {} as never,
    });
    for (let i = 0; i < 2; i++) {
      const timeout = await timeoutApp.request(
        path(scope, false, "usage", "range=30d&provider=timeout-fixture"),
        { headers: { authorization: secondKey.authorization } },
      );
      expect(timeout.status).toBe(408);
      const text = await timeout.text();
      expect(text).toContain("This range has too much data right now. Try a shorter range.");
      expect(text).not.toContain("private SQL");
      expect(JSON.parse(text).error).toMatchObject({
        status: 408,
        message: "This range has too much data right now. Try a shorter range.",
      });
    }
    expect(usageRead.mock.calls.length - before).toBe(2);
  } finally {
    usageRead.mockRestore();
    callsRead.mockRestore();
  }
}, 180_000);

test("all four endpoints return validated HTTP 200 for genuinely empty data in every range", async () => {
  const scope = await fixture();
  const authorization = await bearer(scope, ["workspace:admin", "billing:read"]);
  const app = api();
  const minute = (offsetMs: number) =>
    `${new Date(Date.now() + offsetMs).toISOString().slice(0, 16)}Z`;
  for (const range of [
    "today",
    "week",
    "month",
    "30d",
    "90d",
    "ytd",
    "1h",
    "3h",
    "24h",
    `custom&from=${minute(-2 * 3_600_000)}&to=${minute(0)}`,
    `custom&from=${minute(-30 * 3_600_000)}&to=${minute(0)}`,
    "custom&from=2026-10-01&to=2026-10-05",
  ]) {
    for (const organization of [false, true]) {
      const usage = await app.request(path(scope, organization, "usage", `range=${range}`), {
        headers: { authorization },
      });
      expect(usage.status, await usage.clone().text()).toBe(200);
      const body = InsightsUsageResponse.parse(await usage.json());
      expect(body.totals).toMatchObject({ calls: 0, chargedMicros: 0, listMicros: 0 });
      expect(body.prior).toBeNull();
      expect(body.groups).toEqual([]);
      expect(body.availableRanges).toContain("1h");
      const calls = await app.request(path(scope, organization, "calls", `range=${range}`), {
        headers: { authorization },
      });
      expect(calls.status, await calls.clone().text()).toBe(200);
      expect(InsightsCallsResponse.parse(await calls.json())).toEqual({
        calls: [],
        nextCursor: null,
      });
    }
  }
}, 120_000);

test("short ranges chart 5-minute and hourly buckets for visible and hidden usage", async () => {
  const scope = await fixture();
  const session = await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
    createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "Insights short ranges",
      resources: [],
      metadata: {},
      model: "fixture-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: scope.subjectId },
      createdByContext: {},
    }),
  );
  const now = Date.now();
  const minutesAgo = [2, 20, 50, 90];
  for (const minutes of minutesAgo) {
    const sourceKey = `response:${crypto.randomUUID()}`;
    await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
      recordModelCallFact(client.db, {
        ...scope,
        sessionId: session.id,
        turnId: crypto.randomUUID(),
        sourceKey,
        provider: "openai",
        providerApi: "responses",
        model: "fixture-model",
        billingPath: "external",
        pricedCostMicros: 0,
        estimatedProviderCostMicros: 13,
        pricingSource: "configured_list_price",
      }),
    );
    await shared.admin`update model_call_facts set occurred_at=${new Date(now - minutes * 60_000)}
      where workspace_id=${scope.workspaceId} and source_key=${sourceKey}`;
  }
  const app = api();
  const full = await bearer(scope, ["billing:read", "workspace:admin"]);
  const billing = await bearer(scope, ["billing:read"]);
  const minute = (offsetMs: number) => `${new Date(now + offsetMs).toISOString().slice(0, 16)}Z`;
  const cases = [
    { query: "range=1h", bucket: "five_minutes", points: 12, calls: 3, prior: 1 },
    { query: "range=3h", bucket: "five_minutes", points: 36, calls: 4, prior: null },
    { query: "range=24h", bucket: "hour", points: 24, calls: 4, prior: null },
    {
      query: `range=custom&from=${minute(-120 * 60_000)}&to=${minute(60_000)}`,
      bucket: "five_minutes",
      points: null,
      calls: 4,
      prior: null,
    },
    {
      query: `range=custom&from=${minute(-6 * 3_600_000)}&to=${minute(60_000)}`,
      bucket: "hour",
      points: null,
      calls: 4,
      prior: null,
    },
  ] as const;
  for (const expected of cases) {
    for (const [organization, authorization] of [
      [false, full],
      [true, full],
      // Billing alone sees amounts as hidden aggregates, bucketed the same way.
      [true, billing],
    ] as const) {
      const response = await app.request(
        path(scope, organization, "usage", `${expected.query}&seriesGroups=true`),
        { headers: { authorization } },
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const body = InsightsUsageResponse.parse(await response.json());
      expect(body.bucket).toBe(expected.bucket);
      expect(body.totals).toMatchObject({ calls: expected.calls, listMicros: 13 * expected.calls });
      if (expected.prior === null) expect(body.prior).toBeNull();
      else expect(body.prior).toMatchObject({ calls: expected.prior });
      if (expected.points !== null) expect(body.series).toHaveLength(expected.points);
      const step = expected.bucket === "five_minutes" ? 300_000 : 3_600_000;
      expect(body.series[0]!.start).toBe(
        new Date(Math.floor(Date.parse(body.windowStart) / step) * step).toISOString(),
      );
      for (const [index, point] of body.series.entries()) {
        expect(Date.parse(point.start) % step).toBe(0);
        if (index > 0)
          expect(Date.parse(point.start) - Date.parse(body.series[index - 1]!.start)).toBe(step);
      }
      expect(body.series.reduce((sum, point) => sum + point.measures.calls, 0)).toBe(
        expected.calls,
      );
      // Each call lands in the bucket holding its own time.
      for (const minutes of minutesAgo) {
        const at = now - minutes * 60_000;
        if (at < Date.parse(body.windowStart)) continue;
        const start = new Date(Math.floor(at / step) * step).toISOString();
        expect(body.series.find((point) => point.start === start)?.measures.calls).toBeGreaterThan(
          0,
        );
      }
    }
  }
}, 120_000);

test("canonical selected-workspace organization keys never inherit Shared-all detail authority", async () => {
  const scope = await fixture();
  const other = { ...scope, workspaceId: crypto.randomUUID() };
  await shared.admin`insert into workspaces(id,account_id,name)
    values (${other.workspaceId},${scope.accountId},'Outside selected key scope')`;
  await shared.admin`insert into workspace_inference_controls(workspace_id,account_id)
    values (${other.workspaceId},${scope.accountId})`;
  await shared.admin`insert into workspace_memberships(account_id,workspace_id,subject_id,role,permissions)
    values (${scope.accountId},${other.workspaceId},${scope.subjectId},'owner','[]'::jsonb)`;
  const sessions = [];
  const tasks: string[] = [];
  for (const selected of [scope, other]) {
    const task = await createScheduledTask(client.db, {
      ...selected,
      name: `Inventory in ${selected.workspaceId}`,
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: crypto.randomUUID(),
      runMode: "new_session_per_run",
      overlapPolicy: "skip",
      agentConfig: { prompt: "Test", tools: [], resources: [], metadata: {} },
      createdBy: { kind: "service", subjectId: "scheduler" },
      metadata: {},
    });
    tasks.push(task.id);
    const session = await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
      createSession(client.db, {
        accountId: scope.accountId,
        workspaceId: selected.workspaceId,
        initialMessage: "Selected key fixture",
        resources: [],
        metadata: {},
        model: "fixture-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: scope.subjectId },
        createdByContext: {},
      }),
    );
    sessions.push(session);
    await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
      recordModelCallFact(client.db, {
        accountId: scope.accountId,
        workspaceId: selected.workspaceId,
        sessionId: session.id,
        turnId: crypto.randomUUID(),
        sourceKey: crypto.randomUUID(),
        provider: selected === scope ? "selected-provider" : "outside-provider",
        providerApi: "responses",
        model: "fixture-model",
        billingPath: "external",
        pricedCostMicros: 0,
        estimatedProviderCostMicros: 13,
        pricingSource: "configured_list_price",
      }),
    );
  }
  async function key(
    workspaceIds: string[] | null,
    permissions: Permission[] = [
      "billing:read",
      "workspace:read",
      "sessions:read",
      "scheduled_tasks:run",
    ],
  ) {
    const raw = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
    const input = {
      accountId: scope.accountId,
      name: "Selected Insights test key",
      prefix: raw.slice(0, 14),
      keyHash: createHash("sha256").update(raw).digest("hex"),
      permissions,
    };
    // The separate policy writer currently inserts an empty values() batch for
    // all/empty scopes. Do not change authorization code in this Insights task:
    // install those valid fixture rows, then use real canonical authentication.
    if (workspaceIds === null || workspaceIds.length === 0) {
      const created = await createApiKey(client.db, { ...input, credentialKind: "organization" });
      await shared.admin`update api_keys set permission_mode='explicit',workspace_scope=${workspaceIds === null ? "all" : "selected"}
        where id=${created.id} and account_id=${scope.accountId}`;
    } else
      await createOrganizationApiKey(client.db, {
        ...input,
        policy: {
          preset: "custom",
          permissions,
          workspaceScope:
            workspaceIds === null ? { kind: "all" } : { kind: "selected", workspaceIds },
        },
      });
    return `Bearer ${raw}`;
  }
  const app = api();
  const selectedKey = await key([scope.workspaceId]);
  const allKey = await key(null);
  const adminOnlyKey = await key(
    [scope.workspaceId],
    ["billing:read", "workspace:read", "workspace:admin"],
  );
  for (const [authorization, expectedIds] of [
    [selectedKey, [scope.workspaceId]],
    [allKey, [scope.workspaceId, other.workspaceId]],
    [await key([]), []],
    [await key([scope.workspaceId], ["billing:read"]), []],
    [adminOnlyKey, []],
  ] as const) {
    const response = await app.request(
      path(scope, true, "usage", "range=ytd&groupBy=rootSession"),
      {
        headers: { authorization },
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const body = InsightsUsageResponse.parse(await response.json());
    expect(body.automations?.map((task) => task.id).sort()).toEqual(
      tasks
        .filter((_, index) =>
          (expectedIds as readonly string[]).includes(
            index === 0 ? scope.workspaceId : other.workspaceId,
          ),
        )
        .sort(),
    );
    expect(body.automations?.every((task) => task.fires === 0)).toBe(true);
    // Account billing authority still includes unattributed amounts; detail ceiling is independent.
    expect(body.totals).toMatchObject({ calls: 2, listMicros: 26 });
    expect(body.facets.workspaces.map((item) => item.id).sort()).toEqual([...expectedIds].sort());
    // A visible session needs its real workspace for organization-level navigation.
    const visibleGroups = body.groups.filter((group) => group.kind === "item");
    expect(visibleGroups.map((group) => group.workspaceId).sort()).toEqual([...expectedIds].sort());
    for (const group of visibleGroups) {
      const session = sessions.find((candidate) => group.key === `item:${candidate.id}`);
      expect(session).toBeDefined();
      expect(group.workspaceId).toBe(session!.workspaceId);
    }
    for (const group of body.groups.filter((entry) => entry.kind !== "item")) {
      expect(group.workspaceId).toBeUndefined();
    }
    const calls = await app.request(path(scope, true, "calls"), { headers: { authorization } });
    expect(calls.status, await calls.clone().text()).toBe(200);
    expect(
      InsightsCallsResponse.parse(await calls.json())
        .calls.map((call) => call.workspaceId)
        .sort(),
    ).toEqual([...expectedIds].sort());
  }
  for (const leaf of ["usage", "calls"] as const) {
    const response = await app.request(path(scope, false, leaf), {
      headers: { authorization: adminOnlyKey },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    if (leaf === "calls")
      expect(InsightsCallsResponse.parse(body)).toEqual({ calls: [], nextCursor: null });
    else expect(InsightsUsageResponse.parse(body).facets.workspaces).toEqual([]);
    const denied = await app.request(path(other, false, leaf), {
      headers: { authorization: adminOnlyKey },
    });
    expect(denied.status).toBe(403);
  }
  for (const query of [
    "provider=outside-provider",
    `rootSessionId=${sessions[1]!.id}`,
    `workspaceId=${other.workspaceId}&provider=outside-provider`,
  ]) {
    const response = await app.request(path(scope, true, "usage", `range=ytd&${query}`), {
      headers: { authorization: selectedKey },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(InsightsUsageResponse.parse(await response.json()).totals.calls).toBe(0);
    const calls = await app.request(path(scope, true, "calls", `range=ytd&${query}`), {
      headers: { authorization: selectedKey },
    });
    expect(calls.status, await calls.clone().text()).toBe(200);
    expect(InsightsCallsResponse.parse(await calls.json())).toEqual({
      calls: [],
      nextCursor: null,
    });
  }
}, 120_000);

test("recorded model facts report the accepted turn surface to metrics writers", async () => {
  const scope = await fixture();
  const actors = { subjectId: scope.subjectId };
  const session = await withSessionRlsActorContext(actors, () =>
    createSession(client.db, {
      ...scope,
      initialMessage: "Source test",
      resources: [],
      metadata: {},
      model: "fixture-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: scope.subjectId },
      createdByContext: {},
    }),
  );
  for (const surface of ["web", "slack", "scheduled", null] as const) {
    const turn = await withSessionRlsActorContext(actors, () =>
      enqueueSessionTurnForTest(client.db, {
        ...scope,
        sessionId: session.id,
        triggerEventId: crypto.randomUUID(),
        temporalWorkflowId: crypto.randomUUID(),
        source: "user",
        surface,
        prompt: "Source fixture",
        resources: [],
        tools: [],
        model: "fixture-model",
        reasoningEffort: "medium",
        sandboxBackend: "none",
        metadata: {},
        initiator: { kind: "subject", subjectId: scope.subjectId },
      }),
    );
    const fact = await withSessionRlsActorContext(actors, () =>
      recordModelCallFact(client.db, {
        ...scope,
        sessionId: session.id,
        turnId: turn.id,
        sourceKey: crypto.randomUUID(),
        provider: "openai",
        providerApi: "responses",
        model: "fixture-model",
        billingPath: "opengeni_credits",
        pricedCostMicros: 5,
        estimatedProviderCostMicros: 10,
        pricingSource: "configured_list_price",
      }),
    );
    expect(fact.turnSurface).toBe(surface);
  }
}, 120_000);

test("inventory includes zero-use and terminal runs; the shared metric increments once and excludes private and tenant labels", async () => {
  const scope = await fixture();
  const create = (name: string, visibility: "workspace_shared" | "user_private") =>
    createScheduledTask(client.db, {
      ...scope,
      name,
      status: "active",
      schedule: {
        type: "once",
        runAt: new Date(Date.now() + 3_600_000).toISOString(),
        timeZone: "UTC",
      },
      temporalScheduleId: crypto.randomUUID(),
      runMode: "new_session_per_run",
      overlapPolicy: "skip",
      agentConfig: { prompt: "Test", tools: [], resources: [], metadata: {} },
      createdBy: { kind: "subject", subjectId: scope.subjectId },
      visibility,
      metadata: {},
    });
  const [ran, unused, privateTask] = await Promise.all([
    create("Ran once", "workspace_shared"),
    create("Unused", "workspace_shared"),
    create("Only me", "user_private"),
  ]);
  const settings = testSettings();
  const metricApp = new Hono();
  registerPrometheusMetricsRoute(
    metricApp,
    { prometheusMetrics: async () => "" },
    automationRunMetrics(client.db, settings),
  );
  // A scrape answers with the last counts read; wait for one read after now.
  const metrics = async () => {
    const from = Date.now() / 1000;
    for (;;) {
      const text = await (await metricApp.request("/metrics")).text();
      const refreshed = text.match(
        /^opengeni_automation_runs_refreshed_timestamp_seconds\S* (.+)$/m,
      );
      if (Number(refreshed?.[1] ?? 0) >= from) return text;
      await Bun.sleep(10);
    }
  };
  const count = (text: string, kind: string, outcome: string) =>
    Number(
      text.match(
        new RegExp(
          `opengeni_automation_runs_total\\{trigger_kind="${kind}",outcome="${outcome}",[^}]+\\} (\\d+)`,
        ),
      )?.[1],
    );
  const before = await metrics();
  expect(before).toContain("# TYPE opengeni_automation_runs_total counter");
  for (const [triggerType, retryable] of [
    ["scheduled", false],
    ["provider_event", true],
  ] as const) {
    const input = {
      workspaceId: scope.workspaceId,
      taskId: ran.id,
      taskAuthorityRevision: ran.authorityRevision,
      taskExecutionDigest: ran.executionDigest,
      triggerType,
      producerKey: crypto.randomUUID(),
      reason: "scheduled_authority_unavailable" as const,
      retryable,
    };
    const receipt = await recordScheduledTaskAdmissionRefusal(client.db, input);
    expect((await recordScheduledTaskAdmissionRefusal(client.db, input)).id).toBe(receipt.id);
  }
  // A model call one of its runs made, attributed to the automation.
  const actors = { subjectId: scope.subjectId };
  const costSession = await withSessionRlsActorContext(actors, () =>
    createSession(client.db, {
      ...scope,
      initialMessage: "Automation cost",
      resources: [],
      metadata: {},
      model: "fixture-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: scope.subjectId },
      createdByContext: {},
    }),
  );
  const costTurn = await withSessionRlsActorContext(actors, () =>
    enqueueSessionTurnForTest(client.db, {
      ...scope,
      sessionId: costSession.id,
      triggerEventId: crypto.randomUUID(),
      temporalWorkflowId: crypto.randomUUID(),
      source: "user",
      surface: "scheduled",
      prompt: "Cost fixture",
      resources: [],
      tools: [],
      model: "fixture-model",
      reasoningEffort: "medium",
      sandboxBackend: "none",
      metadata: {},
      initiator: { kind: "subject", subjectId: scope.subjectId },
    }),
  );
  const costFact = await withSessionRlsActorContext(actors, () =>
    recordModelCallFact(client.db, {
      ...scope,
      sessionId: costSession.id,
      turnId: costTurn.id,
      sourceKey: crypto.randomUUID(),
      provider: "openai",
      providerApi: "responses",
      model: "fixture-model",
      billingPath: "opengeni_credits",
      pricedCostMicros: 5,
      estimatedProviderCostMicros: 1_250,
      pricingSource: "configured_list_price",
    }),
  );
  await shared.admin`update model_call_facts set scheduled_task_id=${ran.id}::uuid
    where id=${costFact.id}::uuid`;
  const after = await metrics();
  expect(count(after, "once", "failed")).toBe(count(before, "once", "failed") + 1);
  expect(count(after, "event", "skipped")).toBe(count(before, "event", "skipped") + 1);
  expect(after).not.toContain(scope.workspaceId);
  expect(after).not.toContain(ran.id);
  const app = api();
  const authorization = await bearer(scope, ["billing:read", "scheduled_tasks:run"]);
  const response = await app.request(path(scope, true, "usage", "range=24h"), {
    headers: { authorization },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const snapshot = InsightsUsageResponse.parse(await response.json());
  expect(snapshot.totals.calls).toBe(1);
  expect(new Map(snapshot.automations?.map((row) => [row.id, row.fires]))).toEqual(
    new Map([
      [privateTask.id, 0],
      [ran.id, 2],
      [unused.id, 0],
    ]),
  );
  const ranRow = snapshot.automations?.find((row) => row.id === ran.id);
  expect(ranRow).toMatchObject({
    triggerKind: "once",
    status: "active",
    ownerSubjectId: ran.ownerSubjectId,
    createdByKind: "subject",
    chatId: null,
  });
  expect(ranRow?.lastRunAt).toBeString();
  for (const window of ["24h", "7d", "30d"] as const) {
    expect(ranRow?.recent[window]).toEqual({ runs: 2, failures: 1, providerCostMicros: 1_250 });
  }
  expect(snapshot.automations?.find((row) => row.id === unused.id)?.recent["30d"]).toEqual({
    runs: 0,
    failures: 0,
    providerCostMicros: 0,
  });
  const page = async (cursor?: string) => {
    const params = new URLSearchParams({ range: "24h", limit: "2" });
    if (cursor) params.set("automationCursor", cursor);
    const result = await app.request(path(scope, true, "usage", params.toString()), {
      headers: { authorization },
    });
    expect(result.status, await result.clone().text()).toBe(200);
    return InsightsUsageResponse.parse(await result.json());
  };
  const first = await page();
  expect(first.automations).toHaveLength(2);
  expect(first.automationNextCursor).toBeString();
  const second = await page(first.automationNextCursor!);
  expect(second.automations).toHaveLength(1);
  expect(second.automationNextCursor).toBeNull();
  expect([...first.automations!, ...second.automations!]).toEqual(snapshot.automations!);
  expect(second.totals).toEqual(snapshot.totals);

  const refusal = (task: typeof ran) => ({
    workspaceId: scope.workspaceId,
    taskId: task.id,
    taskAuthorityRevision: task.authorityRevision,
    taskExecutionDigest: task.executionDigest,
    triggerType: "scheduled" as const,
    producerKey: crypto.randomUUID(),
    reason: "scheduled_authority_unavailable" as const,
    retryable: false,
  });
  const inserted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const firstWriter = client.db.transaction(async (db) => {
    try {
      await recordScheduledTaskAdmissionRefusal(db, refusal(ran));
      inserted.resolve();
      await finish.promise;
    } catch (error) {
      inserted.reject(error);
      throw error;
    }
  });
  try {
    await inserted.promise;
    await withDatabaseStatementTimeout(client.db, 1_000, (db) =>
      recordScheduledTaskAdmissionRefusal(db, refusal(unused)),
    );
  } finally {
    finish.resolve();
    await firstWriter;
  }
  const rolledBack = new Error("roll back terminal settlement");
  await expect(
    client.db.transaction(async (db) => {
      await recordScheduledTaskAdmissionRefusal(db, { ...refusal(ran), triggerType: "manual" });
      throw rolledBack;
    }),
  ).rejects.toThrow(rolledBack.message);
  // The run table does not constrain trigger_type: a value outside the
  // contract still settles and counts as other.
  await recordScheduledTaskAdmissionRefusal(client.db, {
    ...refusal(ran),
    triggerType: "schedule" as never,
  });
  const beforeCompaction = await metrics();
  expect(count(beforeCompaction, "other", "failed")).toBe(count(before, "other", "failed") + 1);
  expect(count(beforeCompaction, "manual", "failed")).toBe(count(before, "manual", "failed"));
  expect(count(beforeCompaction, "once", "failed")).toBe(count(after, "once", "failed") + 2);
  await Promise.all([
    compactAutomationRunCounters(client.db),
    compactAutomationRunCounters(client.db),
  ]);
  const [folded] = await client.db.execute<{ pending: boolean; runs: string }>(sql`
    select exists(select 1 from automation_run_outcome_events) as pending,
      (select runs::text from automation_run_counters
        where trigger_kind = 'once' and outcome = 'failed') as runs`);
  expect(folded).toEqual({
    pending: false,
    runs: String(count(beforeCompaction, "once", "failed")),
  });
  const counts = (text: string) =>
    text.split("\n").filter((line) => line.startsWith("opengeni_automation_runs_total{"));
  expect(counts(await metrics())).toEqual(counts(beforeCompaction));
  const withoutScheduleRead = await bearer(scope, ["billing:read", "sessions:read"]);
  const noAccess = await app.request(path(scope, true, "usage", "range=24h"), {
    headers: { authorization: withoutScheduleRead },
  });
  expect(InsightsUsageResponse.parse(await noAccess.json()).automations).toEqual([]);
}, 120_000);

test("HTTP readers preserve actual debit totals while enforcing the delegated detail ceiling", async () => {
  const scope = await fixture();
  const session = await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
    createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "Insights HTTP detail",
      resources: [],
      metadata: {},
      model: "fixture-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: scope.subjectId },
      createdByContext: {},
    }),
  );
  const title = `HTTP DETAIL SENTINEL ${crypto.randomUUID()}`;
  expect(
    await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
      updateSessionTitle(client.db, {
        workspaceId: scope.workspaceId,
        sessionId: session.id,
        title,
        source: "user",
      }),
    ),
  ).toMatchObject({ updated: true, title });
  const turnId = crypto.randomUUID();
  const sourceKey = `response:${crypto.randomUUID()}`;
  await withSessionRlsActorContext({ subjectId: scope.subjectId }, () =>
    recordModelCallFact(client.db, {
      ...scope,
      sessionId: session.id,
      turnId,
      sourceKey,
      provider: "openai",
      providerApi: "responses",
      model: "fixture-model",
      billingPath: "opengeni_credits",
      pricedCostMicros: 999,
      estimatedProviderCostMicros: 500,
      pricingSource: "configured_list_price",
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 20,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
      totalTokens: 150,
    }),
  );
  await applyCreditLedgerEntry(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    type: "model_usage_debit",
    amountMicros: -7,
    sourceType: "model_response",
    sourceId: `${turnId}:${sourceKey}`,
    idempotencyKey: `credit:fixture:${sourceKey}`,
    metadata: { sessionId: session.id, turnId, sourceKey, model: "fixture-model" },
  });
  const app = api();
  const full = await bearer(scope, ["billing:read", "workspace:admin"]);
  const billing = await bearer(scope, ["billing:read"]);
  for (const organization of [false, true]) {
    const response = await app.request(path(scope, organization, "usage"), {
      headers: { authorization: full },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const body = InsightsUsageResponse.parse(await response.json());
    expect(body.totals).toMatchObject({
      calls: 1,
      chargedMicros: 7,
      listMicros: 500,
      cacheWriteKnownCalls: 1,
      tokens: { uncachedInput: 70, cacheRead: 20, cacheWrite: 10, output: 50, reasoning: 5 },
      byPayer: { opengeni_credits: { calls: 1, chargedMicros: 7, listMicros: 500 } },
    });
    const calls = await app.request(path(scope, organization, "calls"), {
      headers: { authorization: full },
    });
    expect(calls.status, await calls.clone().text()).toBe(200);
    expect(InsightsCallsResponse.parse(await calls.json()).calls).toEqual([
      expect.objectContaining({
        sessionId: session.id,
        sessionTitle: title,
        chargedMicros: 7,
        tokens: { uncachedInput: 70, cacheRead: 20, cacheWrite: 10, output: 50, reasoning: 5 },
      }),
    ]);
  }
  const amounts = await app.request(path(scope, true, "usage", "range=ytd&groupBy=rootSession"), {
    headers: { authorization: billing },
  });
  expect(amounts.status, await amounts.clone().text()).toBe(200);
  const amountsBody = InsightsUsageResponse.parse(await amounts.json());
  expect(amountsBody.totals).toMatchObject({ calls: 1, chargedMicros: 7, listMicros: 500 });
  expect(JSON.stringify(amountsBody)).not.toContain(session.id);
  expect(JSON.stringify(amountsBody)).not.toContain(title);
  const deniedDetails = await app.request(path(scope, true, "calls"), {
    headers: { authorization: billing },
  });
  expect(deniedDetails.status, await deniedDetails.clone().text()).toBe(200);
  expect(InsightsCallsResponse.parse(await deniedDetails.json())).toEqual({
    calls: [],
    nextCursor: null,
  });
}, 120_000);
