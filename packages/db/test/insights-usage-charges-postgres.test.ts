import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  InsightsCallsQuery,
  InsightsUsageQuery,
  type InsightsUsageResponse,
} from "@opengeni/contracts/insights-usage";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  ensureManagedAccessForUser,
  getOrganizationPrivateSessionSettings,
  readInsightsCalls,
  readInsightsUsage,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
  withSessionRlsActorContext,
} from "../src";

// Spend's charged amounts come from the credit ledger: each model debit is
// matched to its call (chat, provider, model, schedule) and summed per bucket.
// The reader sums them per bucket and call before classifying, so these pin
// the exact amounts per bucket, per group and in the prior window, including
// calls charged twice (in different buckets too), debits whose call is
// unknown, and debits that must not count.
//
// The readers are SECURITY DEFINER, so they run as the tables' owner, which
// FORCE RLS binds unless the owner bypasses row security: these use the
// strictest posture (docs/deployment.md's non-superuser owner and a dedicated
// schema), where a predicate the row policies must run first decides whether
// an index can serve the read at all. The superuser-owned shared template
// bypasses those policies and cannot show it.

let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase(
    "insights-usage-charges",
    "usage_charges_data",
  );
  if (!acquired) throw new Error("PostgreSQL restricted-runtime fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Debit = {
  at: Date;
  amount: number;
  /** The call's model; null when the debit names no recorded call. */
  model: string | null;
};

function expected(debits: Debit[], since: Date, until: Date, bucket: (at: Date) => number) {
  const inside = debits.filter((d) => d.at >= since && d.at < until);
  const byBucket = new Map<number, number>();
  const byGroup = new Map<string, number>();
  for (const debit of inside) {
    const start = bucket(debit.at);
    byBucket.set(start, (byBucket.get(start) ?? 0) + debit.amount);
    const key = debit.model === null ? "restricted" : `item:openai/${debit.model}`;
    byGroup.set(key, (byGroup.get(key) ?? 0) + debit.amount);
  }
  return { total: inside.reduce((sum, d) => sum + d.amount, 0), byBucket, byGroup };
}

function charged(response: InsightsUsageResponse) {
  return {
    total: response.totals.chargedMicros,
    byBucket: new Map(
      response.series
        .filter((point) => point.measures.chargedMicros > 0)
        .map((point) => [Date.parse(point.start), point.measures.chargedMicros]),
    ),
    byGroup: new Map(
      response.groups
        .filter((group) => group.measures.chargedMicros > 0)
        .map((group) => [group.key, group.measures.chargedMicros]),
    ),
  };
}

