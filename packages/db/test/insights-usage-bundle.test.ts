import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  getOrganizationPrivateSessionSettings,
  readWorkspaceInsightsUsageBundle,
  registerDbBinding,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
  withSessionRlsActorContext,
  type Database,
  type DbClient,
  type WorkspaceInsightsUsageBundle,
  type WorkspaceInsightsUsageBundleInput,
} from "../src";
import {
  aggregateWarmSecondsByGroup,
  sumUsageQuantityByDay,
  sumUsageQuantityByHour,
  sumUsageQuantityInRange,
  sumUsageQuantitySinceForInsights,
} from "./insights-reference-reads";
import { writerApplicationName } from "../src/application-name";
import * as schema from "../src/schema";

setDefaultTimeout(120_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

async function acquireDatabase(): Promise<SharedTestDatabase | null> {
  const adminUrl = process.env.OPENGENI_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_TEST_POSTGRES_APP_URL;
  if (!adminUrl && !appUrl) return await acquireSharedTestDatabase("insights-usage-bundle");
  if (!adminUrl || !appUrl) {
    throw new Error(
      "OPENGENI_TEST_POSTGRES_ADMIN_URL and OPENGENI_TEST_POSTGRES_APP_URL must be set together",
    );
  }
  const admin = postgres(adminUrl, { max: 4 });
  return {
    admin,
    adminUrl,
    appUrl,
    release: async () => await admin.end().catch(() => undefined),
  };
}

beforeAll(async () => {
  shared = await acquireDatabase();
  if (!shared) return;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type Fixture = {
  workspaceId: string;
  ownerSubjectId: string;
  input: WorkspaceInsightsUsageBundleInput;
};

async function fixture(): Promise<Fixture> {
  if (!shared || !client) throw new Error("PostgreSQL test database unavailable");
  const suffix = crypto.randomUUID();
  const userId = `insights-usage-bundle-${suffix}`;
  const ownerSubjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Insights usage bundle owner",
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;

  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${grant.accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const privateSettings = await getOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: ownerSubjectId,
  });
  await updateOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: ownerSubjectId,
    enabled: true,
    expectedVersion: privateSettings.version,
    operationId: crypto.randomUUID(),
  });

  const privateSession = await withSessionRlsActorContext({ subjectId: ownerSubjectId }, () =>
    createSession(client!.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "private usage bundle",
      resources: [],
      metadata: {},
      model: "fixture-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: ownerSubjectId },
      createdByContext: {},
    }),
  );
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: privateSession.id,
    actorSubjectId: ownerSubjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `insights-usage-bundle-private-${suffix}`,
  });
  const sharedSession = await withSessionRlsActorContext({ subjectId: ownerSubjectId }, () =>
    createSession(client!.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "shared usage bundle",
      resources: [],
      metadata: {},
      model: "fixture-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: ownerSubjectId },
      createdByContext: {},
    }),
  );

  const now = new Date();
  const until = new Date(now.getTime() + 60_000);
  const since = new Date(now.getTime() - 60 * 60_000);
  const priorUntil = since;
  const priorSince = new Date(since.getTime() - 60 * 60_000);
  const currentAt = new Date(now.getTime() + 1_000);
  const priorAt = new Date(now.getTime() - 90 * 60_000);
  const monthSince = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const privateGroup = privateSession.sandboxGroupId ?? privateSession.id;
  const sharedGroup = sharedSession.sandboxGroupId ?? sharedSession.id;
  const workspaceGroup = sharedGroup;
  const values: Array<[string, number, string, string | null, string | null, Date]> = [];
  const add = (
    eventType: string,
    quantity: number,
    unit: string,
    sessionId: string | null,
    sourceResourceId: string | null,
    occurredAt: Date,
  ) => values.push([eventType, quantity, unit, sessionId, sourceResourceId, occurredAt]);

  for (const [sessionId, factor, groupId] of [
    [privateSession.id, 1, privateGroup],
    [sharedSession.id, 2, sharedGroup],
    [null, 4, workspaceGroup],
  ] as const) {
    add("model.cost", 10 * factor, "micros", sessionId, null, currentAt);
    add("sandbox.warm_seconds", 20 * factor, "seconds", sessionId, `${groupId}:1`, currentAt);
    add("model.cost", factor, "micros", sessionId, null, priorAt);
    add("sandbox.warm_seconds", 2 * factor, "seconds", sessionId, `${groupId}:0`, priorAt);
    add("model.tokens", 100 * factor, "tokens", sessionId, null, currentAt);
    add("agent_run.created", factor, "runs", sessionId, null, currentAt);
  }
  add("sandbox.warm_seconds", 5, "seconds", null, "not-a-uuid:1", currentAt);
  add(
    "sandbox.warm_seconds",
    6,
    "seconds",
    null,
    "77777777-7777-7777-8777-777777777777:1",
    currentAt,
  );
  add("model.tokens", 999, "tokens", null, null, monthSince);
  add("agent_run.created", 13, "runs", null, null, monthSince);
  add("irrelevant.event", 999_999, "units", null, null, currentAt);

  for (const [index, value] of values.entries()) {
    await shared.admin`
      insert into usage_events (
        account_id, workspace_id, event_type, quantity, unit, session_id,
        source_resource_id, idempotency_key, occurred_at
      ) values (
        ${grant.accountId}, ${workspaceId}, ${value[0]}, ${value[1]}, ${value[2]},
        ${value[3]}, ${value[4]}, ${`usage-bundle-${suffix}-${index}`}, ${value[5]}
      )`;
  }

  return {
    workspaceId,
    ownerSubjectId,
    input: {
      workspaceId,
      since,
      until,
      priorSince,
      priorUntil,
      monthSince,
      granularity: "day",
      warmGroupLimit: 24,
    },
  };
}