test("charged amounts per bucket, group and prior window match the ledger exactly", async () => {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "insights charges",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "insights charges",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const accountId = grant.accountId;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "m",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const other = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "m",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const schedules = [crypto.randomUUID(), crypto.randomUUID()];
  const now = new Date();
  const weekSince = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 6 * DAY;
  const fiveMinuteFloor = Math.floor(now.getTime() / (5 * MINUTE)) * 5 * MINUTE;

  // Each call's model, when it ran, and its debits. Calls spread over two chats
  // and two schedules, so the identity debits are summed under is pinned too.
  const calls: Array<{
    model: string;
    at: Date;
    debits: Array<[Date, number]>;
    sessionId?: string;
    scheduleId?: string | undefined;
  }> = [];
  for (let day = 0; day < 6; day += 1) {
    for (let n = 0; n < 4; n += 1) {
      const at = new Date(weekSince + day * DAY + (2 + n) * HOUR);
      const amount = 100 * (day + 1) + n;
      calls.push({
        model: n % 2 === 0 ? "m-even" : "m-odd",
        at,
        sessionId: n === 1 ? other.id : session.id,
        scheduleId: n < 3 && day % 3 !== 2 ? schedules[(day + n) % 2] : undefined,
        // Every fourth call was charged twice, once a day later.
        debits:
          n === 3
            ? [
                [at, amount],
                [new Date(at.getTime() + DAY), 7],
              ]
            : [[at, amount]],
      });
    }
  }
  // The prior week.
  calls.push({
    model: "m-even",
    at: new Date(weekSince - DAY),
    debits: [[new Date(weekSince - DAY), 1_000]],
  });
  // The last hour, in separate five-minute bins; one call charged in two bins.
  for (let bin = 1; bin <= 4; bin += 1) {
    const at = new Date(fiveMinuteFloor - (5 * bin + 2) * MINUTE);
    calls.push({
      model: bin % 2 === 0 ? "m-even" : "m-odd",
      at,
      sessionId: bin % 2 === 0 ? other.id : session.id,
      scheduleId: bin === 3 ? schedules[0] : undefined,
      debits:
        bin === 2
          ? [
              [at, 20 + bin],
              [new Date(at.getTime() + 5 * MINUTE), 3],
            ]
          : [[at, 20 + bin]],
    });
  }

  const debits: Debit[] = calls.flatMap((call) =>
    call.debits.map(([at, amount]) => ({ at, amount, model: call.model })),
  );
  // A debit naming its chat but no recorded call, and one naming neither.
  const orphanAt = new Date(weekSince + 3 * DAY + 5 * HOUR);
  debits.push({ at: orphanAt, amount: 55, model: null });
  debits.push({ at: new Date(orphanAt.getTime() + HOUR), amount: 66, model: null });

  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    let index = 0;
    for (const call of calls) {
      index += 1;
      const turnId = crypto.randomUUID();
      const sourceKey = `response:${index}`;
      await tx`
        insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
          provider_api, model, billing_path, priced_cost_micros, input_tokens, output_tokens, occurred_at,
          scheduled_task_id)
        values (${accountId}, ${workspaceId}, ${call.sessionId ?? session.id}, ${turnId}, ${sourceKey}, 'openai',
          'responses', ${call.model}, 'opengeni_credits', 1, 10, 5, ${call.at}, ${call.scheduleId ?? null})`;
      let copy = 0;
      for (const [at, amount] of call.debits) {
        copy += 1;
        await tx`
          insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
            source_id, idempotency_key, occurred_at, metadata)
          values (${accountId}, ${workspaceId}, 'model_usage_debit', ${-amount}, 'model_response',
            ${`${turnId}:${sourceKey}`}, ${`charge-${suffix}-${index}-${copy}`}, ${at},
            ${tx.json({ sessionId: session.id, turnId, sourceKey })})`;
      }
      // Neither counts: a refund credit and another entry type on the same call.
      await tx`
        insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
          source_id, idempotency_key, occurred_at)
        values (${accountId}, ${workspaceId}, 'model_usage_debit', 9, 'model_response',
            ${`${turnId}:${sourceKey}`}, ${`refund-${suffix}-${index}`}, ${call.at}),
          (${accountId}, ${workspaceId}, 'credit_purchase', -11, 'model_response',
            ${`${turnId}:${sourceKey}`}, ${`other-${suffix}-${index}`}, ${call.at})`;
    }
    await tx`
      insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
        source_id, idempotency_key, occurred_at, metadata)
      values (${accountId}, ${workspaceId}, 'model_usage_debit', -55, 'model_response',
          ${`${crypto.randomUUID()}:missing`}, ${`orphan-${suffix}-1`}, ${orphanAt},
          ${tx.json({ sessionId: other.id })}),
        (${accountId}, ${workspaceId}, 'model_usage_debit', -66, 'model_response',
          'not-a-call', ${`orphan-${suffix}-2`}, ${new Date(orphanAt.getTime() + HOUR)}, '{}'::jsonb)`;
  });

  const read = async (range: string, workspace: string | null) =>
    await readInsightsUsage(client.db, {
      accountId,
      workspaceId: workspace,
      detailsWorkspaceIds: [workspaceId],
      now,
      query: InsightsUsageQuery.parse({ range, groupBy: "model" }),
    });
  const day = (at: Date) => Math.floor(at.getTime() / DAY) * DAY;
  const hour = (at: Date) => Math.floor(at.getTime() / HOUR) * HOUR;
  const fiveMinutes = (at: Date) => Math.floor(at.getTime() / (5 * MINUTE)) * 5 * MINUTE;

  for (const workspace of [workspaceId, null]) {
    const week = await read("week", workspace);
    const weekExpected = expected(debits, new Date(weekSince), now, day);
    expect(weekExpected.byBucket.size).toBeGreaterThan(5);
    expect(charged(week)).toEqual(weekExpected);
    const prior = expected(
      debits,
      new Date(Date.parse(week.priorWindowStart)),
      new Date(Date.parse(week.priorWindowEnd)),
      day,
    );
    expect(prior.total).toBe(1_000);
    expect(week.prior?.chargedMicros).toBe(prior.total);

    const lastDay = await read("24h", workspace);
    expect(charged(lastDay)).toEqual(
      expected(debits, new Date(Date.parse(lastDay.windowStart)), now, hour),
    );

    const lastHour = await read("1h", workspace);
    const lastHourExpected = expected(
      debits,
      new Date(Date.parse(lastHour.windowStart)),
      now,
      fiveMinutes,
    );
    expect(lastHourExpected.byBucket.size).toBeGreaterThanOrEqual(4);
    expect(charged(lastHour)).toEqual(lastHourExpected);
  }

  // Below the classification: the charge rows carry each debit summed under
  // its call's chat (or the debit's own sessionId when no call is recorded),
  // provider, model and schedule per bucket, exactly as matching every debit
  // to its call one by one does. Debits outside any workspace count too.
  await shared.admin`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at, metadata)
    values (${accountId}, null, 'model_usage_debit', -77, 'model_response',
      ${`${crypto.randomUUID()}:unassigned`}, ${`unassigned-${suffix}`}, ${orphanAt},
      ${shared.admin.json({ sessionId: session.id })})`;
  const bucketOf = (column: string) =>
    `case when $5::text='five_minutes'
      then date_bin('5 minutes'::interval,${column},'2000-01-01 00:00:00+00'::timestamptz)
      else date_trunc($5::text,${column} at time zone 'UTC') at time zone 'UTC' end`;
  // One text row per identity and bucket; NULL identity fields stay distinct.
  const summed = (from: string) =>
    `select concat_ws('|', coalesce(session_id::text, '-'), coalesce(provider, '-'), coalesce(model, '-'),
        coalesce(scheduled_task_id::text, '-'), bucket, sum(charged)) as row
      from (${from}) charges
      group by session_id, provider, model, scheduled_task_id, bucket order by 1`;
  const uuidPattern =
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
  const windows: Array<[Date, Date, string]> = [
    [new Date(weekSince - 7 * DAY), now, "day"],
    [new Date(now.getTime() - DAY), now, "hour"],
    [new Date(fiveMinuteFloor - HOUR), now, "five_minutes"],
  ];
  const compared = new Set<string>();
  // One connection, whose index statistics are flushed before the next test
  // counts the ledger tuples a calls page reads.
  const oracle = await shared.admin.reserve();
  try {
    for (const workspace of [workspaceId, null]) {
      for (const [since, until, granularity] of windows) {
        const args = [accountId, workspace, since, until, granularity];
        // As the owner, like the definer reader that calls it.
        await oracle`begin`;
        let charges: { row: string }[];
        try {
          await oracle.unsafe(`set local role "${shared.ownerRole}"`);
          await oracle`select set_config('opengeni.account_id', ${accountId}, true),
          set_config('opengeni.workspace_id', ${workspace ?? ""}, true),
          set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
          charges = await oracle.unsafe<{ row: string }[]>(
            summed(`select session_id, provider, model, scheduled_task_id, ${bucketOf("occurred_at")} as bucket,
              (m->>'chargedMicros')::bigint as charged
            from opengeni_insights_internal.insights_usage_amount_inputs($1, $2, $3, $4, $5)
            where charge_row`),
            args,
          );
        } finally {
          await oracle`rollback`;
        }
        const perDebit = await oracle.unsafe<{ row: string }[]>(
          summed(`select coalesce(f.session_id, case when c.metadata->>'sessionId' ~ '${uuidPattern}$'
              then (c.metadata->>'sessionId')::uuid end) as session_id, f.provider, f.model, f.scheduled_task_id,
            ${bucketOf("c.occurred_at")} as bucket, -c.amount_micros as charged
          from credit_ledger_entries c
          left join model_call_facts f on f.account_id = c.account_id and f.workspace_id = c.workspace_id
            and f.turn_id::text || ':' || f.source_key = c.source_id
          where c.account_id = $1 and c.workspace_id is not distinct from $2::uuid
            and c.type = 'model_usage_debit' and c.source_type = 'model_response' and c.amount_micros < 0
            and c.occurred_at >= $3 and c.occurred_at < $4`),
          args,
        );
        expect(charges.map((charge) => charge.row)).toEqual(perDebit.map((debit) => debit.row));
        for (const charge of charges) compared.add(`${workspace}|${charge.row}`);
      }
    }
  } finally {
    await oracle`select pg_stat_force_next_flush()`;
    await oracle`select 1`;
    oracle.release();
  }
  // Both chats, both schedules and no schedule, the debit's own chat, and the
  // debit outside any workspace were all among the compared rows.
  const rows = [...compared].join("\n");
  for (const id of [session.id, other.id, ...schedules]) expect(rows).toContain(id);
  expect(rows).toContain(`null|${session.id}|-|-|-|`);
  expect(rows).toContain(`|${other.id}|-|-|-|`);
  expect(compared.size).toBeGreaterThan(20);
}, 300_000);

test("a page of recent calls reads only its own calls' debits", async () => {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "insights calls",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "insights calls",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "m",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const now = new Date();
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
        provider_api, model, billing_path, priced_cost_micros, input_tokens, output_tokens, occurred_at)
      select ${grant.accountId}::uuid, ${workspaceId}::uuid, ${session.id}::uuid, gen_random_uuid(),
        'k' || n, 'openai', 'responses', 'm', 'opengeni_credits', 1, 10, 5,
        ${now}::timestamptz - (n || ' minutes')::interval
      from generate_series(1, 1000) n`;
    // One debit of n micros per call; every third call was charged twice.
    await tx`
      insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
        source_id, idempotency_key, occurred_at)
      select f.account_id, f.workspace_id, 'model_usage_debit', -(substr(f.source_key, 2)::bigint),
        'model_response', f.turn_id::text || ':' || f.source_key, 'charged-' || f.id || '-' || copy,
        f.occurred_at
      from model_call_facts f cross join generate_series(1, 2) copy
      where f.account_id = ${grant.accountId}::uuid
        and (copy = 1 or substr(f.source_key, 2)::bigint % 3 = 0)`;
  });
  await shared.admin`analyze model_call_facts`;
  await shared.admin`analyze credit_ledger_entries`;
  const tuplesRead = async () => {
    await shared.admin`select pg_stat_clear_snapshot()`;
    const [row] = await shared.admin<{ tuples: string }[]>`
      select coalesce(sum(idx_tup_read), 0)::text as tuples from pg_stat_user_indexes
      where schemaname = ${shared.schema} and relname = 'credit_ledger_entries'`;
    return Number(row!.tuples);
  };
  const before = await tuplesRead();
  // One connection, so it can flush its statistics right after the read.
  const reader = createDb(shared.appUrl, { max: 1, searchPath: shared.schema });
  const page = await readInsightsCalls(reader.db, {
    accountId: grant.accountId,
    workspaceId,
    detailsWorkspaceIds: [workspaceId],
    now,
    query: InsightsCallsQuery.parse({ range: "30d" }),
  });
  expect(page.calls.length).toBeGreaterThan(10);
  for (const [index, call] of page.calls.entries()) {
    const n = index + 1;
    expect(call.chargedMicros).toBe(n % 3 === 0 ? 2 * n : n);
  }
  await reader.db.execute(sql`select pg_stat_force_next_flush()`);
  await reader.db.execute(sql`select 1`);
  await reader.close();
  let after = before;
  for (let attempt = 0; attempt < 50 && after === before; attempt += 1) {
    await Bun.sleep(100);
    after = await tuplesRead();
  }
  expect(after).toBeGreaterThan(before);
  // Each listed call's charge is an index probe for its own debits (one or
  // two). Matching the debit's source with an expression the ledger's row
  // policies must run first made every listed call read the whole account.
  expect(after - before).toBeLessThanOrEqual(4 * page.calls.length);
}, 300_000);

test("recent calls show a private chat only to its owner", async () => {
  const suffix = crypto.randomUUID();
  const userId = `insights-calls-private-${suffix}`;
  const ownerSubjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Insights calls owner",
  });
  const grant = access.workspaceGrants[0]!;
  const accountId = grant.accountId;
  const workspaceId = grant.workspaceId!;
  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const settings = await getOrganizationPrivateSessionSettings(client.db, {
    organizationId: accountId,
    actorSubjectId: ownerSubjectId,
  });
  await updateOrganizationPrivateSessionSettings(client.db, {
    organizationId: accountId,
    actorSubjectId: ownerSubjectId,
    enabled: true,
    expectedVersion: settings.version,
    operationId: crypto.randomUUID(),
  });
  const create = async (initialMessage: string) =>
    await withSessionRlsActorContext({ subjectId: ownerSubjectId }, () =>
      createSession(client.db, {
        accountId,
        workspaceId,
        initialMessage,
        resources: [],
        metadata: {},
        model: "m",
        reasoningEffort: "low",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: ownerSubjectId },
        createdByContext: {},
      }),
    );
  const privateSession = await create("private calls");
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: privateSession.id,
    actorSubjectId: ownerSubjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `insights-calls-private-${suffix}`,
  });
  const sharedSession = await create("shared calls");
  const now = new Date();
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
        provider_api, model, billing_path, priced_cost_micros, input_tokens, output_tokens, occurred_at)
      select ${accountId}::uuid, ${workspaceId}::uuid,
        case when n % 2 = 0 then ${privateSession.id}::uuid else ${sharedSession.id}::uuid end,
        gen_random_uuid(), 'k' || n, 'openai', 'responses', 'm', 'opengeni_credits', 1, 10, 5,
        ${now}::timestamptz - (n || ' minutes')::interval
      from generate_series(1, 6) n`;
    await tx`
      insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
        source_id, idempotency_key, occurred_at)
      select f.account_id, f.workspace_id, 'model_usage_debit', -10, 'model_response',
        f.turn_id::text || ':' || f.source_key, 'private-' || f.id, f.occurred_at
      from model_call_facts f where f.account_id = ${accountId}::uuid`;
  });
  const read = async (subjectId: string, rootSessionId?: string) =>
    await withSessionRlsActorContext({ subjectId }, () =>
      readInsightsCalls(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now,
        query: InsightsCallsQuery.parse(
          rootSessionId === undefined ? { range: "week" } : { range: "week", rootSessionId },
        ),
      }),
    );
  const sessions = (page: Awaited<ReturnType<typeof read>>) =>
    page.calls.map((call) => [call.sessionId, call.sessionKind, call.chargedMicros]);

  const owner = await read(ownerSubjectId);
  expect(sessions(owner)).toEqual(
    [1, 2, 3, 4, 5, 6].map((n) => [
      n % 2 === 0 ? privateSession.id : sharedSession.id,
      "visible",
      10,
    ]),
  );
  expect(sessions(await read(ownerSubjectId, privateSession.id))).toEqual(
    [2, 4, 6].map(() => [privateSession.id, "visible", 10]),
  );

  const stranger = `user:stranger-${suffix}`;
  expect(sessions(await read(stranger))).toEqual(
    [1, 3, 5].map(() => [sharedSession.id, "visible", 10]),
  );
  expect((await read(stranger, privateSession.id)).calls).toEqual([]);
  expect(sessions(await read(stranger, sharedSession.id))).toEqual(
    [1, 3, 5].map(() => [sharedSession.id, "visible", 10]),
  );
}, 300_000);

test("the ledger's owner policies skip per-row checks the tenant policy already answers", async () => {
  const policies = await shared.admin<
    { name: string; cmd: string; roles: string[]; qual: string }[]
  >`
    select policyname as name, cmd, roles, qual from pg_policies
    where schemaname = ${shared.schema} and tablename = 'credit_ledger_entries'
      and policyname in ('subscription_plan_maintenance_inventory_read', 'video_allowance_owner_read',
        'credit_ledger_account_workspace_isolation')
    order by policyname`;
  expect(policies.map((policy) => policy.name)).toEqual([
    "credit_ledger_account_workspace_isolation",
    "subscription_plan_maintenance_inventory_read",
    "video_allowance_owner_read",
  ]);
  const [tenant, inventory, video] = policies;
  expect(inventory).toMatchObject({ cmd: "SELECT", roles: ["public"] });
  // A scalar subquery is an init plan: evaluated once, not per ledger row.
  expect(inventory!.qual).toMatch(
    new RegExp(
      `^\\( SELECT .*CURRENT_USER.*= '${shared.ownerRole}'::text.*session_tenancy_fence_owner_policy_active\\(`,
      "s",
    ),
  );
  // The capability lookup runs only for a row the tenant policy does not
  // already show. The guard must stay that policy's exact expression: a
  // different tenant policy needs this guard changed with it.
  expect(tenant).toMatchObject({ cmd: "ALL", roles: ["public"] });
  expect(tenant!.qual).toMatch(
    /^(\S+\.)?optional_workspace_rls_visible\(account_id, workspace_id\)$/,
  );
  expect(video).toMatchObject({ cmd: "SELECT", roles: ["public"] });
  expect(video!.qual).toBe(
    `((CURRENT_USER = '${shared.ownerRole}'::name) AND (${tenant!.qual} IS NOT TRUE) AND ` +
      video!.qual.match(
        /(\S+\.)?usage_allowance_capability_active\(account_id, workspace_id\)\)$/,
      )![0],
  );
});