async function legacyUsageBundle(
  db: Database,
  input: WorkspaceInsightsUsageBundleInput,
): Promise<WorkspaceInsightsUsageBundle> {
  const current = { workspaceId: input.workspaceId, since: input.since, until: input.until };
  const prior = {
    workspaceId: input.workspaceId,
    since: input.priorSince,
    until: input.priorUntil,
  };
  const series = input.granularity === "hour" ? sumUsageQuantityByHour : sumUsageQuantityByDay;
  const [
    workspaceCreditMicros,
    priorWorkspaceCreditMicros,
    warmSeconds,
    priorWarmSeconds,
    costBuckets,
    warmBuckets,
    warmGroups,
    billableTokensUsed,
    agentRunsUsed,
  ] = await Promise.all([
    sumUsageQuantityInRange(db, { ...current, eventType: "model.cost" }),
    sumUsageQuantityInRange(db, { ...prior, eventType: "model.cost" }),
    sumUsageQuantityInRange(db, { ...current, eventType: "sandbox.warm_seconds" }),
    sumUsageQuantityInRange(db, { ...prior, eventType: "sandbox.warm_seconds" }),
    series(db, { ...current, eventType: "model.cost" }),
    series(db, { ...current, eventType: "sandbox.warm_seconds" }),
    aggregateWarmSecondsByGroup(db, { ...current, limit: input.warmGroupLimit ?? 24 }),
    sumUsageQuantitySinceForInsights(db, {
      workspaceId: input.workspaceId,
      eventType: "model.tokens",
      since: input.monthSince,
    }),
    sumUsageQuantitySinceForInsights(db, {
      workspaceId: input.workspaceId,
      eventType: "agent_run.created",
      since: input.monthSince,
    }),
  ]);
  const buckets = new Map(
    [...new Set([...costBuckets.keys(), ...warmBuckets.keys()])].map((bucket) => [
      bucket,
      {
        costMicros: costBuckets.has(bucket) ? (costBuckets.get(bucket) ?? 0) : null,
        warmSeconds: warmBuckets.get(bucket) ?? 0,
      },
    ]),
  );
  return {
    workspaceCreditMicros,
    priorWorkspaceCreditMicros,
    warmSeconds,
    priorWarmSeconds,
    buckets,
    warmGroups,
    billableTokensUsed,
    agentRunsUsed,
  };
}

function comparable(bundle: WorkspaceInsightsUsageBundle) {
  return {
    ...bundle,
    buckets: [...bundle.buckets.entries()].sort(([left], [right]) => left.localeCompare(right)),
    warmGroups: [...bundle.warmGroups].sort((left, right) =>
      left.groupId.localeCompare(right.groupId),
    ),
  };
}

function instrumentedDb(statements: string[]): { db: Database; close: () => Promise<void> } {
  if (!shared) throw new Error("PostgreSQL test database unavailable");
  const raw = postgres(shared.appUrl, {
    max: 8,
    prepare: false,
    connection: { application_name: writerApplicationName("test") },
    debug: (_connection, query) => statements.push(query),
  });
  const db = drizzle(raw, { schema }) as unknown as Database;
  registerDbBinding(db, { rlsStrategy: "force" });
  return { db, close: () => raw.end() };
}

describe("Workspace Insights usage bundle", () => {
  test("equal warm groups use the same ID ordering before and after the candidate limit and folding", async () => {
    if (!shared || !client) return;
    const { workspaceId, ownerSubjectId, input } = await fixture();
    const groups =
      await shared.admin`with ids as materialized (select gen_random_uuid() as id from generate_series(1,160))
      insert into sessions(id,account_id,workspace_id,initial_message,model,reasoning_effort,latency_mode,
        sandbox_backend,sandbox_group_id,tool_policy,root_session_id,status,visibility)
      select ids.id,w.account_id,w.id,'tie','test','medium','standard','none',ids.id,
        '{"mode":"explicit","inheritedFromSessionId":null}',ids.id,'idle','workspace_shared'
      from ids cross join workspaces w where w.id=${workspaceId} returning id`;
    const ids = groups.map((group) => String(group.id)).sort();
    const until = new Date(Date.now() - 86400000),
      since = new Date(+until - 86400000);
    await shared.admin`insert into usage_events(account_id,workspace_id,event_type,quantity,unit,session_id,
        source_resource_id,idempotency_key,occurred_at)
      select account_id,workspace_id,'sandbox.warm_seconds',600,'seconds',id,id::text||':1',id::text,
        ${until}::timestamptz-interval '12 hours' from sessions where workspace_id=${workspaceId} and id in ${shared.admin(ids)}`;
    const read = async () =>
      withSessionRlsActorContext({ subjectId: ownerSubjectId }, async () =>
        (
          await readWorkspaceInsightsUsageBundle(client!.db, { ...input, since, until })
        ).warmGroups.map((group) => group.groupId),
      );
    expect(await read()).toEqual(ids.slice(0, 24));
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_variable_set_attachments_v1','1',true)`;
      await tx`select opengeni_private.maintain_activity_hours_v1() from generate_series(1,16)`;
      const [row] = await tx`select count(*)::int as n from opengeni_private.activity_usage_hours
        where workspace_id=${workspaceId} and not daily and quantity=600`;
      expect(row?.n).toBe(160);
    });
    expect(await read()).toEqual(ids.slice(0, 24));
  });

  test("Activity usage keeps complete amounts but only shows accessible warm groups", async () => {
    if (!shared || !client) return;
    const { workspaceId: w, ownerSubjectId } = await fixture();
    const role = decodeURIComponent(new URL(shared.appUrl).username);
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_variable_set_attachments_v1','1',true)`;
      const [rights] = await tx`select has_function_privilege(${role},
        'opengeni_private.activity_usage_hours_v1(uuid,timestamptz,timestamptz,text[])','EXECUTE') as reader,
        has_table_privilege(${role},'opengeni_private.activity_usage_hours','SELECT') as direct`;
      expect(rights).toEqual({ reader: true, direct: false });
      const [scope] =
        await tx`select account_id from opengeni_private.activity_scopes where workspace_id=${w}`;
      // Move the entire fixture into a closed hour, including the owner-only group.
      await tx`update usage_events set occurred_at=date_trunc('hour',now(),'UTC')-interval '2 hours' where workspace_id=${w}`;
      await tx`set local role ${tx(role)}`;
      await tx`select set_config('opengeni.account_id',${scope!.account_id},true),set_config('opengeni.workspace_id',${w},true)`;
      for (const folded of [false, true]) {
        // The account also owns a personal workspace. The queue is global.
        if (folded)
          await tx`select opengeni_private.maintain_activity_hours_v1() from generate_series(1,8)`;
        for (const actor of [ownerSubjectId, "user:other"]) {
          await tx`select set_config('opengeni.subject_id',${actor},true)`;
          const [diff] = await tx`with params as (
            select date_trunc('hour',now(),'UTC')-interval '2 hours' as lo,
              array['model.cost','sandbox.warm_seconds','model.tokens','agent_run.created'] as kinds
          ), expected as (
            select event_type,case when event_type='sandbox.warm_seconds' then split_part(source_resource_id,':',1) end as gid,sum(quantity)
            from params p cross join lateral opengeni_private.complete_workspace_insights_usage_projection(${w},lo,'infinity',kinds) group by 1,2
          ), actual as (
            select event_type,source_resource_id,sum(quantity) from params p cross join lateral
              opengeni_private.activity_usage_hours_v1(${w},lo,'infinity',kinds) group by 1,2
          ) select count(*)::int as n from ((table expected except all table actual) union all (table actual except all table expected)) d`;
          expect(diff?.n).toBe(0);
        }
      }
      await expect(
        tx.savepoint(async (sp) => {
          await sp`select * from opengeni_private.activity_usage_hours_v1(${crypto.randomUUID()},now(),now(),array['model.cost'])`;
        }),
      ).rejects.toMatchObject({ code: "42501" });
      await tx`reset role`;
      const [folded] =
        await tx`select count(*)::int as n from opengeni_private.activity_usage_hours where workspace_id=${w}`;
      expect(folded?.n).toBeGreaterThan(0);
    });
  });

  test("aggregates the current window in one grouping-sets pass without materializing it", async () => {
    const source = await Bun.file(
      new URL("../src/insights-usage-bundle.ts", import.meta.url),
    ).text();
    expect(source).not.toContain("as materialized");
    expect(source.match(/group by grouping sets/g)).toHaveLength(1);
    expect(source).not.toContain("prior_visible");
    expect(source).not.toContain("month_visible");
  });

  test("matches the nine legacy reads for shared/private and workspace-level usage", async () => {
    if (!shared || !client) return;
    const seeded = await fixture();
    // Independent raw ledger oracle, not the released strict-`>` helper.
    const [month] = await shared.admin<Array<{ tokens: string; runs: string }>>`
      select coalesce(sum(quantity) filter (where event_type = 'model.tokens'), 0)::text as tokens,
        coalesce(sum(quantity) filter (where event_type = 'agent_run.created'), 0)::text as runs
      from usage_events where workspace_id = ${seeded.workspaceId}
        and occurred_at >= ${seeded.input.monthSince}`;
    expect(month).toEqual({ tokens: "1699", runs: "20" });
    const cases = [
      { subjectId: seeded.ownerSubjectId, input: seeded.input },
      {
        subjectId: seeded.ownerSubjectId,
        input: { ...seeded.input, granularity: "hour" as const },
      },
      { subjectId: `user:${crypto.randomUUID()}`, input: seeded.input },
    ];
    for (const testCase of cases) {
      const { subjectId, input } = testCase;
      const [legacy, bundled] = await withSessionRlsActorContext({ subjectId }, () =>
        Promise.all([
          legacyUsageBundle(client!.db, input),
          readWorkspaceInsightsUsageBundle(client!.db, input),
        ]),
      );
      const complete = await withSessionRlsActorContext({ subjectId: seeded.ownerSubjectId }, () =>
        legacyUsageBundle(client!.db, input),
      );
      expect(
        comparable({ ...bundled, warmGroups: [], billableTokensUsed: 0, agentRunsUsed: 0 }),
      ).toEqual(
        comparable({ ...complete, warmGroups: [], billableTokensUsed: 0, agentRunsUsed: 0 }),
      );
      expect(bundled.warmGroups).toEqual(
        legacy.warmGroups.filter((group) => !group.groupId.startsWith("77777777-")),
      );
      expect(bundled.warmSeconds).toBe(151);
      expect(bundled.billableTokensUsed).toBe(1699);
      expect(bundled.agentRunsUsed).toBe(20);
      expect(bundled.billableTokensUsed).toBe(Number(month!.tokens));
      expect(bundled.agentRunsUsed).toBe(Number(month!.runs));
      expect(bundled.warmGroups.every((group) => group.groupId !== "not-a-uuid")).toBe(true);
      expect(bundled.warmGroups.some((group) => group.groupId.startsWith("77777777-"))).toBe(false);
    }

    const emptyInput = {
      ...seeded.input,
      since: seeded.input.until,
      priorSince: seeded.input.priorUntil,
    };
    const [legacyEmpty, bundledEmpty] = await withSessionRlsActorContext(
      { subjectId: seeded.ownerSubjectId },
      () =>
        Promise.all([
          legacyUsageBundle(client!.db, emptyInput),
          readWorkspaceInsightsUsageBundle(client!.db, emptyInput),
        ]),
    );
    expect(comparable({ ...bundledEmpty, billableTokensUsed: 0, agentRunsUsed: 0 })).toEqual(
      comparable({ ...legacyEmpty, billableTokensUsed: 0, agentRunsUsed: 0 }),
    );
    expect(bundledEmpty.billableTokensUsed).toBe(1699);
    expect(bundledEmpty.agentRunsUsed).toBe(20);
    expect(bundledEmpty.workspaceCreditMicros).toBe(0);
    expect(bundledEmpty.warmSeconds).toBe(0);
    expect(bundledEmpty.buckets).toEqual(new Map());
    expect(bundledEmpty.warmGroups).toEqual([]);
  });

  test("reduces visible usage source invocations from nine to three exact windows", async () => {
    if (!shared) return;
    const seeded = await fixture();
    const legacyStatements: string[] = [];
    const legacyDb = instrumentedDb(legacyStatements);
    try {
      await withSessionRlsActorContext({ subjectId: seeded.ownerSubjectId }, () =>
        legacyUsageBundle(legacyDb.db, seeded.input),
      );
    } finally {
      await legacyDb.close();
    }
    const bundledStatements: string[] = [];
    const bundledDb = instrumentedDb(bundledStatements);
    try {
      await withSessionRlsActorContext({ subjectId: seeded.ownerSubjectId }, () =>
        readWorkspaceInsightsUsageBundle(bundledDb.db, seeded.input),
      );
    } finally {
      await bundledDb.close();
    }

    const source = "visible_workspace_insights_usage_events";
    const legacyInvocations = legacyStatements.reduce(
      (total, statement) => total + (statement.match(new RegExp(source, "g"))?.length ?? 0),
      0,
    );
    const projection = "activity_usage_hours_v1";
    const bundleQueries = bundledStatements.filter((statement) => statement.includes(projection));
    const bundledInvocations = bundleQueries.reduce(
      (total, statement) => total + (statement.match(new RegExp(projection, "g"))?.length ?? 0),
      0,
    );
    expect(legacyInvocations).toBe(9);
    expect(bundleQueries).toHaveLength(1);
    expect(bundledInvocations).toBe(3);
    expect(bundleQueries[0]).toContain("array['model.cost', 'sandbox.warm_seconds']::text[]");
    expect(bundleQueries[0]).toContain("array['model.tokens', 'agent_run.created']::text[]");
  });
});
