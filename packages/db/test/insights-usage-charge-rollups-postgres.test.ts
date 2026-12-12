import { afterAll, beforeAll, expect, test } from "bun:test";
import { InsightsCallsQuery, InsightsUsageQuery } from "@opengeni/contracts/insights-usage";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  appendSessionEvents,
  backfillModelCallFactsFromSessionEvents,
  createDb,
  createChannel,
  createScheduledTask,
  createSession,
  createWorkspace,
  ensureManagedAccessForUser,
  getOrganizationPrivateSessionSettings,
  insightsUsageChargeRollupMaintenanceAvailable,
  maintainInsightsUsageChargeRollups,
  readInsightsCalls,
  readInsightsUsage,
  reconcileModelCallFacts,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
  withSessionRlsActorContext,
} from "../src";

// Spend's charged amounts for complete hours come from hourly charge rollups
// (1972). Writers only append to two queues (debits, and call keys whose call
// changed); the worker folds them into the rollups and backfills scopes that
// are not ready. These pin that the rollups plus the unfolded queue rows
// always equal the debits' hourly groups, in one snapshot, through every
// write, move, deletion, batched fold, concurrent writer and backfill step;
// that the rollups alone equal them once folded; that no writer waits for
// another writer or for the fold; that Spend reads the same amounts whether a
// scope is ready, not ready, partly backfilled or not folded yet; and that
// recent calls filtered on call columns list exactly the calls the filter
// accepts (1973).
//
// The strictest posture (docs/deployment.md's non-superuser owner without
// BYPASSRLS, dedicated schema): the maintenance definer, the triggers and the
// readers run as that owner.

const NIL = "00000000-0000-0000-0000-000000000000";
const MAINTAIN = "opengeni_private.maintain_insights_usage_charge_rollups_v1(integer, boolean)";

/** Seeded 32-bit LCG; `Math.imul` keeps it exact and the high bits are the random ones. */
const lcg = (seed: number) => (n: number) => {
  seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
  return (seed >>> 16) % n;
};

let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;
let owner: postgres.Sql;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase(
    "insights-usage-charge-rollups",
    "charge_rollups_data",
  );
  if (!acquired) throw new Error("PostgreSQL restricted-runtime fixture unavailable");
  shared = acquired;
  // Every workspace here keeps the levels above its day rollups (1999), as
  // a large one does; one test sets a production-like threshold on its own
  // connection.
  const [database] = await shared.admin<{ name: string }[]>`select current_database() as name`;
  await shared.admin.unsafe(
    `alter database "${database!.name}" set opengeni.insights_usage_level_hours = '0'`,
  );
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
  owner = postgres(shared.ownerUrl, {
    max: 4,
    connection: { search_path: shared.schema },
    onnotice: () => {},
  });
}, 600_000);
afterAll(async () => {
  await owner?.end();
  await client?.close();
  await shared?.release();
}, 60_000);

/**
 * One round of the worker's maintenance, run as the owner: a fold pass, then
 * a backfill step, each its own transaction.
 */
async function maintainOnce(maxRows = 5_000, sql: postgres.Sql = owner): Promise<number> {
  const [fold] = await sql<{ units: number }[]>`
    select opengeni_private.maintain_insights_usage_charge_rollups_v1(${maxRows}::integer, false) as units`;
  const [step] = await sql<{ units: number }[]>`
    select opengeni_private.maintain_insights_usage_charge_rollups_v1(${maxRows}::integer, true) as units`;
  return fold!.units + step!.units;
}

/** Fold every queue and finish every backfill. */
async function maintain(maxRows = 5_000): Promise<void> {
  for (let calls = 0; calls < 10_000; calls++) {
    if ((await maintainOnce(maxRows)) === 0) return;
  }
  throw new Error("charge rollup maintenance did not finish");
}

/**
 * The rows by which one scope's rollups plus its unfolded queue rows differ
 * from its debits' hourly groups, all read in one statement (one snapshot);
 * empty when exact. With folded, the rollups alone.
 */
async function rollupDifference(accountId: string, scope: string | null, folded = false) {
  return [
    ...(await shared.admin`
    with raw as (
      select hour, session_id, provider, model, scheduled_task_id, charged_micros, debits
      from opengeni_insights_internal.insights_usage_charge_scan(${accountId}::uuid, ${scope}::uuid,
        '2000-01-01', '2100-01-01')
    ), combined as (
      select hour, session_id, provider, model, scheduled_task_id, sum(charged_micros)::bigint as charged_micros,
        sum(debits)::bigint as debits
      from (
        select hour, session_id, provider, model, scheduled_task_id, charged_micros, debits
        from opengeni_private.insights_usage_charge_rollups
        where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope}::uuid
        union all
        select * from opengeni_insights_internal.insights_usage_charge_unfolded(${accountId}::uuid,
          coalesce(${scope}::uuid, ${NIL}::uuid), 9223372036854775807, 9223372036854775807, '-infinity', 'infinity')
        where not ${folded}::boolean
      ) x
      group by 1, 2, 3, 4, 5 having sum(charged_micros) <> 0 or sum(debits) <> 0
    )
    select 'missing' as side, * from (select * from raw except all select * from combined) m
    union all
    select 'extra', * from (select * from combined except all select * from raw) e
    order by 2, 3, 4, 5, 6, 1`),
  ];
}

/** Queue rows of one account not folded yet. */
async function queued(accountId: string): Promise<number> {
  const [row] = await shared.admin<{ n: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_charge_pending
        where account_id = ${accountId}::uuid)
      + (select count(*)::int from opengeni_private.insights_usage_charge_call_changes
        where account_id = ${accountId}::uuid)
      + (select count(*)::int from opengeni_private.insights_usage_call_deltas
        where account_id = ${accountId}::uuid)
      + (select count(*)::int from opengeni_private.insights_usage_attr_changes
        where account_id = ${accountId}::uuid) as n`;
  return row!.n;
}

/**
 * The rows by which one folded scope's day rollups (1977) differ from its
 * hourly call rollups plus charge rollups summed per UTC day under each
 * chat's recorded attribute set, plus every chat whose recorded set is not
 * its current one; empty when exact.
 */
async function dayDifference(accountId: string, scope: string | null) {
  return [
    ...(await shared.admin`
    with absent as (
      select opengeni_insights_internal.insights_usage_dim_key(row(null, null, false, null, null, null, false, null,
        false, null, null, null, false, null, null, null, false)::opengeni_private.insights_usage_chat_attrs) as key
    ), source as (
      select c.hour, c.session_id, c.provider, c.model, c.payer, c.scheduled_task_id, c.calls, c."uncachedInput",
        c.output, c."listMicros", c."pricedCalls", 0::bigint as charged_micros, 0::bigint as debits
      from opengeni_private.insights_usage_hourly_rollups c
      where c.account_id = ${accountId}::uuid and c.workspace_id = ${scope}::uuid
      union all
      select d.hour, d.session_id, d.provider, d.model, 'opengeni_credits', d.scheduled_task_id, 0, 0, 0, 0, 0,
        d.charged_micros, d.debits
      from opengeni_private.insights_usage_charge_rollups d
      where d.account_id = ${accountId}::uuid and d.workspace_id is not distinct from ${scope}::uuid
    ), expected as (
      select date_trunc('day', s.hour at time zone 'UTC') at time zone 'UTC' as day,
        case when ${scope}::uuid is null then null else coalesce(k.attrs_key, (select key from absent)) end as attrs,
        s.provider, s.model, s.payer, s.scheduled_task_id, sum(s.calls)::bigint as calls,
        sum(s."uncachedInput")::bigint as uncached, sum(s.output)::bigint as output,
        sum(s."listMicros")::bigint as list, sum(s."pricedCalls")::bigint as priced,
        sum(s.charged_micros)::bigint as charged, sum(s.debits)::bigint as debits
      from source s
      left join opengeni_private.insights_usage_chat_dims cd on cd.account_id = ${accountId}::uuid
        and cd.workspace_id = ${scope}::uuid and cd.session_id = s.session_id
      left join opengeni_private.insights_usage_dims k on k.id = cd.dim_id
      group by 1, 2, 3, 4, 5, 6
      having sum(s.calls) <> 0 or sum(s.debits) <> 0
    ), actual as (
      select r.day, k.attrs_key as attrs, r.provider, r.model, r.payer, r.scheduled_task_id, r.calls,
        r."uncachedInput", r.output, r."listMicros", r."pricedCalls", r.charged_micros, r.debits
      from opengeni_private.insights_usage_day_rollups r
      left join opengeni_private.insights_usage_dims k on k.id = r.dim_id
      where r.account_id = ${accountId}::uuid and r.workspace_id is not distinct from ${scope}::uuid
    ), stale as (
      select cd.session_id, k.attrs_key as recorded,
        (select opengeni_insights_internal.insights_usage_dim_key(t)
          from opengeni_insights_internal.insights_usage_chat_attrs_of(cd.account_id, cd.workspace_id,
            array[cd.session_id]) t) as current
      from opengeni_private.insights_usage_chat_dims cd
      join opengeni_private.insights_usage_dims k on k.id = cd.dim_id
      where cd.account_id = ${accountId}::uuid and cd.workspace_id = ${scope}::uuid
    )
    select 'missing' as side, to_jsonb(m) as row from (select * from expected except all select * from actual) m
    union all
    select 'extra', to_jsonb(e) from (select * from actual except all select * from expected) e
    union all
    select 'stale', to_jsonb(s) from stale s where s.recorded is distinct from s.current
    order by 1, 2`),
  ];
}

/**
 * Empties one account's charge rollups as before the charge triggers, taking
 * their amounts out of the day rollups (1977) the way a fold would, so the
 * day rollups stay exact while the charge backfill refills them.
 */
async function forgetChargeRollups(accountId: string) {
  const scopes = await shared.admin<{ workspace_id: string | null }[]>`
    select distinct workspace_id from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid`;
  for (const { workspace_id: scope } of scopes) {
    await owner`select opengeni_insights_internal.insights_usage_day_charges(array(
      select row(d.account_id, d.workspace_id, d.hour, d.session_id, d.provider, d.model, d.scheduled_task_id,
        -d.charged_micros, -d.debits)::opengeni_private.insights_usage_charge_rollups
      from opengeni_private.insights_usage_charge_rollups d
      where d.account_id = ${accountId}::uuid and d.workspace_id is not distinct from ${scope}::uuid))`;
  }
  await shared.admin`delete from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid`;
}

/**
 * The rows by which the levels above one workspace's day rollups (1999)
 * differ from its chats' folded amounts under each chat's recorded root
 * and set, after a full fold: the root rollups hold exactly the large
 * trees' (every root with at least 64 recorded chats is one, and a tree
 * that shrank below stays one), the root ranks every root's per day, class
 * and payer, and the axis rollups the day rollups' per class and grouping
 * value, per day and per month; a scope without the levels holds none of
 * them. Empty when exact.
 */
async function levelDifference(accountId: string, workspaceId: string) {
  return [
    ...(await shared.admin`
    with levels as (
      select coalesce((select levels from opengeni_private.insights_usage_day_rollup_scopes
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid), false) as kept
    ), day as (
      select r.*, k.class_id, k.root_channel_id, k.root_agent_id, k.leaf_owner_subject, k.leaf_owner_membership
      from opengeni_private.insights_usage_day_rollups r
      join opengeni_private.insights_usage_dims k on k.id = r.dim_id
      where r.account_id = ${accountId}::uuid and r.workspace_id = ${workspaceId}::uuid and (select kept from levels)
    ), chats as (
      select u.day, c.root_session_id, c.dim_id, k.class_id, u.provider, u.model, u.payer, u.scheduled_task_id,
        u.calls, u.output, u."listMicros", u.charged_micros, u.debits
      from (
        select date_trunc('day', h.hour at time zone 'UTC') at time zone 'UTC' as day, h.session_id, h.provider, h.model,
          h.payer, h.scheduled_task_id, h.calls, h.output, h."listMicros", 0::bigint as charged_micros, 0::bigint as debits
        from opengeni_private.insights_usage_hourly_rollups h
        where h.account_id = ${accountId}::uuid and h.workspace_id = ${workspaceId}::uuid
        union all
        select date_trunc('day', d.hour at time zone 'UTC') at time zone 'UTC', d.session_id, d.provider, d.model,
          'opengeni_credits', d.scheduled_task_id, 0, 0, 0, d.charged_micros, d.debits
        from opengeni_private.insights_usage_charge_rollups d
        where d.account_id = ${accountId}::uuid and d.workspace_id = ${workspaceId}::uuid) u
      join opengeni_private.insights_usage_chat_dims c on c.account_id = ${accountId}::uuid
        and c.workspace_id = ${workspaceId}::uuid and c.session_id = u.session_id
      join opengeni_private.insights_usage_dims k on k.id = c.dim_id
      where (select kept from levels)
    ), trees as (
      -- Built trees, and the trees a backfill is building from the days it
      -- has built (held_from on).
      select root_session_id, case when built then '-infinity' else held_from end as held_from
      from opengeni_private.insights_usage_root_trees
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and (built or held_from is not null)
    ), pairs as (
      select 'tree' as level, to_jsonb(x) as row, 1 as side from (
        select root_session_id, 1 as calls from opengeni_private.insights_usage_root_trees
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
          and not ((built or held_from is not null) and (select kept from levels))) x
      union all
      select 'tree', to_jsonb(x), -1 from (
        select root_session_id, 1 as calls from opengeni_private.insights_usage_chat_dims
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and root_session_id is not null
          and (select kept from levels) and root_session_id not in (select root_session_id from trees)
        group by root_session_id having count(*) >= 64) x
      union all
      select 'root', to_jsonb(x), 1 from (
        select root_session_id, day, dim_id, provider, model, payer, scheduled_task_id, calls, output, "listMicros",
          charged_micros, debits
        from opengeni_private.insights_usage_root_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) x
      union all
      select 'root', to_jsonb(x), -1 from (
        select c.root_session_id, c.day, c.dim_id, c.provider, c.model, c.payer, c.scheduled_task_id,
          sum(c.calls)::bigint as calls, sum(c.output)::bigint as output, sum(c."listMicros")::bigint as "listMicros",
          sum(c.charged_micros)::bigint as charged_micros, sum(c.debits)::bigint as debits
        from chats c join trees t on t.root_session_id = c.root_session_id and c.day >= t.held_from
        group by 1, 2, 3, 4, 5, 6, 7) x
      union all
      select 'rank', to_jsonb(x), 1 from (
        select root_session_id, day, class_id, priced, payer, calls, "listMicros", charged_micros, debits
        from opengeni_private.insights_usage_root_ranks
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) x
      union all
      select 'rank', to_jsonb(x), -1 from (
        select root_session_id, day, class_id, provider is not null as priced, payer, sum(calls)::bigint as calls,
          sum("listMicros")::bigint as "listMicros", sum(charged_micros)::bigint as charged_micros,
          sum(debits)::bigint as debits
        from chats where root_session_id is not null group by 1, 2, 3, 4, 5) x
      union all
      select 'axis', to_jsonb(x), 1 from (
        select axis, monthly, start, class_id, priced, payer, provider, model, value_id, value_text, calls, output,
          "listMicros", charged_micros, debits
        from opengeni_private.insights_usage_axis_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) x
      union all
      select 'axis', to_jsonb(x), -1 from (
        select v.axis, v.monthly,
          case when v.monthly then date_trunc('month', d.day at time zone 'UTC') at time zone 'UTC' else d.day end as start,
          d.class_id, d.provider is not null as priced, d.payer,
          case when v.axis = 1 then d.provider end as provider, case when v.axis = 1 then d.model end as model,
          case v.axis when 2 then d.scheduled_task_id when 3 then d.root_channel_id when 4 then d.root_agent_id
            when 5 then d.leaf_owner_membership end as value_id,
          case when v.axis = 5 then d.leaf_owner_subject end as value_text,
          sum(d.calls)::bigint as calls, sum(d.output)::bigint as output, sum(d."listMicros")::bigint as "listMicros",
          sum(d.charged_micros)::bigint as charged_micros, sum(d.debits)::bigint as debits
        from day d cross join (values (0::smallint, false), (0::smallint, true), (1::smallint, false), (1::smallint, true),
          (2::smallint, false), (2::smallint, true), (3::smallint, false), (3::smallint, true),
          (4::smallint, false), (4::smallint, true), (5::smallint, false), (5::smallint, true)) v(axis, monthly)
        group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
        having sum(d.calls) <> 0 or sum(d.output) <> 0 or sum(d."listMicros") <> 0 or sum(d.charged_micros) <> 0
          or sum(d.debits) <> 0) x
    )
    select level, row, sum(side)::int as side from pairs
    where (row->>'calls')::bigint <> 0 or coalesce((row->>'output')::bigint, 0) <> 0 or (row->>'listMicros')::bigint <> 0
      or (row->>'charged_micros')::bigint <> 0 or (row->>'debits')::bigint <> 0
    group by level, row having sum(side) <> 0
    order by 1, 2`),
  ];
}

/**
 * Empties one account's day rollups and the levels above them (1999); its
 * large trees are built again at the next fold or backfill step.
 */
async function forgetDayRollups(accountId: string) {
  for (const table of ["day_rollups", "root_rollups", "axis_rollups", "root_ranks"]) {
    await shared.admin.unsafe(
      `delete from opengeni_private.insights_usage_${table} where account_id = $1::uuid`,
      [accountId],
    );
  }
  await shared.admin`update opengeni_private.insights_usage_root_trees set built = false
    , held_from = null where account_id = ${accountId}::uuid`;
}

/**
 * Each scope's rollups plus its unfolded queue equal its debits; after a
 * full fold (unless fold is false), the rollups alone do, nothing is
 * queued, and each ready scope's day rollups equal its call and charge
 * rollups per day and chat attribute set (1977).
 */
async function expectRollupsExact(
  accountId: string,
  scopes: Array<string | null>,
  options: { fold?: boolean } = {},
) {
  for (const scope of scopes) {
    expect({ scope, rows: await rollupDifference(accountId, scope) }).toEqual({ scope, rows: [] });
  }
  if (options.fold === false) return;
  await maintain();
  expect(await queued(accountId)).toBe(0);
  for (const scope of scopes) {
    expect({ scope, rows: await rollupDifference(accountId, scope, true) }).toEqual({
      scope,
      rows: [],
    });
    const [day] = await shared.admin<{ ready: boolean }[]>`
      select ready from opengeni_private.insights_usage_day_rollup_scopes
      where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope}::uuid`;
    // A scope without usage has no day scope row and reads per chat.
    expect({ scope, ready: day?.ready ?? true }).toEqual({ scope, ready: true });
    expect({ scope, rows: await dayDifference(accountId, scope) }).toEqual({ scope, rows: [] });
    if (scope !== null) {
      expect({ scope, rows: await levelDifference(accountId, scope) }).toEqual({ scope, rows: [] });
    }
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Grant = { accountId: string; workspaceId: string; subjectId: string };

/** A workspace whose owner can make chats private. */
async function workspace(): Promise<Grant> {
  const suffix = crypto.randomUUID();
  const userId = `charge-rollups-${suffix}`;
  const subjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Charge rollups owner",
  });
  const grant = access.workspaceGrants[0]!;
  const accountId = grant.accountId;
  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const settings = await getOrganizationPrivateSessionSettings(client.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
  });
  await updateOrganizationPrivateSessionSettings(client.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
    enabled: true,
    expectedVersion: settings.version,
    operationId: crypto.randomUUID(),
  });
  return { accountId, workspaceId: grant.workspaceId!, subjectId };
}

/** A member of the grant's workspace who is not its owner. */
async function member(grant: Grant): Promise<string> {
  const subjectId = `user:charge-rollups-member-${crypto.randomUUID()}`;
  const personal = crypto.randomUUID();
  await shared.admin`insert into workspaces (id, account_id, name)
    values (${personal}::uuid, ${grant.accountId}::uuid, 'Personal')`;
  await shared.admin`insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${grant.accountId}::uuid, ${subjectId}, 'member', 'active', ${personal}::uuid)`;
  await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${grant.accountId}::uuid, ${grant.workspaceId}::uuid, ${subjectId}, 'member',
      opengeni_private.workspace_member_role_permissions('member'))`;
  return subjectId;
}

async function chat(grant: Grant, options: { parentSessionId?: string; private?: boolean } = {}) {
  const session = await withSessionRlsActorContext({ subjectId: grant.subjectId }, () =>
    createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "Run",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
      parentSessionId: options.parentSessionId ?? null,
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      createdByContext: {},
    }),
  );
  if (options.private) {
    await transitionSessionVisibility(client.db, {
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      actorSubjectId: grant.subjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: `charge-rollups-private-${session.id}`,
    });
  }
  return session.id;
}

async function schedule(grant: Grant, targetSessionId: string) {
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "Charge rollups schedule",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `charge-rollups-${crypto.randomUUID()}`,
    runMode: "existing_session",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Check", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "service", subjectId: "scheduler" },
    targetSessionId,
    metadata: {},
  });
  return task.id;
}

type Call = {
  id: string;
  turnId: string;
  sourceKey: string;
  sessionId: string;
  provider: string;
  model: string;
  billing: "opengeni_credits" | "external";
  scheduleId: string | null;
  siteId: string | null;
  at: Date;
};

/** A model call, recorded like the worker records one (triggers on). */
async function call(
  grant: Grant,
  input: Partial<Omit<Call, "id" | "turnId" | "sourceKey">> & { sessionId: string; at: Date },
  known?: { turnId: string; sourceKey: string },
): Promise<Call> {
  const turnId = known?.turnId ?? crypto.randomUUID();
  const sourceKey = known?.sourceKey ?? `response:${crypto.randomUUID()}`;
  const value = {
    provider: "openai",
    model: "m-a",
    billing: "opengeni_credits" as const,
    scheduleId: null,
    siteId: null,
    ...input,
  };
  const [row] = await shared.admin<{ id: string }[]>`
    insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
      provider_api, model, billing_path, priced_cost_micros, input_tokens, output_tokens, occurred_at,
      scheduled_task_id, site_id)
    values (${grant.accountId}, ${grant.workspaceId}, ${value.sessionId}, ${turnId}, ${sourceKey},
      ${value.provider}, 'responses', ${value.model}, ${value.billing}, 1, 10, 5, ${value.at},
      ${value.scheduleId}, ${value.siteId})
    returning id`;
  return { ...value, id: row!.id, turnId, sourceKey };
}

/** A charge, written like the turn worker settles one (triggers on). */
async function debit(
  grant: Grant,
  input: {
    of?: { turnId: string; sourceKey: string };
    at: Date;
    micros: number;
    sessionId?: string;
    workspaceId?: string | null;
    type?: string;
    sourceType?: string;
  },
) {
  const [row] = await shared.admin<{ id: string }[]>`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at, metadata)
    values (${grant.accountId}, ${input.workspaceId === undefined ? grant.workspaceId : input.workspaceId},
      ${input.type ?? "model_usage_debit"}, ${-input.micros}, ${input.sourceType ?? "model_response"},
      ${input.of ? `${input.of.turnId}:${input.of.sourceKey}` : `not-a-call-${crypto.randomUUID()}`},
      ${`charge-rollups-${crypto.randomUUID()}`}, ${input.at},
      ${shared.admin.json(input.sessionId ? { sessionId: input.sessionId } : {})})
    returning id`;
  return row!.id;
}

test("charge rollups plus the queues equal the debits through every write, move and deletion", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const scopes = [workspaceId, null];
  const first = await chat(grant);
  const second = await chat(grant);
  const task = await schedule(grant, first);
  const base = new Date(Math.floor((Date.now() - 3 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  const later = new Date(base.getTime() + 2 * HOUR);

  // A call, then its charge; a second charge of it in a later hour.
  const charged = await call(grant, { sessionId: first, at: base, scheduleId: task });
  await debit(grant, { of: charged, at: base, micros: 100, sessionId: first });
  const repeat = await debit(grant, { of: charged, at: later, micros: 7, sessionId: first });
  // A charge before its call is recorded: first under its metadata chat, then
  // moved to the call's identity when the call arrives, folded or not.
  const early = { turnId: crypto.randomUUID(), sourceKey: `response:${crypto.randomUUID()}` };
  await debit(grant, { of: early, at: base, micros: 30, sessionId: second });
  await expectRollupsExact(accountId, scopes);
  const earlyCall = await call(grant, { sessionId: second, at: base, model: "m-b" }, early);
  await expectRollupsExact(accountId, scopes, { fold: false });
  // The same with the turn id written in uppercase, which the raw reader
  // matches too.
  const shouted = { turnId: crypto.randomUUID(), sourceKey: `response:${crypto.randomUUID()}` };
  await debit(grant, {
    of: { turnId: shouted.turnId.toUpperCase(), sourceKey: shouted.sourceKey },
    at: later,
    micros: 40,
    sessionId: second,
  });
  await call(grant, { sessionId: first, at: later, model: "m-c" }, shouted);
  await expectRollupsExact(accountId, scopes);
  // A charge naming its chat but no call, one naming neither, one outside any
  // workspace, and entries that never count.
  await debit(grant, { at: base, micros: 55, sessionId: second });
  await debit(grant, { at: later, micros: 66 });
  await debit(grant, { at: later, micros: 77, sessionId: first, workspaceId: null });
  await debit(grant, { of: charged, at: base, micros: -9 });
  await debit(grant, { of: charged, at: base, micros: 11, type: "credit_purchase" });
  await debit(grant, { of: charged, at: base, micros: 12, sourceType: "site_platform" });
  // A call paid with the person's own key that was still charged.
  const ownKey = await call(grant, { sessionId: first, at: later, billing: "external" });
  await debit(grant, { of: ownKey, at: later, micros: 5 });
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // Many calls and charges in one statement each.
  await shared.admin`
    insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
      provider_api, model, billing_path, priced_cost_micros, occurred_at, scheduled_task_id)
    select ${accountId}::uuid, ${workspaceId}::uuid,
      case when n % 2 = 0 then ${first}::uuid else ${second}::uuid end, md5('bulk' || n || ${accountId})::uuid,
      'k', 'anthropic', 'messages', 'm-' || (n % 3), 'opengeni_credits', 1,
      ${base}::timestamptz + n * interval '17 minutes', case when n % 4 = 0 then ${task}::uuid end
    from generate_series(1, 40) n`;
  await shared.admin`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at)
    select ${accountId}::uuid, ${workspaceId}::uuid, 'model_usage_debit', -n, 'model_response',
      md5('bulk' || (n % 45) || ${accountId})::uuid::text || ':k', 'bulk-' || n || ${accountId},
      ${base}::timestamptz + n * interval '13 minutes'
    from generate_series(1, 60) n`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // Calls change identity and key; charges change amount, hour and workspace.
  await shared.admin`update model_call_facts set model = 'm-moved', scheduled_task_id = null
    where id = ${charged.id}::uuid`;
  await shared.admin`update model_call_facts set session_id = ${first}::uuid
    where account_id = ${accountId}::uuid and source_key = 'k' and model = 'm-1'`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  // A call whose key moves to a key that already has a charge: the old key's
  // charges lose the call, the new key's gain it.
  const waiting = { turnId: crypto.randomUUID(), sourceKey: `response:${crypto.randomUUID()}` };
  await debit(grant, { of: waiting, at: later, micros: 19, sessionId: second });
  await shared.admin`update model_call_facts set turn_id = ${waiting.turnId}::uuid,
      source_key = ${waiting.sourceKey}, model = 'm-rekeyed'
    where id = ${ownKey.id}::uuid`;
  await shared.admin`update credit_ledger_entries set amount_micros = -70, occurred_at = ${base}
    where id = ${repeat}::uuid`;
  await shared.admin`update credit_ledger_entries set workspace_id = null
    where account_id = ${accountId}::uuid and idempotency_key like 'bulk-1%'`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // Deleted charges and calls, and a call recorded again after its deletion.
  await shared.admin`delete from credit_ledger_entries where id = ${repeat}::uuid`;
  await shared.admin`delete from model_call_facts where id = ${earlyCall.id}::uuid`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await call(grant, { sessionId: first, at: base, model: "m-again" }, early);
  await shared.admin`delete from model_call_facts
    where account_id = ${accountId}::uuid and source_key = 'k' and model = 'm-2'`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // A deleted workspace: its calls go, its charges move outside any
  // workspace, and its queue rows are dropped.
  await debit(grant, { of: charged, at: later, micros: 3, sessionId: first });
  await shared.admin`delete from workspaces where id = ${workspaceId}::uuid`;
  await maintain();
  const [left] = await shared.admin<{ rollups: number; scopes: number; queued: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_charge_rollups
        where workspace_id = ${workspaceId}::uuid) as rollups,
      (select count(*)::int from opengeni_private.insights_usage_charge_rollup_scopes
        where workspace_id = ${workspaceId}::uuid) as scopes,
      (select count(*)::int from opengeni_private.insights_usage_charge_pending
        where workspace_key = ${workspaceId}::uuid)
      + (select count(*)::int from opengeni_private.insights_usage_charge_call_changes
        where workspace_id = ${workspaceId}::uuid) as queued`;
  expect(left).toEqual({ rollups: 0, scopes: 0, queued: 0 });
  await expectRollupsExact(accountId, [null]);
  const [outside] = await shared.admin<{ debits: string }[]>`
    select coalesce(sum(debits), 0)::text as debits from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid and workspace_id is null`;
  expect(Number(outside!.debits)).toBeGreaterThan(60);

  // A deleted account leaves nothing behind.
  await debit(grant, { at: later, micros: 4, workspaceId: null });
  await shared.admin`delete from session_tenancy_activations where account_id = ${accountId}::uuid`;
  await shared.admin`delete from managed_accounts where id = ${accountId}::uuid`;
  await maintain();
  const [gone] = await shared.admin<{ rows: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_charge_rollups
        where account_id = ${accountId}::uuid)
      + (select count(*)::int from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id = ${accountId}::uuid) as rows`;
  expect(gone!.rows).toBe(0);
  expect(await queued(accountId)).toBe(0);
}, 300_000);

// Folds take a bounded batch of each queue. Whatever the batch boundaries,
// between any two folds the rollups plus what is still queued equal the
// debits, and a call change and the charges it moves may land in different
// batches.
test("folds in small batches stay exact between every batch", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const chats = [await chat(grant), await chat(grant), await chat(grant)];
  const task = await schedule(grant, chats[0]!);
  const base = Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR;
  const keys = Array.from({ length: 12 }, () => ({
    turnId: crypto.randomUUID(),
    sourceKey: `response:${crypto.randomUUID()}`,
  }));
  const calls = new Map<number, string>();
  const debits: string[] = [];
  const next = lcg(7);
  for (let op = 0; op < 160; op++) {
    const k = next(keys.length);
    const at = new Date(base + next(6) * HOUR + next(50) * MINUTE);
    const sessionId = chats[next(3)]!;
    switch (next(6)) {
      case 0:
      case 1:
        debits.push(await debit(grant, { of: keys[k]!, at, micros: 1 + next(500), sessionId }));
        break;
      case 2:
        if (calls.has(k)) {
          await shared.admin`update model_call_facts set model = ${`m-${next(3)}`},
              session_id = ${sessionId}::uuid, scheduled_task_id = ${next(2) === 0 ? task : null}
            where id = ${calls.get(k)!}::uuid`;
        } else {
          calls.set(k, (await call(grant, { sessionId, at, model: `m-${next(3)}` }, keys[k])).id);
        }
        break;
      case 3:
        if (calls.has(k)) {
          await shared.admin`delete from model_call_facts where id = ${calls.get(k)!}::uuid`;
          calls.delete(k);
        }
        break;
      case 4:
        if (debits.length > 0) {
          const id = debits.splice(next(debits.length), 1)[0]!;
          if (next(2) === 0) {
            await shared.admin`delete from credit_ledger_entries where id = ${id}::uuid`;
          } else {
            await shared.admin`update credit_ledger_entries set occurred_at = ${at},
                amount_micros = ${-1 - next(90)}, source_id = ${`${keys[k]!.turnId}:${keys[k]!.sourceKey}`}
              where id = ${id}::uuid`;
            debits.push(id);
          }
        }
        break;
      default:
        await maintainOnce(1 + next(3));
    }
    if (op % 8 === 7) {
      expect({ op, rows: await rollupDifference(accountId, workspaceId) }).toEqual({
        op,
        rows: [],
      });
    }
  }
  await expectRollupsExact(accountId, [workspaceId, null]);
}, 300_000);

// Many writers at once in one workspace and across workspaces (debits,
// calls, call changes and deletions, some rolled back), with several workers
// folding concurrently: the rollups plus the queues stay exact in every
// snapshot, and exact alone once folded.
test("concurrent writers and folds keep the totals exact", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const second = await createWorkspace(client.db, {
    accountId,
    name: `Charge rollups concurrent ${crypto.randomUUID()}`,
  });
  const chats = [await chat(grant), await chat(grant)];
  const base = Math.floor((Date.now() - DAY) / HOUR) * HOUR;
  const keys = Array.from({ length: 24 }, (_, n) => ({
    turnId: crypto.randomUUID(),
    sourceKey: `response:${n}`,
    workspaceId: n % 4 === 0 ? second.id : workspaceId,
  }));
  const writers = postgres(shared.adminUrl, {
    max: 12,
    // Main's account credit and workspace allowance locks deadlock these
    // random transactions often; detect it quickly instead of after 1 s.
    connection: { search_path: shared.schema, deadlock_timeout: "50ms" },
    onnotice: () => {},
  });
  const run = { stop: false };
  let folds = 0;
  let committed = 0;
  const folding = Array.from({ length: 3 }, async () => {
    while (!run.stop) {
      folds += await maintainOnce(7);
      await Bun.sleep(5);
    }
  });
  const checks: unknown[][] = [];
  const checking = (async () => {
    while (!run.stop) {
      checks.push(await rollupDifference(accountId, workspaceId));
      await Bun.sleep(25);
    }
  })();
  try {
    await Promise.all(
      Array.from({ length: 12 }, async (_, writer) => {
        const next = lcg(writer + 1);
        for (let op = 0; op < 60; op++) {
          const key = keys[next(keys.length)]!;
          const at = new Date(base + next(4) * HOUR + next(59) * MINUTE);
          const sessionId = chats[next(2)]!;
          const rollback = next(8) === 0;
          await writers
            .begin(async (tx) => {
              for (let step = 0; step < 1 + next(3); step++) {
                switch (next(4)) {
                  case 0:
                  case 1:
                    await tx`insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros,
                        source_type, source_id, idempotency_key, occurred_at, metadata)
                      values (${accountId}::uuid, ${key.workspaceId}::uuid, 'model_usage_debit', ${-1 - next(100)},
                        'model_response', ${`${key.turnId}:${key.sourceKey}`},
                        ${`charge-rollups-${crypto.randomUUID()}`}, ${at}, ${tx.json({ sessionId })})`;
                    break;
                  case 2:
                    await tx`insert into model_call_facts (account_id, workspace_id, session_id, turn_id,
                        source_key, provider, provider_api, model, billing_path, priced_cost_micros, occurred_at)
                      values (${accountId}::uuid, ${key.workspaceId}::uuid, ${sessionId}::uuid, ${key.turnId}::uuid,
                        ${key.sourceKey}, 'openai', 'responses', ${`m-${next(3)}`}, 'opengeni_credits', 1, ${at})
                      on conflict (workspace_id, turn_id, source_key) do update set model = excluded.model,
                        session_id = excluded.session_id`;
                    break;
                  default:
                    if (next(2) === 0) {
                      await tx`delete from model_call_facts where workspace_id = ${key.workspaceId}::uuid
                        and turn_id = ${key.turnId}::uuid and source_key = ${key.sourceKey}`;
                    } else {
                      await tx`delete from credit_ledger_entries where id = (
                          select id from credit_ledger_entries where account_id = ${accountId}::uuid
                            and source_id = ${`${key.turnId}:${key.sourceKey}`} limit 1)`;
                    }
                }
              }
              if (rollback) throw new Error("rollback");
            })
            .then(() => {
              committed += 1;
            })
            .catch((error: Error) => {
              // Rolled back on purpose, or lost a deadlock on main's own
              // locks (call rows, account credit, workspace allowance);
              // either way nothing of the transaction remains.
              if (error.message !== "rollback" && !/deadlock/.test(error.message)) throw error;
            });
        }
      }),
    );
  } finally {
    run.stop = true;
    await Promise.all([...folding, checking]);
    await writers.end();
  }
  expect(folds).toBeGreaterThan(0);
  // About two thirds of the 720 transactions commit; most must, or the race
  // tests nothing.
  expect(committed).toBeGreaterThan(200);
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.filter((rows) => rows.length > 0)).toEqual([]);
  await expectRollupsExact(accountId, [workspaceId, second.id, null]);
}, 300_000);

// Recording a charge or a call takes no lock that other writers of the
// workspace or the fold hold: with an open transaction that wrote the same
// call and charged it, an open call-by-call repair, an open fold and an open
// backfill step, every write still completes at once. (Under this PR's
// earlier per-workspace lock design the same-workspace charge waited for the
// open call write.)
test("charges and calls never wait for other writers of the workspace or the fold", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  // The open transactions write calls of other chats and no charge: a call
  // write updates its chat's hourly call rollup row (main's
  // insights_usage_hourly_maintain), and a charge takes its workspace's
  // usage-allowance lock (main's count_workspace_allowance_debit), so those
  // already queue on main, unchanged here.
  const sessionId = await chat(grant);
  const heldChat = await chat(grant);
  const repairChat = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const held = { turnId: crypto.randomUUID(), sourceKey: "response:held" };
  const repaired = [0, 1].map((n) => ({
    turnId: crypto.randomUUID(),
    sourceKey: `response:r${n}`,
  }));
  const fresh = { turnId: crypto.randomUUID(), sourceKey: "response:fresh" };
  await debit(grant, { of: repaired[1]!, at, micros: 30, sessionId });
  // A scope that is not ready, so a backfill step has work.
  const other = await createWorkspace(client.db, {
    accountId,
    name: `Charge rollups ${fresh.turnId}`,
  });
  await debit({ ...grant, workspaceId: other.id }, { at, micros: 8, sessionId });
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = false, backfilled_from = null where workspace_id = ${other.id}::uuid`;
  await debit(grant, { of: fresh, at, micros: 1, sessionId });

  const insertFact = (
    sql: postgres.Sql | postgres.TransactionSql,
    keys: typeof held,
    chatId = sessionId,
  ) => sql`
    insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
      provider_api, model, billing_path, priced_cost_micros, input_tokens, output_tokens, occurred_at)
    values (${accountId}, ${workspaceId}, ${chatId}, ${keys.turnId}, ${keys.sourceKey}, 'openai',
      'responses', 'm-a', 'opengeni_credits', 1, 10, 5, ${at})`;
  const charge = (
    sql: postgres.Sql | postgres.TransactionSql,
    keys: typeof held,
    micros: number,
  ) => sql`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at, metadata)
    values (${accountId}::uuid, ${workspaceId}::uuid, 'model_usage_debit', ${-micros}, 'model_response',
      ${`${keys.turnId}:${keys.sourceKey}`}, ${`charge-rollups-${crypto.randomUUID()}`},
      ${new Date(at.getTime() + MINUTE)}, ${shared.admin.json({ sessionId })})`;
  const holders = postgres(shared.adminUrl, {
    max: 3,
    connection: { search_path: shared.schema },
    onnotice: () => {},
  });
  const opened: Array<Promise<unknown>> = [];
  let release!: () => void;
  const released = new Promise<void>((done) => {
    release = done;
  });
  const hold = async (open: (tx: postgres.TransactionSql) => Promise<unknown>, sql = holders) => {
    let holding!: () => void;
    const ready = new Promise<void>((done) => {
      holding = done;
    });
    const transaction = sql.begin(async (tx) => {
      await open(tx);
      holding();
      await released;
    });
    void transaction.catch(() => undefined);
    opened.push(transaction);
    // A transaction that fails before it holds fails the test at once.
    await Promise.race([ready, transaction]);
  };
  try {
    // A live turn's call, not committed yet.
    await hold(async (tx) => await insertFact(tx, held, heldChat));
    // The previous release's reconciler: one repaired call of a page so far.
    await hold(async (tx) => await insertFact(tx, repaired[0]!, repairChat));
    // A fold of this workspace and a backfill step of the other, both open.
    await hold(async (tx) => {
      await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
      const [row] = await tx<{ units: number }[]>`
        select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false) as units`;
      expect(row!.units).toBeGreaterThan(0);
      await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, true)`;
    }, owner);
    // Every write of the workspace completes meanwhile, the open call's
    // charge included.
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('lock_timeout', '2s', true), set_config('statement_timeout', '5s', true)`;
      const started = performance.now();
      await charge(tx, held, 7);
      await charge(tx, repaired[1]!, 11);
      await insertFact(tx, fresh);
      await tx`update model_call_facts set model = 'm-b' where workspace_id = ${workspaceId}::uuid
        and turn_id = ${fresh.turnId}::uuid`;
      await charge(tx, fresh, 13);
      expect(performance.now() - started).toBeLessThan(2_000);
    });
    // Another worker's fold skips the busy scopes instead of waiting.
    const started = performance.now();
    await maintainOnce();
    expect(performance.now() - started).toBeLessThan(2_000);
    release();
    await Promise.all(opened);
  } finally {
    release();
    await holders.end();
  }
  // The repair's next call, then everything folds exactly.
  await insertFact(shared.admin, repaired[1]!, repairChat);
  await expectRollupsExact(accountId, [workspaceId, other.id, null]);
  const [scope] = await shared.admin<{ ready: boolean }[]>`
    select ready from opengeni_private.insights_usage_charge_rollup_scopes
    where workspace_id = ${other.id}::uuid`;
  expect(scope!.ready).toBe(true);
}, 300_000);

// Both repair paths rebuild missing calls from their usage events; their
// charges, written first, move to the calls exactly.
test("repaired calls move their charges exactly", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 5 * MINUTE);
  const turnId = crypto.randomUUID();
  // A finished turn of the chat (a fixture row: its runtime triggers are off).
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_turns (
        id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id, status,
        position, prompt, model, reasoning_effort, latency_mode, sandbox_backend, resources, tools,
        metadata, started_at, finished_at
      ) values (
        ${turnId}, ${accountId}, ${workspaceId}, ${sessionId}, ${crypto.randomUUID()},
        ${`session-${sessionId}`}, 'completed', 1, 'repair fixture', 'm', 'medium', 'standard',
        'none', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, ${at}, ${at}
      )`;
  });
  const keys = Array.from({ length: 6 }, (_, n) => `response:repair-${n}`);
  for (const [n, sourceKey] of keys.entries()) {
    const occurred = new Date(at.getTime() + n * 20 * MINUTE);
    await debit(grant, { of: { turnId, sourceKey }, at: occurred, micros: 10 + n, sessionId });
    await shared.admin`insert into usage_events (account_id, workspace_id, event_type, quantity, unit,
        source_resource_type, source_resource_id, session_id, turn_id, occurred_at, idempotency_key)
      values (${accountId}, ${workspaceId}, 'model.cost', ${10 + n}, 'usd_micros', 'model_response',
        ${`${turnId}:${sourceKey}`}, ${sessionId}, ${turnId}, ${occurred},
        ${`usage:model.cost:${turnId}:${sourceKey}`})`;
    await appendSessionEvents(client.db, workspaceId, sessionId, [
      {
        type: "agent.model.usage",
        turnId,
        payload: {
          sourceKey,
          provider: "anthropic",
          providerApi: "messages",
          model: `m-${n % 2}`,
          billingPath: "opengeni_credits",
          inputTokens: 10,
          outputTokens: 2,
        },
      },
    ]);
  }
  await expectRollupsExact(accountId, [workspaceId]);
  const repairedFacts = async () => {
    const [row] = await shared.admin<{ n: number }[]>`
      select count(*)::int as n from model_call_facts
      where workspace_id = ${workspaceId}::uuid and turn_id = ${turnId}::uuid`;
    return row!.n;
  };
  const window = { since: new Date(at.getTime() - HOUR), until: new Date(Date.now() + HOUR) };
  let repaired = 0;
  for (let page = 0; page < 20; page++) {
    const result = await reconcileModelCallFacts(client.db, { workspaceId, ...window });
    repaired += result.repaired;
    if (!result.truncated) break;
  }
  expect(repaired).toBe(keys.length);
  expect(await repairedFacts()).toBe(keys.length);
  await expectRollupsExact(accountId, [workspaceId], { fold: false });
  await expectRollupsExact(accountId, [workspaceId]);

  // Calls lost again: their charges move back, then the event backfill
  // rebuilds them.
  await shared.admin`delete from model_call_facts
    where workspace_id = ${workspaceId}::uuid and turn_id = ${turnId}::uuid`;
  await expectRollupsExact(accountId, [workspaceId]);
  expect(
    await backfillModelCallFactsFromSessionEvents(client.db, { workspaceId, ...window }),
  ).toEqual({ considered: keys.length, upserted: keys.length });
  expect(await repairedFacts()).toBe(keys.length);
  await expectRollupsExact(accountId, [workspaceId]);
  const [group] = await shared.admin<{ charged: string }[]>`
    select sum(charged_micros)::text as charged from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and provider = 'anthropic'`;
  expect(group!.charged).toBe(String(keys.reduce((sum, _, n) => sum + 10 + n, 0)));
}, 300_000);

test("Spend reads the same amounts before, during and after the backfill, folded or not", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const shared1 = await chat(grant);
  const child = await chat(grant, { parentSessionId: shared1 });
  const privateChat = await chat(grant, { private: true });
  const task = await schedule(grant, shared1);
  const now = new Date();
  const start = Math.floor((now.getTime() - 9 * DAY) / HOUR) * HOUR;
  const chats = [shared1, child, privateChat];
  let n = 0;
  // Calls every few hours for nine days and in the current hour (the ragged
  // edges), across chats, models, a schedule, a site call and an own-key call.
  for (let at = start + 7 * MINUTE; at < now.getTime(); at += 5 * HOUR + 11 * MINUTE) {
    n += 1;
    const made = await call(grant, {
      sessionId: chats[n % 3]!,
      at: new Date(at),
      provider: n % 5 === 0 ? "anthropic" : "openai",
      model: `m-${n % 4}`,
      billing: n % 7 === 0 ? "external" : "opengeni_credits",
      scheduleId: n % 3 === 0 ? task : null,
      siteId: n % 11 === 0 ? crypto.randomUUID() : null,
    });
    await debit(grant, { of: made, at: new Date(at), micros: 100 + n, sessionId: made.sessionId });
    if (n % 4 === 0) {
      await debit(grant, {
        of: made,
        at: new Date(at + 2 * HOUR),
        micros: 3,
        sessionId: made.sessionId,
      });
    }
  }
  for (const minutes of [50, 20, 3]) {
    n += 1;
    const at = new Date(now.getTime() - minutes * MINUTE);
    const made = await call(grant, { sessionId: chats[n % 3]!, at, model: "m-now" });
    await debit(grant, { of: made, at, micros: 1_000 + n, sessionId: made.sessionId });
  }
  await debit(grant, { at: new Date(start + DAY), micros: 55, sessionId: privateChat });
  await debit(grant, { at: new Date(start + 2 * DAY), micros: 66 });
  await debit(grant, {
    at: new Date(start + DAY),
    micros: 77,
    sessionId: shared1,
    workspaceId: null,
  });

  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const read = async () => {
    const responses: Record<string, unknown> = {};
    for (const subject of [subjectId, stranger]) {
      for (const range of ["1h", "24h", "week", "30d"]) {
        for (const scope of [workspaceId, null]) {
          for (const groupBy of ["model", "rootSession", "person", "schedule"] as const) {
            responses[`${subject}/${range}/${scope}/${groupBy}`] = await withSessionRlsActorContext(
              { subjectId: subject },
              () =>
                readInsightsUsage(client.db, {
                  accountId,
                  workspaceId: scope,
                  detailsWorkspaceIds: [workspaceId],
                  now,
                  query: InsightsUsageQuery.parse({ range, groupBy, seriesGroups: true }),
                }),
            );
          }
        }
      }
      // A window ending at 03:17 yesterday: its first edge (21 hours) reads
      // its whole day minus the first 3 hours 17 minutes, and its last edge
      // (in the past) as itself.
      const earlier = new Date(
        Math.floor(now.getTime() / DAY) * DAY - DAY + 3 * HOUR + 17 * MINUTE,
      );
      for (const range of ["week", "30d"]) {
        for (const groupBy of ["model", "rootSession"] as const) {
          responses[`${subject}/${range}/earlier/${groupBy}`] = await withSessionRlsActorContext(
            { subjectId: subject },
            () =>
              readInsightsUsage(client.db, {
                accountId,
                workspaceId,
                detailsWorkspaceIds: [workspaceId],
                now: earlier,
                query: InsightsUsageQuery.parse({ range, groupBy, seriesGroups: true }),
              }),
          );
        }
      }
    }
    return responses;
  };
  const setReady = async (ready: boolean) =>
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = ${ready}
      where account_id = ${accountId}::uuid`;
  // What the debits say now: read with no scope ready, then restore.
  const rawRead = async () => {
    const saved = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
      select workspace_id, ready from opengeni_private.insights_usage_charge_rollup_scopes
      where account_id = ${accountId}::uuid`;
    await setReady(false);
    const raw = await read();
    for (const scope of saved) {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = ${scope.ready}
        where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope.workspace_id}::uuid`;
    }
    return raw;
  };

  // The account began after the triggers: once folded, its scopes are ready.
  await expectRollupsExact(accountId, [workspaceId, null], { fold: false });
  const unfolded = await read();
  await maintain();
  const scopes = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
    select workspace_id, ready from opengeni_private.insights_usage_charge_rollup_scopes
    where account_id = ${accountId}::uuid order by workspace_id nulls first`;
  expect(scopes.map((scope) => [scope.workspace_id, scope.ready])).toEqual([
    [null, true],
    [workspaceId, true],
  ]);
  await expectRollupsExact(accountId, [workspaceId, null]);
  const merged = await read();
  expect(merged).toEqual(unfolded);
  const totals = merged[`${subjectId}/30d/${workspaceId}/model`] as {
    totals: { chargedMicros: number };
  };
  expect(totals.totals.chargedMicros).toBeGreaterThan(5_000);

  // Not ready: the raw debits.
  await setReady(false);
  expect(await read()).toEqual(merged);

  // As before the triggers: no rollups, nothing queued, nothing ready (other
  // accounts' scopes are complete, so the steps are this account's). Each
  // maintenance call takes one backfill step, newest first, about a week of
  // a scope's debits; reads stay exact after every step.
  await maintain();
  await shared.admin`delete from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid), backfilled_from = null`;
  // The day rollups (1977) likewise start empty and not ready.
  await forgetDayRollups(accountId);
  await shared.admin`delete from opengeni_private.insights_usage_chat_dims
    where account_id = ${accountId}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid), backfilled_from = null`;
  expect(await read()).toEqual(merged);
  const [role] =
    await owner`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
  expect(role).toMatchObject({ rolsuper: false, rolbypassrls: false });
  let partial: Date | null = null;
  let expected = merged;
  for (let step = 0; step < 40; step++) {
    expect(await maintainOnce()).toBeGreaterThan(0);
    expect(await read()).toEqual(expected);
    const [workspaceScope] = await shared.admin<{ ready: boolean; backfilled_from: Date | null }[]>`
      select ready, backfilled_from from opengeni_private.insights_usage_charge_rollup_scopes
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    if (!workspaceScope!.ready && workspaceScope!.backfilled_from && !partial) {
      // The workspace's nine days fill about a week per step.
      partial = workspaceScope!.backfilled_from;
      expect(partial.getTime() % HOUR).toBe(0);
      expect(partial.getTime()).toBeGreaterThan(start + HOUR);
      expect(partial.getTime()).toBeLessThan(now.getTime() - 6 * DAY);
      // Debits moved between the filled and the unfilled hours meanwhile
      // count once, in their new hours.
      const [older] = await shared.admin<{ id: string }[]>`
        select id from credit_ledger_entries where account_id = ${accountId}::uuid
          and workspace_id = ${workspaceId}::uuid and type = 'model_usage_debit' and occurred_at < ${partial}
        order by occurred_at limit 1`;
      const [newer] = await shared.admin<{ id: string }[]>`
        select id from credit_ledger_entries where account_id = ${accountId}::uuid
          and workspace_id = ${workspaceId}::uuid and type = 'model_usage_debit' and occurred_at >= ${partial}
          and occurred_at < ${new Date(now.getTime() - 2 * DAY)}
        order by occurred_at limit 1`;
      await shared.admin`update credit_ledger_entries set occurred_at = ${new Date(now.getTime() - DAY)}
        where id = ${older!.id}::uuid`;
      await shared.admin`update credit_ledger_entries set occurred_at = ${new Date(start + 30 * MINUTE)}
        where id = ${newer!.id}::uuid`;
      // A call and charge written mid-backfill, in the hours still to fill,
      // count once.
      const late = await call(grant, {
        sessionId: shared1,
        at: new Date(start + 3 * DAY),
        model: "m-late",
      });
      await debit(grant, { of: late, at: late.at, micros: 4_321, sessionId: shared1 });
      expected = await rawRead();
      expect(await read()).toEqual(expected);
    }
    const states = await shared.admin<{ ready: boolean }[]>`
      select ready from opengeni_private.insights_usage_charge_rollup_scopes
      where account_id = ${accountId}::uuid
      union all select ready from opengeni_private.insights_usage_day_rollup_scopes
      where account_id = ${accountId}::uuid`;
    if (states.every((scope) => scope.ready)) break;
  }
  expect(partial).not.toBeNull();
  await maintain();
  const after = await shared.admin<{ ready: boolean }[]>`
    select ready from opengeni_private.insights_usage_charge_rollup_scopes
    where account_id = ${accountId}::uuid`;
  expect(after.every((scope) => scope.ready)).toBe(true);
  await expectRollupsExact(accountId, [workspaceId, null]);
  const backfilled = await read();
  const lateTotals = backfilled[`${subjectId}/30d/${workspaceId}/model`] as typeof totals;
  expect(lateTotals.totals.chargedMicros).toBe(totals.totals.chargedMicros + 4_321);
  await setReady(false);
  expect(await read()).toEqual(backfilled);
  await setReady(true);

  // Writes not folded yet read the same as the raw debits.
  const recent = await call(grant, {
    sessionId: child,
    at: new Date(now.getTime() - 3 * HOUR),
    model: "m-recent",
  });
  await debit(grant, { of: recent, at: recent.at, micros: 999, sessionId: child });
  await shared.admin`update model_call_facts set model = 'm-recent-2' where id = ${recent.id}::uuid`;
  await expectRollupsExact(accountId, [workspaceId, null], { fold: false });
  const pending = await read();
  await setReady(false);
  expect(await read()).toEqual(pending);
  await setReady(true);
  await maintain();
  expect(await read()).toEqual(pending);
}, 600_000);

// Spend's day buckets read daily sums per kind of
// chat (1977), whatever the number of chats. They must read exactly what the
// per-chat read does, for every viewer, grouping and scope, through every
// change of a chat that decides how a viewer sees its usage (visibility,
// project, agent, site audience, deletion, calls moving between chats),
// folded or not, and during a backfill. Only "data through" may be later
// after a chat is hidden or deleted, so it is left out of the comparison.
test("Spend's day buckets read per kind of chat exactly as per chat through every chat change", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateChat = await chat(grant, { private: true });
  const doomed = await chat(grant);
  const siteChat = await chat(grant);
  const hidden = await chat(grant);
  const task = await schedule(grant, root);
  const now = new Date();
  const start = Math.floor((now.getTime() - 9 * DAY) / DAY) * DAY;
  const chats = [root, child, privateChat, doomed, siteChat, hidden];
  const rand = lcg(8_683);
  const made: Call[] = [];
  // Calls and their charges at random hours of the last nine days and in the
  // current day (the ragged edge), and a charge without a call.
  const write = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const sessionId = chats[rand(chats.length)]!;
      const at = new Date(
        Math.min(start + rand(9 * 24 + 12) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE),
      );
      const one = await call(grant, {
        sessionId,
        at,
        provider: rand(4) === 0 ? "anthropic" : "openai",
        model: `m-${rand(3)}`,
        billing: rand(6) === 0 ? "external" : "opengeni_credits",
        scheduleId: rand(4) === 0 ? task : null,
        siteId: sessionId === siteChat && rand(2) === 0 ? crypto.randomUUID() : null,
      });
      made.push(one);
      if (one.billing === "opengeni_credits") {
        await debit(grant, { of: one, at, micros: 10 + rand(1_000), sessionId });
      }
    }
    await debit(grant, { at: new Date(start + rand(9 * 24) * HOUR), micros: 5, sessionId: hidden });
    await debit(grant, { at: new Date(start + rand(9 * 24) * HOUR), micros: 9, workspaceId: null });
  };

  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const read = async () => {
    const responses: Record<string, unknown> = {};
    for (const subject of [subjectId, stranger]) {
      for (const range of ["week", "30d"]) {
        for (const scope of [workspaceId, null]) {
          for (const groupBy of [
            "model",
            "payer",
            "project",
            "person",
            "schedule",
            "agent",
            "rootSession",
          ] as const) {
            const response = (await withSessionRlsActorContext({ subjectId: subject }, () =>
              readInsightsUsage(client.db, {
                accountId,
                workspaceId: scope,
                detailsWorkspaceIds: [workspaceId],
                now,
                query: InsightsUsageQuery.parse({ range, groupBy, seriesGroups: true }),
              }),
            )) as Record<string, unknown>;
            delete response.dataThrough;
            responses[`${subject}/${range}/${scope}/${groupBy}`] = response;
          }
          // Filters keep their attributes in the day rows' grain.
          const filtered = [
            { groupBy: "project", provider: ["openai"] },
            { groupBy: "agent", model: ["anthropic/m-1"] },
            { groupBy: "person", scheduleId: [task] },
            { groupBy: "model", projectId: ["unfiled"], payer: ["opengeni_credits"] },
            // Root chats: grouped and filtered, with or without other filters.
            { groupBy: "rootSession", payer: ["opengeni_credits"] },
            { groupBy: "rootSession", provider: ["openai"] },
            { groupBy: "model", rootSessionId: [root] },
            { groupBy: "person", rootSessionId: [root, hidden], payer: ["own_key"] },
            { groupBy: "rootSession", rootSessionId: [root], model: ["openai/m-1"] },
          ] as const;
          for (const [index, filter] of filtered.entries()) {
            const response = (await withSessionRlsActorContext({ subjectId: subject }, () =>
              readInsightsUsage(client.db, {
                accountId,
                workspaceId: scope,
                detailsWorkspaceIds: [workspaceId],
                now,
                query: InsightsUsageQuery.parse({ range, seriesGroups: true, ...filter }),
              }),
            )) as Record<string, unknown>;
            delete response.dataThrough;
            responses[`${subject}/${range}/${scope}/filtered-${index}`] = response;
          }
        }
      }
    }
    return responses;
  };
  // The per-chat read: the same request with the day scopes not ready.
  const perChat = async () => {
    const saved = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
      select workspace_id, ready from opengeni_private.insights_usage_day_rollup_scopes
      where account_id = ${accountId}::uuid`;
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    try {
      return await read();
    } finally {
      for (const scope of saved) {
        await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = ${scope.ready}
          where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope.workspace_id}::uuid`;
      }
    }
  };
  const same = async () => {
    const daily = await read();
    const expected = await perChat();
    expect(daily).toEqual(expected);
    return daily;
  };
  // Each change is read unfolded (the readers swap the changed chats and add
  // the queues), then folded, then checked exact against the rollups.
  const settle = async () => {
    await write(6);
    await same();
    await maintain();
    await expectRollupsExact(accountId, [workspaceId, null]);
    return await same();
  };

  await write(40);
  await maintain();
  await expectRollupsExact(accountId, [workspaceId, null]);
  const ready = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
    select workspace_id, ready from opengeni_private.insights_usage_day_rollup_scopes
    where account_id = ${accountId}::uuid order by workspace_id nulls first`;
  expect(ready.map((scope) => [scope.workspace_id, scope.ready])).toEqual([
    [null, true],
    [workspaceId, true],
  ]);
  const first = await same();
  // The day buckets come from the day rollups: changing a sum changes them.
  await shared.admin`update opengeni_private.insights_usage_day_rollups set charged_micros = charged_micros + 1000000
    where ctid = (select ctid from opengeni_private.insights_usage_day_rollups
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and debits > 0 limit 1)`;
  expect(await read()).not.toEqual(first);
  await shared.admin`update opengeni_private.insights_usage_day_rollups set charged_micros = charged_micros - 1000000
    where account_id = ${accountId}::uuid and charged_micros >= 1000000`;
  expect(await read()).toEqual(first);

  // Visibility: a shared chat becomes private.
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: hidden,
    actorSubjectId: subjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `charge-rollups-private-${hidden}`,
  });
  await settle();
  // Project and agent of a root chat: its worker chat follows.
  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Rollups project" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
  const [agent] = await shared.admin<{ id: string }[]>`
    insert into agents (account_id, workspace_id, scope, visibility, name, name_key, origin)
    values (${accountId}::uuid, ${workspaceId}::uuid, 'workspace', 'workspace', 'Rollups agent',
      ${`rollups-agent-${crypto.randomUUID()}`}, 'app')
    returning id`;
  await shared.admin`update sessions set agent_id = ${agent!.id}::uuid where id = ${root}::uuid`;
  const filed = await settle();
  const projects = filed[`${subjectId}/30d/${workspaceId}/project`] as {
    groups: Array<{ key: string }>;
  };
  expect(projects.groups.map((group) => group.key)).toContain(`item:${project.id}`);
  // A chat with site calls becomes a site conversation of the owner's, which
  // other viewers cannot see. (A site audience is fixed when a chat is
  // created; the test sets it afterwards with that guard off.)
  await shared.admin.begin(async (tx) => {
    await tx`alter table sessions disable trigger zz_sessions_site_audience`;
    await tx`update sessions set site_id = ${crypto.randomUUID()}::uuid, site_access_root_id = id,
      site_owner_subject_id = ${subjectId} where id = ${siteChat}::uuid`;
    await tx`alter table sessions enable trigger zz_sessions_site_audience`;
  });
  await settle();
  // Calls move between chats.
  for (const moved of made.slice(0, 4)) {
    await shared.admin`update model_call_facts set session_id = ${privateChat}::uuid where id = ${moved.id}::uuid`;
  }
  await settle();
  // A deleted chat and a chat filed out of its project.
  await shared.admin`delete from sessions where id = ${doomed}::uuid`;
  await shared.admin`update sessions set channel_id = null where id = ${root}::uuid`;
  const settled = await settle();

  // A backfill from nothing, as at rollout: every step reads the same.
  await forgetDayRollups(accountId);
  await shared.admin`delete from opengeni_private.insights_usage_chat_dims where account_id = ${accountId}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid), backfilled_from = null`;
  for (let step = 0; step < 40; step++) {
    await maintainOnce(5);
    expect(await read()).toEqual(settled);
    const states = await shared.admin<{ ready: boolean }[]>`
      select ready from opengeni_private.insights_usage_day_rollup_scopes where account_id = ${accountId}::uuid`;
    if (states.every((scope) => scope.ready)) break;
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId, null]);
  expect(await same()).toEqual(settled);
}, 900_000);

// What a day bucket reads grows with days and kinds of chat, not with chats:
// many chats of one kind add no day rollup row (before 1977, Spend read and
// classified one row per chat and hour).
test("Spend's day rollups hold one row per day and kind of chat, whatever the number of chats", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  for (let i = 0; i < 120; i++) {
    const sessionId = await chat(grant);
    const made = await call(grant, { sessionId, at: new Date(at.getTime() + i * 1_000) });
    await debit(grant, { of: made, at: made.at, micros: 10, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const [stored] = await shared.admin<{ days: number; chats: number; kinds: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_day_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as days,
      (select count(*)::int from opengeni_private.insights_usage_chat_dims
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as chats,
      (select count(*)::int from opengeni_private.insights_usage_dims
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as kinds`;
  // The sets: no chat (absent), the chats' own, and its visibility class
  // (1999), which leaves out the owners of shared chats.
  expect(stored).toEqual({ days: 1, chats: 120, kinds: 3 });
  const usage = (await withSessionRlsActorContext({ subjectId }, () =>
    readInsightsUsage(client.db, {
      accountId,
      workspaceId,
      detailsWorkspaceIds: [workspaceId],
      now: new Date(),
      query: InsightsUsageQuery.parse({ range: "30d", groupBy: "person" }),
    }),
  )) as { totals: { calls: number; chargedMicros: number } };
  expect(usage.totals).toMatchObject({ calls: 120, chargedMicros: 1_200 });
}, 300_000);

// A workspace whose calls are all billed to its own key has no debit, so no
// charge scope: its day rollups still become ready.
test("a workspace with calls but no charges reads Spend from its day rollups", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  await call(grant, { sessionId, at, billing: "external" });
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const [state] = await shared.admin<{ ready: boolean; charge_scopes: number }[]>`
    select opengeni_insights_internal.insights_usage_day_ready(${accountId}::uuid, ${workspaceId}::uuid) as ready,
      (select count(*)::int from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as charge_scopes`;
  expect(state).toEqual({ ready: true, charge_scopes: 0 });
}, 300_000);

// A chat's folded amounts are summed per day, however many hours it spans,
// so moving a chat between kinds costs one row per chat and day.
test("a chat's folded amounts come back as one row per day", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const day = Math.floor((Date.now() - 3 * DAY) / DAY) * DAY;
  for (const offset of [1, 5, 9, 13, 26, 30]) {
    const made = await call(grant, { sessionId, at: new Date(day + offset * HOUR + 10 * MINUTE) });
    await debit(grant, { of: made, at: made.at, micros: 10, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const rows = await shared.admin<{ day: Date; charged: string; debits: string }[]>`
    select f.day, f.charged_micros::text as charged, f.debits::text as debits
    from opengeni_insights_internal.insights_usage_day_chat_folded(${accountId}::uuid, ${workspaceId}::uuid,
      ${sessionId}::uuid, '-infinity', 'infinity') f
    order by f.day`;
  expect(rows.map((row) => [new Date(row.day).getTime(), row.charged, row.debits])).toEqual([
    [day, "40", "4"],
    [day + DAY, "20", "2"],
  ]);
}, 300_000);

// A backfill step's range ends on UTC hours whatever the session time zone:
// a week back across a 30-minute daylight-saving change still starts on the
// hour, so a step never fills part of an hour.
test("backfill steps stay on UTC hours across a fractional daylight-saving change", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  // Lord Howe Island moves from +10:30 to +11:00 on 2026-10-04.
  for (const [iso, micros] of [
    ["2026-10-05T00:10:00Z", 1],
    ["2026-09-28T00:10:00Z", 20],
    ["2026-09-28T00:40:00Z", 300],
  ] as const) {
    await debit(grant, { at: new Date(iso), micros, sessionId });
  }
  await maintain();
  await forgetChargeRollups(accountId);
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid or workspace_id is null), backfilled_from = null`;
  const zoned = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, TimeZone: "Australia/Lord_Howe" },
    onnotice: () => {},
  });
  try {
    const [zone] = await zoned<{ zone: string }[]>`select current_setting('TimeZone') as zone`;
    expect(zone!.zone).toBe("Australia/Lord_Howe");
    for (let step = 0; step < 10 && (await maintainOnce(5_000, zoned)) > 0; step++);
  } finally {
    await zoned.end();
  }
  const [scope] = await shared.admin<{ ready: boolean }[]>`
    select ready from opengeni_private.insights_usage_charge_rollup_scopes
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  expect(scope!.ready).toBe(true);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A backfill step reads a bounded number of debits however busy the scope:
// two per fold row of the call's batch, rounded out to whole UTC hours.
test("a backfill step stops at the hour of its debit cap", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const top = Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR;
  for (let hour = 0; hour < 5; hour++) {
    for (const minute of [10, 20, 30]) {
      await debit(grant, {
        at: new Date(top - hour * HOUR + minute * MINUTE),
        micros: 1 + hour,
        sessionId,
      });
    }
  }
  await maintain();
  await forgetChargeRollups(accountId);
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid or workspace_id is null), backfilled_from = null`;
  const scope = async () =>
    (
      await shared.admin<{ ready: boolean; from: Date | null }[]>`
        select ready, backfilled_from as from from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`
    )[0]!;
  // A batch of 5 caps the step at 10 debits: the 10th latest is in the
  // fourth hour from the top, so the step covers four whole hours.
  expect(await maintainOnce(5)).toBe(1);
  expect(await scope()).toEqual({ ready: false, from: new Date(top - 3 * HOUR) });
  expect(await maintainOnce(5)).toBe(1);
  expect((await scope()).ready).toBe(true);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// Fold passes take the scopes with queued rows in turn: a scope with a long
// backlog gets one batch per pass and the others are folded meanwhile. (Old
// main had no fold; this PR's first queue design always folded the scope of
// the oldest queued rows, so the small scope waited for the whole backlog.)
test("a scope's backlog does not hold up the folds of other scopes", async () => {
  const busy = await workspace();
  const quiet = await workspace();
  const busyChat = await chat(busy);
  const quietChat = await chat(quiet);
  // New chats queue their attributes for the day rollups (1977): fold them
  // first, so the passes below count charges only.
  await maintain();
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  // The backlog is queued first, so its rows are the oldest.
  await shared.admin`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at, metadata)
    select ${busy.accountId}::uuid, ${busy.workspaceId}::uuid, 'model_usage_debit', -1 - n % 7, 'model_response',
      'not-a-call-' || gen_random_uuid(), 'charge-rollups-' || gen_random_uuid(), ${at}::timestamptz,
      jsonb_build_object('sessionId', ${busyChat}::text)
    from generate_series(1, 300) n`;
  await debit(quiet, { at, micros: 5, sessionId: quietChat });
  const fold = async () =>
    (
      await owner<{ units: number }[]>`
        select opengeni_private.maintain_insights_usage_charge_rollups_v1(50, false) as units`
    )[0]!.units;
  // Two passes of 50 rows: the quiet scope's turn comes in one of them.
  expect(await fold()).toBe(50);
  expect(await fold()).toBe(50);
  expect(await queued(quiet.accountId)).toBe(0);
  expect(await queued(busy.accountId)).toBeGreaterThanOrEqual(200);
  await expectRollupsExact(quiet.accountId, [quiet.workspaceId]);
  await maintain();
  await expectRollupsExact(busy.accountId, [busy.workspaceId]);
}, 300_000);

// A scope whose fold cannot take its rows in time (here another transaction
// holds its day rollups) gives up for that pass and backs off; the pass
// moves on to the other scopes instead of waiting on it.
test("a scope whose fold is blocked backs off and the other scopes still fold", async () => {
  const stuck = await workspace();
  const free = await workspace();
  const stuckChat = await chat(stuck);
  const freeChat = await chat(free);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const charge = async (grant: Grant, sessionId: string) => {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 17, sessionId });
  };
  const backoff = async () =>
    (
      await shared.admin<{ failures: number; wins: number }[]>`
        select failures, wins from opengeni_private.insights_usage_fold_backoff
        where account_id = ${stuck.accountId}::uuid and workspace_key = ${stuck.workspaceId}::uuid`
    )[0];
  await charge(stuck, stuckChat);
  await charge(free, freeChat);
  await maintain();
  await charge(stuck, stuckChat);
  await charge(free, freeChat);
  const blocker = await shared.admin.reserve();
  try {
    await blocker`begin`;
    await blocker`select 1 from opengeni_private.insights_usage_day_rollups
      where account_id = ${stuck.accountId}::uuid for update`;
    for (let pass = 0; pass < 3; pass++) {
      await owner.begin(async (tx) => {
        await tx`set local statement_timeout = '20s'`;
        await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
      });
    }
    expect(await queued(free.accountId)).toBe(0);
    expect(await queued(stuck.accountId)).toBeGreaterThan(0);
    expect((await backoff())?.failures).toBeGreaterThanOrEqual(1);
  } finally {
    await blocker`rollback`;
    blocker.release();
  }
  const failures = (await backoff())!.failures;
  await expectRollupsExact(free.accountId, [free.workspaceId]);
  // Once the rows are free and the backoff has passed, the scope folds.
  await shared.admin`update opengeni_private.insights_usage_fold_backoff set retry_at = now()
    where account_id = ${stuck.accountId}::uuid`;
  await expectRollupsExact(stuck.accountId, [stuck.workspaceId]);
  // It keeps its halved batch after a success, and doubles it again only
  // after four successes in a row, until the full batch is back.
  expect(await backoff()).toEqual({ failures, wins: 1 });
  for (let fold = 1; fold < 4 * failures; fold++) {
    await charge(stuck, stuckChat);
    await maintain();
    if (fold === 3 && failures > 1) {
      expect(await backoff()).toEqual({ failures: failures - 1, wins: 0 });
    }
  }
  expect(await backoff()).toBeUndefined();
  await expectRollupsExact(stuck.accountId, [stuck.workspaceId]);
}, 300_000);

// Grouping and filtering by root chat read the root ranks and root rollups
// (1999), not one row per chat: changing their sums changes the read.
test("Spend reads root chat groups from the root ranks and filters from the large trees' root rollups", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  // A tree of 64 chats keeps root rollups; smaller ones are read per chat.
  const large = await chat(grant);
  const charges: Array<readonly [string, number]> = [[large, 2]];
  for (let i = 0; i < 63; i++) charges.push([await chat(grant, { parentSessionId: large }), 2]);
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const other = await chat(grant);
  charges.push([root, 100], [child, 30], [other, 7]);
  for (const [sessionId, micros] of charges) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const built = await shared.admin<{ root_session_id: string }[]>`
    select root_session_id from opengeni_private.insights_usage_root_trees
    where account_id = ${accountId}::uuid and built`;
  expect(built.map((tree) => tree.root_session_id)).toEqual([large]);
  const read = async (extra: Record<string, unknown>) =>
    (await withSessionRlsActorContext({ subjectId }, () =>
      readInsightsUsage(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now: new Date(),
        query: InsightsUsageQuery.parse({ range: "30d", ...extra }),
      }),
    )) as unknown as {
      totals: { chargedMicros: number };
      groups: Array<{ key: string; measures: { chargedMicros: number } }>;
    };
  const grouped = async () =>
    (await read({ groupBy: "rootSession" })).groups.map((group) => [
      group.key,
      group.measures.chargedMicros,
    ]);
  const filtered = async (rootSessionId: string) =>
    (await read({ groupBy: "model", rootSessionId: [rootSessionId] })).totals.chargedMicros;
  expect(await grouped()).toEqual([
    [`item:${root}`, 130],
    [`item:${large}`, 128],
    [`item:${other}`, 7],
  ]);
  expect([await filtered(root), await filtered(large)]).toEqual([130, 128]);
  await shared.admin`update opengeni_private.insights_usage_root_ranks set charged_micros = charged_micros + 1000
    where account_id = ${accountId}::uuid and root_session_id = ${other}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_root_rollups set charged_micros = charged_micros + 1000
    where account_id = ${accountId}::uuid and root_session_id = ${large}::uuid
      and ctid = (select ctid from opengeni_private.insights_usage_root_rollups
        where account_id = ${accountId}::uuid and root_session_id = ${large}::uuid limit 1)`;
  // The ranks only choose the largest root chats; the large tree's root
  // rollups hold its sums, and the small trees are read per chat.
  expect(await grouped()).toEqual([
    [`item:${large}`, 1128],
    [`item:${root}`, 130],
    [`item:${other}`, 7],
  ]);
  expect([await filtered(root), await filtered(large)]).toEqual([130, 1128]);
}, 300_000);

// Longer windows read whole months from month rows, and a partial month at
// either end from its month row less the days outside the window when that
// is shorter. They must read exactly what the per-chat read does, folded or
// not, for every viewer.
test("Spend reads months and partial months exactly as per chat", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateChat = await chat(grant, { private: true });
  const other = await chat(grant);
  const chats = [root, child, privateChat, other];
  const now = new Date();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthsBack = (count: number, days: number, hours = 0) =>
    new Date(
      Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - count, 1) + days * DAY + hours * HOUR,
    );
  // Calls about every two days for 130 days, oldest first (as recorded).
  let n = 0;
  for (
    let at = now.getTime() - 130 * DAY + 13 * MINUTE;
    at < now.getTime() - MINUTE;
    at += 2 * DAY - 5 * HOUR
  ) {
    for (const sessionId of chats) {
      n += 1;
      const made = await call(grant, {
        sessionId,
        at: new Date(at),
        provider: n % 5 === 0 ? "anthropic" : "openai",
        model: `m-${n % 3}`,
        billing: n % 7 === 0 ? "external" : "opengeni_credits",
      });
      await debit(grant, { of: made, at: new Date(at), micros: 10 + n, sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);

  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const iso = (at: Date) => at.toISOString();
  const windows: Record<string, Record<string, string>> = {
    // Its first partial month is shorter outside the window, its last holds
    // nothing after it.
    "90d": { range: "90d" },
    // Starts early in a month, ends mid-month in the past.
    early: { range: "custom", from: iso(monthsBack(3, 3, 5)), to: iso(monthsBack(1, 9, 7)) },
    // Starts late in a month, ends mid-month in the past.
    late: { range: "custom", from: iso(monthsBack(3, 24, 13)), to: iso(monthsBack(1, 20, 1)) },
  };
  const read = async () => {
    const responses: Record<string, unknown> = {};
    for (const subject of [subjectId, stranger]) {
      for (const [name, window] of Object.entries(windows)) {
        const queries: Record<string, Record<string, unknown>> = {
          model: { groupBy: "model" },
          person: { groupBy: "person" },
          project: { groupBy: "project" },
          rootSession: { groupBy: "rootSession" },
          filtered: { groupBy: "model", rootSessionId: [root] },
        };
        for (const [label, query] of Object.entries(queries)) {
          responses[`${subject}/${name}/${label}`] = await withSessionRlsActorContext(
            { subjectId: subject },
            () =>
              readInsightsUsage(client.db, {
                accountId,
                workspaceId,
                detailsWorkspaceIds: [workspaceId],
                now,
                query: InsightsUsageQuery.parse({ ...window, ...query, seriesGroups: true }),
              }),
          );
        }
      }
    }
    return responses;
  };
  // What the debits say: read with no scope ready, then restore.
  const rawRead = async () => {
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw = await read();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return raw;
  };
  const folded = await read();
  const owned = folded[`${subjectId}/90d/model`] as { totals: { chargedMicros: number } };
  expect(owned.totals.chargedMicros).toBeGreaterThan(10_000);
  expect(folded).toEqual(await rawRead());

  // Not folded yet: a call before the early window in its first month, one
  // in its first day before it starts, one in a partial month inside it and
  // one today.
  for (const at of [
    monthsBack(3, 1, 2),
    monthsBack(3, 3, 4),
    monthsBack(1, 5, 6),
    new Date(now.getTime() - 2 * MINUTE),
  ]) {
    for (const sessionId of [child, privateChat]) {
      const made = await call(grant, { sessionId, at, model: "m-late" });
      await debit(grant, { of: made, at, micros: 5_000, sessionId });
    }
  }
  const pending = await read();
  expect(pending).not.toEqual(folded);
  expect(pending).toEqual(await rawRead());
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  // Once folded, a partial month's row also holds the calls recorded later
  // on its days outside the window; "data through" still shows none of them.
  expect(await read()).toEqual(await rawRead());
}, 600_000);

// Spend reads some edges whole and subtracts what lies outside the window:
// the last day when nothing follows the window's end that day, a first day
// whose part before the window is the shorter, and a first partial month
// whose days before the window are fewer. A subtraction undoes the sums but
// not the latest recording time, so "data through" is read from the
// window's rows alone: a call recorded last outside the window, in any of
// those parts, never shows, for every grouping and filter, folded or not.
test("data through reads only the window's calls at both edges", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const other = await chat(grant);
  const privateChat = await chat(grant, { private: true });
  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Edge project" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${other}::uuid`;
  const now = new Date();
  const monthStart = (back: number) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1);
  // E: the last day of the "last day" window, which ends at 03:30 with
  // nothing after 04:00 that day. F: the first day of the "first day"
  // window, which starts at 03:00. M: the partial first month of the
  // "partial month" window, which starts on its third day at 12:00. L: the
  // last day with calls, in the month before this one; the "last month"
  // window ends on it at 13:30, so its month is read whole.
  const lastDay = monthStart(1) + 9 * DAY;
  const firstDay = monthStart(2) + 18 * DAY;
  const partialMonth = monthStart(3);
  const lastCalls = monthStart(1) + 24 * DAY;
  const end = monthStart(1) + 20 * DAY + 12 * HOUR;
  const spend = async (sessionId: string, at: number, n: number) => {
    const made = await call(grant, {
      sessionId,
      at: new Date(at),
      provider: n % 4 === 0 ? "anthropic" : "openai",
      model: `m-${n % 3}`,
      billing: n % 5 === 0 ? "external" : "opengeni_credits",
    });
    await debit(grant, { of: made, at: new Date(at), micros: 10 + n, sessionId });
  };
  // A call a day at 13:00 from M on, but none on E after 04:00, and one at
  // 18:00 on the last day of the other two windows.
  let n = 0;
  for (let day = partialMonth; day < monthStart(1) + 25 * DAY; day += DAY) {
    if (day === lastDay) continue;
    for (const sessionId of [root, child, other, privateChat]) {
      n += 1;
      await spend(sessionId, day + 13 * HOUR, n);
    }
  }
  await spend(other, end + 6 * HOUR, 1);
  // A model of its own in M: one call inside the window, and (below) one
  // recorded last on M's second day.
  const gone = { provider: "openai", model: "m-gone", billing: "external" as const };
  await call(grant, { sessionId: other, at: new Date(partialMonth + 5 * DAY + 2 * HOUR), ...gone });
  await spend(root, lastDay + 3 * HOUR + 10 * MINUTE, 1);
  await spend(root, lastCalls + 13 * HOUR + 10 * MINUTE, 1);
  // Recorded last, outside the windows, in this order: E at 03:50 (after
  // the "last day" window), F at 01:00 (before the "first day" window),
  // M's second day at 06:00 (before the "partial month" and "first month"
  // windows) and L at 13:50 (after the "last month" window).
  const late = async () => {
    await spend(root, lastDay + 3 * HOUR + 50 * MINUTE, 1);
    await spend(child, firstDay + HOUR, 1);
    await call(grant, { sessionId: other, at: new Date(partialMonth + DAY + 6 * HOUR), ...gone });
    await spend(root, lastCalls + 13 * HOUR + 50 * MINUTE, 1);
  };
  const iso = (at: number) => new Date(at).toISOString();
  const windows: Record<string, Record<string, string>> = {
    lastDay: {
      range: "custom",
      from: iso(monthStart(2) + 20 * DAY),
      to: iso(lastDay + 3.5 * HOUR),
    },
    firstDay: { range: "custom", from: iso(firstDay + 3 * HOUR), to: iso(end) },
    partialMonth: { range: "custom", from: iso(partialMonth + 2 * DAY + 12 * HOUR), to: iso(end) },
    // M is read whole less its first day, and so is M's second day less
    // its part before 07:00.
    firstMonth: { range: "custom", from: iso(partialMonth + DAY + 7 * HOUR), to: iso(end) },
    lastMonth: {
      range: "custom",
      from: iso(partialMonth + 2 * DAY + 12 * HOUR),
      to: iso(lastCalls + 13.5 * HOUR),
    },
  };
  const queries: Record<string, Record<string, unknown>> = {
    model: { groupBy: "model" },
    provider: { groupBy: "provider" },
    payer: { groupBy: "payer" },
    project: { groupBy: "project" },
    person: { groupBy: "person" },
    schedule: { groupBy: "schedule" },
    agent: { groupBy: "agent" },
    rootSession: { groupBy: "rootSession" },
    rootFilter: { groupBy: "model", rootSessionId: [root] },
    projectFilter: { groupBy: "model", projectId: [project.id] },
    modelFilter: { groupBy: "person", model: ["openai/m-1"] },
  };
  const read = async () => {
    const responses: Record<string, { dataThrough: string | null }> = {};
    for (const [name, window] of Object.entries(windows)) {
      for (const [label, query] of Object.entries(queries)) {
        responses[`${name}/${label}`] = (await withSessionRlsActorContext({ subjectId }, () =>
          readInsightsUsage(client.db, {
            accountId,
            workspaceId,
            detailsWorkspaceIds: [workspaceId],
            now,
            query: InsightsUsageQuery.parse({ ...window, ...query, seriesGroups: true }),
          }),
        )) as { dataThrough: string | null };
      }
    }
    return responses;
  };
  const rawRead = async () => {
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw = await read();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return raw;
  };
  const recorded = async (sessionId: string, at: number) =>
    (
      await shared.admin<{ at: Date }[]>`
        select max(recorded_at) as at from model_call_facts
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
          and session_id = ${sessionId}::uuid and occurred_at = ${new Date(at)}`
    )[0]!.at.toISOString();
  await maintain();
  expect(await dayReader(accountId, workspaceId)).toBe(2);

  await late();
  const pending = await read();
  expect(pending).toEqual(await rawRead());
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const folded = await read();
  expect(folded).toEqual(await rawRead());
  // Each window's latest recording is its own: on E, the call at 03:10 in
  // the "last day" window and the call at 03:50 in the "first day" window.
  const inside = await recorded(root, lastDay + 3 * HOUR + 10 * MINUTE);
  const outside = await recorded(root, lastDay + 3 * HOUR + 50 * MINUTE);
  expect(inside).not.toBe(outside);
  for (const label of Object.keys(queries)) {
    expect([label, folded[`lastDay/${label}`]!.dataThrough]).toEqual([label, inside]);
  }
  expect(folded["firstDay/model"]!.dataThrough).toBe(outside);
  expect(folded["partialMonth/model"]!.dataThrough).toBe(await recorded(child, firstDay + HOUR));

  // The call on M's second day is deleted: its day rows go, M's month rows
  // keep its recording time, and "data through" still shows none of it.
  await shared.admin`delete from model_call_facts where account_id = ${accountId}::uuid
    and session_id = ${other}::uuid and occurred_at = ${new Date(partialMonth + DAY + 6 * HOUR)}`;
  expect(await read()).toEqual(await rawRead());
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const deleted = await read();
  expect(deleted).toEqual(await rawRead());
  expect(deleted["partialMonth/model"]!.dataThrough).toBe(await recorded(child, firstDay + HOUR));

  // A call deleted from the part of an edge day outside a window leaves
  // that day's rows, whose recording time stays its own, and no row of
  // that part: "data through" is the window's own latest recording, read
  // from the window's part of the edge day. Whole days inside the other
  // windows keep the deleted call's time (the limit after deletes); those
  // windows are held to it: never earlier than the per-chat read, never
  // later than the latest call deleted.
  let ceiling = -Infinity;
  const deleteAndCompare = async (sessionId: string, at: number, exact: string[]) => {
    ceiling = Math.max(ceiling, Date.parse(await recorded(sessionId, at)));
    await shared.admin`delete from model_call_facts where account_id = ${accountId}::uuid
      and session_id = ${sessionId}::uuid and occurred_at = ${new Date(at)}`;
    const compare = async () => {
      const got = await read();
      const want = await rawRead();
      for (const key of Object.keys(want)) {
        if (exact.includes(key.split("/")[0]!)) {
          expect([key, got[key]]).toEqual([key, want[key]]);
          continue;
        }
        const { dataThrough: through, ...rest } = got[key]!;
        const { dataThrough: wanted, ...others } = want[key]!;
        expect([key, rest]).toEqual([key, others]);
        const value = through === null ? null : Date.parse(through);
        expect([key, wanted === null || (value !== null && value >= Date.parse(wanted))]).toEqual([
          key,
          true,
        ]);
        expect([key, value === null || value <= ceiling]).toEqual([key, true]);
      }
      return got;
    };
    await compare();
    await maintain();
    await expectRollupsExact(accountId, [workspaceId]);
    return compare();
  };
  // L's call after the "last month" window: L's month is read whole.
  const afterMonth = await deleteAndCompare(root, lastCalls + 13 * HOUR + 50 * MINUTE, [
    "lastDay",
    "firstDay",
    "partialMonth",
    "firstMonth",
    "lastMonth",
  ]);
  expect(afterMonth["lastMonth/model"]!.dataThrough).toBe(await recorded(child, firstDay + HOUR));
  // F's call before the "first day" window: F is read whole.
  const beforeFirst = await deleteAndCompare(child, firstDay + HOUR, ["lastDay", "firstDay"]);
  expect(beforeFirst["firstDay/model"]!.dataThrough).toBe(outside);
  // E's call after the "last day" window: E is read whole.
  const afterLast = await deleteAndCompare(root, lastDay + 3 * HOUR + 50 * MINUTE, ["lastDay"]);
  for (const label of Object.keys(queries)) {
    expect([label, afterLast[`lastDay/${label}`]!.dataThrough]).toEqual([label, inside]);
  }
}, 600_000);

// Seeded random changes: calls recorded (late too), deleted and moved
// between chats and schedules; chats deleted, hidden and shown again;
// trees moved between projects and agents; folds in partial batches; the
// day rollups reset and backfilled; the levels threshold crossed; on UTC
// and New York sessions. After them, random windows (ragged edges, partial
// months, DST days, windows ending now) read the same through the levels,
// 1977's day rollups and per chat, for every grouping and filter, every
// field included. "Data through" is compared exactly until a change takes
// calls out of rows (a call deleted, moved or rescheduled, a chat deleted
// or hidden or shown, a root's project or agent changed); from then on it
// is held to 1977's limit: never earlier than the per-chat read's, and no
// later than the latest call ever recorded in the window.
// OPENGENI_SPEND_FUZZ_SEEDS runs more seeds (for example "1-40").
test("Spend reads exactly as per chat through seeded random changes", async () => {
  const spec = process.env.OPENGENI_SPEND_FUZZ_SEEDS ?? "1,2";
  const seeds = spec.split(",").flatMap((part) => {
    const [from, to] = part.split("-").map(Number);
    return Array.from({ length: (to ?? from!) - from! + 1 }, (_, i) => from! + i);
  });
  let reads = 0;
  const failures: string[] = [];
  for (const seed of seeds) {
    try {
      reads += await spendFuzz(seed);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  console.log(`spend fuzz: ${seeds.length} seeds, ${reads} reads, ${failures.length} failed`);
  expect(failures).toEqual([]);
  expect(reads).toBeGreaterThan(0);
}, 1_800_000);

async function spendFuzz(seed: number): Promise<number> {
  const rand = lcg(seed * 7_919 + 17);
  const pick = <T>(items: readonly T[]): T => items[rand(items.length)]!;
  const zone = seed % 2 === 1 ? "America/New_York" : "UTC";
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const colleague = await member(grant);
  const roots = [await chat(grant), await chat(grant), await chat(grant)];
  const chats = [...roots, await chat(grant, { private: true })];
  for (let i = 0; i < 3; i++) chats.push(await chat(grant, { parentSessionId: roots[i % 2]! }));
  // Half the seeds have a large tree (root rollups).
  let large: string | null = null;
  if (rand(2) === 0) {
    large = await chat(grant);
    roots.push(large);
    chats.push(large);
    for (let i = 0; i < 63; i++) chats.push(await chat(grant, { parentSessionId: large }));
  }
  const projects = [
    (
      await withSessionRlsActorContext({ subjectId }, () =>
        createChannel(client.db, { accountId, workspaceId, name: "Fuzz project one" }),
      )
    ).id,
    (
      await withSessionRlsActorContext({ subjectId }, () =>
        createChannel(client.db, { accountId, workspaceId, name: "Fuzz project two" }),
      )
    ).id,
  ];
  const agents: string[] = [];
  for (const name of ["Fuzz agent one", "Fuzz agent two"]) {
    const [agent] = await shared.admin<{ id: string }[]>`
      insert into agents (account_id, workspace_id, scope, visibility, name, name_key, origin)
      values (${accountId}::uuid, ${workspaceId}::uuid, 'workspace', 'workspace', ${name},
        ${`fuzz-agent-${crypto.randomUUID()}`}, 'app')
      returning id`;
    agents.push(agent!.id);
  }
  const tasks = [await schedule(grant, roots[0]!), await schedule(grant, roots[1]!)];
  const now = new Date();
  const span = 400 * DAY;
  const origin = Math.floor((now.getTime() - span) / DAY) * DAY;
  const dst = [Date.parse("2026-03-08T00:00Z"), Date.parse("2026-11-01T00:00Z")].filter(
    (day) => day > origin && day < now.getTime() - DAY,
  );
  const monthStart = (at: number) =>
    Date.UTC(new Date(at).getUTCFullYear(), new Date(at).getUTCMonth(), 1);
  // A random instant: any minute in the span, or on a DST day or the first
  // or last day of a month.
  const instant = () => {
    const kind = rand(10);
    let day = origin + rand(400) * DAY;
    if (kind === 0 && dst.length > 0) day = pick(dst);
    if (kind === 1) day = monthStart(day);
    if (kind === 2) day = monthStart(day) - DAY;
    return Math.max(
      origin,
      Math.min(day + rand(24) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE),
    );
  };
  const made: string[] = [];
  const shapes: Array<{ sessionId: string; at: number; provider: string; model: string }> = [];
  // Every call recorded: when it happened and when it was recorded.
  const ever: Array<{ at: number; recorded: number }> = [];
  // Instants between two calls of one chat, day, provider and model whose
  // call outside the edge (recorded last) was deleted once folded: windows
  // end (side end) or start there.
  const edges: Array<{ at: number; side: "end" | "start" }> = [];
  type Given = {
    sessionId: string;
    at: Date;
    provider: string;
    model: string;
    scheduleId: string | null;
  };
  const record = async (count: number, given?: Given) => {
    for (let i = 0; i < count; i++) {
      let sessionId = given?.sessionId ?? pick(chats);
      let at = given?.at ?? new Date(instant());
      let provider = rand(4) === 0 ? "anthropic" : "openai";
      let model = `m-${rand(3)}`;
      // A third of the calls join an earlier call's day, provider and
      // model (in its chat or another), so rows hold several calls and a
      // call that leaves one can leave others behind.
      if (given !== undefined) {
        provider = given.provider;
        model = given.model;
      } else if (shapes.length > 0 && rand(3) === 0) {
        const near = pick(shapes);
        if (chats.includes(near.sessionId) && rand(2) === 0) sessionId = near.sessionId;
        const day = Math.floor(near.at / DAY) * DAY;
        at = new Date(Math.min(day + rand(24) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE));
        provider = near.provider;
        model = near.model;
      }
      shapes.push({ sessionId, at: at.getTime(), provider, model });
      const one = await call(grant, {
        sessionId,
        at,
        provider,
        model,
        billing: given !== undefined || rand(6) !== 0 ? "opengeni_credits" : "external",
        scheduleId: given !== undefined ? given.scheduleId : rand(4) === 0 ? pick(tasks) : null,
      });
      made.push(one.id);
      const [stamp] = await shared.admin<{ at: Date }[]>`
        select recorded_at as at from model_call_facts where id = ${one.id}::uuid`;
      ever.push({ at: at.getTime(), recorded: stamp!.at.getTime() });
      if (one.billing === "opengeni_credits") {
        await debit(grant, { of: one, at, micros: 10 + rand(1_000), sessionId });
      }
    }
  };
  // A chat made private, or shared again.
  const flip = async (target: string) => {
    const [row] = await shared.admin<{ visibility: string; epoch: number }[]>`
      select visibility, authority_epoch as epoch from sessions where id = ${target}::uuid`;
    await transitionSessionVisibility(client.db, {
      workspaceId,
      sessionId: target,
      actorSubjectId: subjectId,
      targetVisibility: row!.visibility === "user_private" ? "workspace_shared" : "user_private",
      expectedAuthorityEpoch: row!.epoch,
      operationKey: `fuzz-visibility-${crypto.randomUUID()}`,
    });
  };
  // With the queues empty: another root's visibility changes, then the
  // target's; a call of the target is recorded and folded with one queue
  // row a fold (the other root's change moves, the target's waits); the
  // target's change is undone before its move runs.
  const undo = async (target: string, ahead: string, at: number) => {
    for (let calls = 0; (await maintainOnce(5_000, fold)) > 0; calls++) {
      if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
    }
    await flip(ahead);
    await flip(target);
    await record(1, {
      sessionId: target,
      at: new Date(at),
      provider: "openai",
      model: `m-${rand(3)}`,
      scheduleId: null,
    });
    await maintainOnce(1, fold);
    await flip(target);
  };
  // Two calls of one chat, day, provider and model; the one past the edge
  // (after it for a window's end, before it for a window's start, in the
  // morning so the edge day is read whole) is recorded last, folded and
  // deleted.
  const edgePair = async (side: "end" | "start", sessionId: string, day: number) => {
    const hour = side === "end" ? rand(23) : rand(11);
    const inside = Math.min(day + hour * HOUR + (30 + rand(20)) * MINUTE, now.getTime() - 2 * HOUR);
    const gap = (10 + rand(20)) * MINUTE;
    const past = side === "end" ? inside + gap : inside - gap;
    const shape = {
      sessionId,
      provider: rand(4) === 0 ? "anthropic" : "openai",
      model: `m-${rand(3)}`,
      scheduleId: rand(4) === 0 ? pick(tasks) : null,
    };
    await record(1, { ...shape, at: new Date(inside) });
    await record(1, { ...shape, at: new Date(past) });
    const doomed = made.at(-1)!;
    for (let calls = 0; (await maintainOnce(5_000, fold)) > 0; calls++) {
      if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
    }
    await shared.admin`delete from model_call_facts where id = ${doomed}::uuid`;
    edges.push({ at: (inside + past) / 2, side });
    return (inside + past) / 2;
  };
  const live = async () =>
    (
      await shared.admin<{ id: string }[]>`select id from model_call_facts
        where account_id = ${accountId}::uuid and id = any(${made}::uuid[]) order by id`
    ).map((row) => row.id);
  // Half the time a change aims at the latest recorded call, the one "data
  // through" shows: its id, chat and root chat.
  const aim = async () => {
    const [row] = await shared.admin<{ id: string; session: string; root: string }[]>`
      select f.id, f.session_id as session, s.root_session_id as root
      from model_call_facts f join sessions s on s.id = f.session_id
      where f.account_id = ${accountId}::uuid and f.id = any(${made}::uuid[])
      order by f.recorded_at desc, f.id limit 1`;
    return rand(2) === 0 ? row : undefined;
  };

  // The worker's maintenance on an owner session in the zone, with the
  // levels threshold out of reach until the seed crosses it.
  const fold = await owner.reserve();
  const [database] = await shared.admin<{ name: string }[]>`select current_database() as name`;
  const appRole = decodeURIComponent(new URL(shared.appUrl).username);
  let reader = client;
  let reads = 0;
  // "Data through" after calls left rows (1977's limit, kept by the
  // levels): never earlier than the per-chat read's, and no later than the
  // latest call ever recorded in the window, deleted ones included.
  let lowered = false;
  const throughBound = (got: Record<string, unknown>, want: Record<string, unknown>) => {
    const since = Date.parse(want.windowStart as string);
    const until = Date.parse(want.windowEnd as string);
    const latest = Math.max(
      -Infinity,
      ...ever.filter((item) => item.at >= since && item.at < until).map((item) => item.recorded),
    );
    if (got.dataThrough === null) return want.dataThrough === null;
    const at = Date.parse(got.dataThrough as string);
    return (
      (want.dataThrough === null || at >= Date.parse(want.dataThrough as string)) && at <= latest
    );
  };
  try {
    await fold.unsafe(`set timezone to '${zone}'`);
    let levels = rand(2) === 0;
    if (!levels) await fold.unsafe(`set opengeni.insights_usage_level_hours = '100000'`);
    if (zone !== "UTC") {
      await shared.admin.unsafe(
        `alter role "${appRole}" in database "${database!.name}" set timezone to '${zone}'`,
      );
      reader = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
    }
    const foldAll = async () => {
      for (let calls = 0; (await maintainOnce(5_000, fold)) > 0; calls++) {
        if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
      }
    };
    await record(60);
    await foldAll();

    const window = () => {
      const kind = rand(5);
      if (kind === 0) return { range: pick(["30d", "90d"] as const) };
      let from = instant();
      let to = from + (1 + rand(200)) * DAY + rand(24) * HOUR + rand(60) * MINUTE;
      if (kind === 1 && dst.length > 0) {
        const day = pick(dst) + pick([12 * HOUR + 30 * MINUTE, 23 * HOUR + 30 * MINUTE, 0]);
        if (rand(2) === 0) from = day;
        else to = day;
      }
      if (kind === 2) {
        from = monthStart(from) + rand(4) * DAY + rand(24) * HOUR;
        to = monthStart(to) + (25 + rand(5)) * DAY + rand(24) * HOUR;
      }
      // A window ending or starting between a pair's calls.
      if (kind === 3 && edges.length > 0) {
        const edge = pick(edges);
        if (edge.side === "end") {
          to = edge.at;
          from = to - (1 + rand(200)) * DAY - rand(24) * HOUR;
        } else {
          from = edge.at;
          to = from + (1 + rand(200)) * DAY + rand(24) * HOUR;
        }
      }
      if (to > now.getTime()) to = now.getTime();
      if (from >= to) from = to - DAY - rand(24) * HOUR;
      from = Math.max(from, origin);
      return {
        range: "custom" as const,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      };
    };
    const queries = (): Array<Record<string, unknown>> => [
      { groupBy: "model" },
      { groupBy: "provider" },
      { groupBy: "payer" },
      { groupBy: "project" },
      { groupBy: "person" },
      { groupBy: "schedule" },
      { groupBy: "agent" },
      { groupBy: "rootSession" },
      { groupBy: "model", rootSessionId: [pick(roots)] },
      {
        groupBy: "rootSession",
        rootSessionId: [pick(roots), pick(roots)],
        payer: ["opengeni_credits"],
      },
      { groupBy: "person", projectId: [pick(projects)] },
      { groupBy: "agent", model: [`openai/m-${rand(3)}`] },
      { groupBy: "project", agentId: [pick(agents)] },
      { groupBy: "model", scheduleId: [pick(tasks)] },
      { groupBy: "schedule", provider: ["anthropic"] },
      { groupBy: "rootSession", person: [subjectId] },
    ];
    // Every read of the checkpoint, through the path the scopes take now:
    // as the owner, and for the items marked so as a member and a stranger.
    const readAll = async (
      plan: Array<{ window: object; query: object; scope: string | null; everyone: boolean }>,
    ) => {
      const responses: Record<string, unknown> = {};
      for (const [index, item] of plan.entries()) {
        const viewers = [
          ["owner", subjectId],
          ["member", colleague],
          ["stranger", stranger],
        ] as const;
        for (const [viewer, subject] of item.everyone ? viewers : viewers.slice(0, 1)) {
          responses[`${index}/${viewer}`] = await withSessionRlsActorContext(
            { subjectId: subject },
            () =>
              readInsightsUsage(reader.db, {
                accountId,
                workspaceId: item.scope,
                detailsWorkspaceIds: [workspaceId],
                now,
                query: InsightsUsageQuery.parse({
                  ...item.window,
                  ...item.query,
                  seriesGroups: true,
                }),
              }),
          );
          reads += 1;
        }
      }
      return responses;
    };
    // A member and a stranger read the first window's items (all of them
    // for explicit windows unless everyone is false), which keeps the
    // default seeds within CI's time.
    const checkpoint = async (step: number, windows?: object[], everyone = true) => {
      const plan: Array<{
        window: object;
        query: object;
        scope: string | null;
        everyone: boolean;
      }> = [];
      for (let w = 0; w < (windows?.length ?? 3); w++) {
        const chosen = windows?.[w] ?? window();
        const all = windows !== undefined ? everyone : w === 0;
        for (const query of queries())
          plan.push({ window: chosen, query, scope: workspaceId, everyone: all });
        plan.push({ window: chosen, query: { groupBy: "model" }, scope: null, everyone: all });
      }
      const scopes = await shared.admin<
        { workspace_id: string | null; ready: boolean; levels_ready: boolean }[]
      >`
        select workspace_id, ready, levels_ready from opengeni_private.insights_usage_day_rollup_scopes
        where account_id = ${accountId}::uuid`;
      const restore = async () => {
        for (const scope of scopes) {
          await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
            set ready = ${scope.ready}, levels_ready = ${scope.levels_ready}
            where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope.workspace_id}::uuid`;
        }
      };
      const paths: Record<string, unknown> = {};
      try {
        paths.current = await readAll(plan);
        if (scopes.some((scope) => scope.ready && scope.levels_ready)) {
          await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set levels_ready = false
            where account_id = ${accountId}::uuid`;
          paths.day = await readAll(plan);
          await restore();
        }
        await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = false
          where account_id = ${accountId}::uuid`;
        paths.perChat = await readAll(plan);
      } finally {
        await restore();
      }
      const expected = paths.perChat as Record<string, Record<string, unknown>>;
      for (const name of ["current", "day"]) {
        const got = paths[name] as Record<string, Record<string, unknown>> | undefined;
        if (got === undefined) continue;
        for (const key of Object.keys(expected)) {
          const fields = Object.keys(expected[key]!).filter((field) =>
            field === "dataThrough" && lowered
              ? !throughBound(got[key]!, expected[key]!)
              : JSON.stringify(got[key]![field]) !== JSON.stringify(expected[key]![field]),
          );
          if (fields.length > 0) {
            const item = plan[Number(key.split("/")[0])]!;
            throw new Error(
              `spend fuzz seed ${seed} step ${step} ${name} ${key} ${zone} levels=${levels} ` +
                `${JSON.stringify(item)} differs in ${fields.join(",")}: ` +
                fields
                  .map(
                    (field) =>
                      `${field} got ${JSON.stringify(got[key]![field]).slice(0, 400)} want ` +
                      `${JSON.stringify(expected[key]![field]).slice(0, 400)}`,
                  )
                  .join("; "),
            );
          }
        }
      }
    };

    const steps = 40;
    for (let step = 0; step < steps; step++) {
      const op = rand(100);
      // Deleting, moving or rescheduling a call, deleting a chat, hiding or
      // showing one, and changing a root's project or agent take calls out
      // of rows that keep their recording time.
      if (op >= 31 && op < 75) lowered = true;
      if (op < 31) {
        await record(1 + rand(4));
      } else if (op < 35) {
        await edgePair(
          rand(2) === 0 ? "end" : "start",
          pick(chats),
          Math.floor(instant() / DAY) * DAY,
        );
      } else if (op < 43) {
        const ids = await live();
        if (ids.length > 0) {
          const target = (await aim())?.id ?? pick(ids);
          await shared.admin`delete from model_call_facts where id = ${target}::uuid`;
        }
      } else if (op < 48) {
        const ids = await live();
        if (ids.length > 0) {
          const target = (await aim())?.id ?? pick(ids);
          await shared.admin`update model_call_facts set session_id = ${pick(chats)}::uuid
            where id = ${target}::uuid`;
        }
      } else if (op < 52) {
        const ids = await live();
        if (ids.length > 0) {
          const target = (await aim())?.id ?? pick(ids);
          await shared.admin`update model_call_facts set scheduled_task_id = ${pick([...tasks, null])}::uuid
            where id = ${target}::uuid`;
        }
      } else if (op < 55) {
        // A chat without workers of its own is deleted.
        const leaves = chats.filter((id) => !roots.includes(id));
        if (leaves.length > 0) {
          const aimed = (await aim())?.session;
          const doomed = aimed !== undefined && leaves.includes(aimed) ? aimed : pick(leaves);
          await shared.admin`delete from sessions where id = ${doomed}::uuid`;
          chats.splice(chats.indexOf(doomed), 1);
        }
      } else if (op < 60) {
        // A root chat becomes private, or shared again.
        const shown = roots.filter((id) => id !== large);
        const aimed = (await aim())?.root;
        await flip(aimed !== undefined && shown.includes(aimed) ? aimed : pick(shown));
      } else if (op < 64) {
        // A root chat made private (or shared) and back before its move
        // runs, behind another root's change, with a call of it recorded
        // and folded meanwhile.
        const shown = roots.filter((id) => id !== large);
        const target = pick(shown);
        await undo(
          target,
          pick(roots.filter((id) => id !== target)),
          Math.floor(instant() / MINUTE) * MINUTE,
        );
      } else if (op < 70) {
        const aimed = (await aim())?.root;
        await shared.admin`update sessions set channel_id = ${pick([...projects, null])}::uuid
          where id = ${aimed ?? pick(roots)}::uuid`;
      } else if (op < 75) {
        // A chat's agent is set once: a root chat without one gets one.
        const aimed = (await aim())?.root;
        await shared.admin`update sessions set agent_id = ${pick(agents)}::uuid
          where id = ${aimed ?? pick(roots)}::uuid and agent_id is null`;
      } else if (op < 90) {
        for (let k = 1 + rand(3); k > 0; k--) await maintainOnce(pick([2, 7, 40, 5_000]), fold);
      } else if (op < 93) {
        // The day rollups and the levels emptied and backfilled again, as
        // at a rollout.
        await forgetDayRollups(accountId);
        await shared.admin`delete from opengeni_private.insights_usage_chat_dims where account_id = ${accountId}::uuid`;
        await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
          set ready = false, backfilled_from = null, level_hours = null
          where account_id = ${accountId}::uuid`;
      } else if (op < 96 && !levels) {
        await fold.unsafe(`set opengeni.insights_usage_level_hours = '1'`);
        levels = true;
      }
      if (step === steps / 2) await checkpoint(step);
    }
    await checkpoint(steps);
    // Two shared chats of one attribute set with calls of one day, provider
    // and model, the later one recorded last; then that chat is made
    // private. Viewers who no longer see it read the other call's time, not
    // an earlier one (its rows lost their recording time).
    const twins = [await chat(grant), await chat(grant)];
    const probeAt = Math.floor((now.getTime() - 2 * DAY) / DAY) * DAY + 5 * HOUR;
    for (const [i, sessionId] of twins.entries()) {
      const at = new Date(probeAt + i * MINUTE);
      const one = await call(grant, { sessionId, at, provider: "openai", model: "m-probe" });
      made.push(one.id);
      const [stamp] = await shared.admin<{ at: Date }[]>`
        select recorded_at as at from model_call_facts where id = ${one.id}::uuid`;
      ever.push({ at: at.getTime(), recorded: stamp!.at.getTime() });
      await debit(grant, { of: one, at, micros: 11, sessionId });
    }
    await foldAll();
    await transitionSessionVisibility(client.db, {
      workspaceId,
      sessionId: twins[1]!,
      actorSubjectId: subjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: `fuzz-probe-${twins[1]}`,
    });
    lowered = true;
    await foldAll();
    const probeWindow = {
      range: "custom" as const,
      from: new Date(probeAt - 3 * HOUR).toISOString(),
      to: new Date(now.getTime()).toISOString(),
    };
    await checkpoint(steps + 1, [{ range: "30d" }, probeWindow]);
    // Two pairs on recent days, the later pair's call past its edge the
    // latest recording: the owner reads windows ending at that edge, and
    // starting at the other pair's.
    const startEdge = await edgePair(
      "start",
      twins[0]!,
      Math.floor((now.getTime() - 4 * DAY) / DAY) * DAY,
    );
    const endEdge = await edgePair(
      "end",
      twins[0]!,
      Math.floor((now.getTime() - 3 * DAY) / DAY) * DAY,
    );
    await foldAll();
    const custom = (from: number, to: number) => ({
      range: "custom" as const,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    });
    await checkpoint(
      steps + 2,
      [custom(endEdge - 20 * DAY, endEdge), custom(startEdge, endEdge)],
      false,
    );
    // The first twin made private and shared again before its move runs,
    // behind the second twin's change, with a call of it recorded last and
    // folded meanwhile.
    await undo(twins[0]!, twins[1]!, Math.floor((now.getTime() - 5 * DAY) / MINUTE) * MINUTE);
    await foldAll();
    await checkpoint(steps + 3, [{ range: "30d" }], false);
    await foldAll();
    await checkpoint(steps + 4);
  } finally {
    if (zone !== "UTC") {
      await shared.admin.unsafe(
        `alter role "${appRole}" in database "${database!.name}" reset timezone`,
      );
      await reader.close();
    }
    await fold.unsafe("reset timezone");
    await fold.unsafe("reset opengeni.insights_usage_level_hours");
    fold.release();
  }
  return reads;
}

// Spend's day, hour and month boundaries are UTC ones. A calendar interval
// added to a timestamptz counts in the session's TimeZone: on a session in
// America/New_York, a UTC day plus interval '1 day' across a DST change
// ends an hour off midnight, and a UTC month start plus interval '1 month'
// lands days early (1 March 00:00 UTC is 28 February locally). Read,
// folded and backfilled on such sessions, across the US spring (8 March
// 2026) and autumn (1 November 2026) changes and month edges, Spend still
// reads exactly as per chat, from the levels and from 1977's day rollups.
test("Spend reads exactly as per chat on a session outside UTC across DST changes and month edges", async () => {
  const zone = "America/New_York";
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateChat = await chat(grant, { private: true });
  const other = await chat(grant);
  const chats = [root, child, privateChat, other];
  const utc = (value: string) => new Date(value);
  // Days left empty: after the spring window's end (so its last day is read
  // whole), and in May between the month-edge window's end and 31 May.
  const empty = new Set(["2026-03-09"]);
  for (let day = 20; day <= 30; day++) empty.add(`2026-05-${day}`);
  const times: Date[] = [];
  for (
    let at = utc("2026-01-03T03:13:00Z").getTime();
    at < utc("2026-11-29T00:00:00Z").getTime();
  ) {
    if (!empty.has(new Date(at).toISOString().slice(0, 10))) times.push(new Date(at));
    at += 4 * DAY + 5 * HOUR;
  }
  for (const at of [
    "2026-02-28T23:30:00Z",
    "2026-03-01T00:30:00Z",
    "2026-03-07T23:10:00Z",
    "2026-03-08T00:20:00Z",
    "2026-03-08T12:00:00Z",
    "2026-03-08T23:10:00Z",
    "2026-03-31T23:10:00Z",
    "2026-04-01T00:10:00Z",
    "2026-05-19T22:00:00Z",
    "2026-05-31T23:00:00Z",
    "2026-10-31T23:10:00Z",
    "2026-11-01T05:30:00Z",
    "2026-11-01T23:10:00Z",
    "2026-11-02T00:40:00Z",
    "2026-11-02T10:00:00Z",
  ]) {
    times.push(utc(at));
  }
  // Recorded oldest first, as calls are.
  times.sort((x, y) => x.getTime() - y.getTime());
  let n = 0;
  for (const at of times) {
    n += 1;
    const sessionId = chats[n % chats.length]!;
    const made = await call(grant, {
      sessionId,
      at,
      provider: n % 5 === 0 ? "anthropic" : "openai",
      model: `m-${n % 3}`,
    });
    await debit(grant, { of: made, at, micros: 100 + n, sessionId });
  }

  // The worker's maintenance, on an owner session in that zone.
  const zoned = await owner.reserve();
  const [database] = await shared.admin<{ name: string }[]>`select current_database() as name`;
  const appRole = decodeURIComponent(new URL(shared.appUrl).username);
  let reader: ReturnType<typeof createDb> | undefined;
  try {
    await zoned.unsafe(`set timezone to '${zone}'`);
    for (let calls = 0; (await maintainOnce(5_000, zoned)) > 0; calls++) {
      if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
    }
    await expectRollupsExact(accountId, [workspaceId]);
    expect(await dayReader(accountId, workspaceId)).toBe(2);

    // Spend's reads, on app sessions in that zone.
    await shared.admin.unsafe(
      `alter role "${appRole}" in database "${database!.name}" set timezone to '${zone}'`,
    );
    reader = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
    const probe = postgres(shared.appUrl, { max: 1, onnotice: () => {} });
    const [setting] = await probe<{ zone: string }[]>`select current_setting('TimeZone') as zone`;
    await probe.end();
    expect(setting!.zone).toBe(zone);

    const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
    const now = new Date();
    const windows: Record<string, Record<string, string>> = {
      // Ends on the spring change's UTC day, at its latest call.
      springEnd: { range: "custom", from: "2026-02-15T05:00Z", to: "2026-03-08T23:30Z" },
      // Starts mid-day on it, ends mid-April.
      springStart: { range: "custom", from: "2026-03-08T12:30Z", to: "2026-04-20T06:00Z" },
      autumnEnd: { range: "custom", from: "2026-10-10T07:00Z", to: "2026-11-01T23:30Z" },
      autumnStart: { range: "custom", from: "2026-11-01T12:30Z", to: "2026-11-25T09:00Z" },
      // Across the end of March, ending in May with nothing after it but
      // a call on 31 May.
      monthEdge: { range: "custom", from: "2026-03-31T22:00Z", to: "2026-05-20T04:00Z" },
      months: { range: "custom", from: "2026-01-01", to: "2026-11-30" },
    };
    const read = async () => {
      const responses: Record<string, unknown> = {};
      for (const subject of [subjectId, stranger]) {
        for (const [name, window] of Object.entries(windows)) {
          const queries: Record<string, Record<string, unknown>> = {
            model: { groupBy: "model" },
            person: { groupBy: "person" },
            project: { groupBy: "project" },
            rootSession: { groupBy: "rootSession" },
            filtered: { groupBy: "model", rootSessionId: [root] },
          };
          for (const [label, query] of Object.entries(queries)) {
            responses[`${subject}/${name}/${label}`] = await withSessionRlsActorContext(
              { subjectId: subject },
              () =>
                readInsightsUsage(reader!.db, {
                  accountId,
                  workspaceId,
                  detailsWorkspaceIds: [workspaceId],
                  now,
                  query: InsightsUsageQuery.parse({ ...window, ...query, seriesGroups: true }),
                }),
            );
          }
        }
      }
      return responses;
    };
    const rawRead = async () => {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
        where account_id = ${accountId}::uuid`;
      const raw = await read();
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
        where account_id = ${accountId}::uuid`;
      return raw;
    };
    const raw = await rawRead();
    const owned = raw[`${subjectId}/springEnd/model`] as {
      totals: { calls: number; chargedMicros: number };
      series: Array<{ start: string }>;
    };
    expect(owned.totals.calls).toBeGreaterThan(5);
    // The day buckets start at UTC midnights.
    const series = (raw[`${subjectId}/months/model`] as { series: Array<{ start: string }> })
      .series;
    expect(series.length).toBe(334);
    for (const point of series) expect(new Date(point.start).getTime() % DAY).toBe(0);
    // From the levels.
    expect(await read()).toEqual(raw);
    // From 1977's day rollups, as while a scope's levels are backfilled.
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set levels_ready = false
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    expect(await read()).toEqual(raw);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set levels_ready = true
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(await dayReader(accountId, workspaceId)).toBe(2);
  } finally {
    await shared.admin.unsafe(
      `alter role "${appRole}" in database "${database!.name}" reset timezone`,
    );
    await reader?.close();
    await zoned.unsafe("reset timezone");
    zoned.release();
  }
}, 600_000);

// A fold pass holds the ledger and the calls against a TRUNCATE until it
// commits, so one never lands between the fold's reads and writes.
test("a fold pass keeps a TRUNCATE of the ledger out until it commits", async () => {
  await maintain();
  const grant = await workspace();
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  await debit(grant, { at, micros: 9, sessionId });
  await owner.begin(async (tx) => {
    const [row] = await tx<{ units: number }[]>`
      select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false) as units`;
    expect(row!.units).toBeGreaterThan(0);
    // What a TRUNCATE needs, without truncating anything.
    await expect(
      shared.admin.begin(async (other) => {
        await other`lock table credit_ledger_entries in access exclusive mode nowait`;
      }),
    ).rejects.toThrow(/could not obtain lock/);
  });
  await expectRollupsExact(grant.accountId, [grant.workspaceId]);
}, 300_000);

// The control worker runs the definer as the runtime role once a release
// grants it; until then it finds it unavailable and does nothing.
test("the worker's maintenance folds through the runtime role once granted", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const made = await call(grant, { sessionId, at });
  await debit(grant, { of: made, at, micros: 21, sessionId });
  expect(await insightsUsageChargeRollupMaintenanceAvailable(client.db)).toBe(false);
  await shared.admin.unsafe(`grant execute on function ${MAINTAIN} to opengeni_app`);
  try {
    expect(await insightsUsageChargeRollupMaintenanceAvailable(client.db)).toBe(true);
    const result = await maintainInsightsUsageChargeRollups(client.db, { budgetMs: 10_000 });
    expect(result.units).toBeGreaterThan(0);
    expect(await queued(accountId)).toBe(0);
    expect(await maintainInsightsUsageChargeRollups(client.db)).toEqual({ calls: 2, units: 0 });
  } finally {
    await shared.admin.unsafe(`revoke execute on function ${MAINTAIN} from opengeni_app`);
  }
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

test("recent calls filtered on call columns list exactly the calls the filter accepts", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateRoot = await chat(grant, { private: true });
  const other = await chat(grant);
  const tasks = [await schedule(grant, root), await schedule(grant, other)];
  const now = new Date();
  const calls: Call[] = [];
  const chats = [root, child, privateRoot, other];
  const models = [
    ["openai", "m-a"],
    ["openai", "m-b"],
    ["anthropic", "m-a"],
    ["openrouter", "meta/llama"],
  ] as const;
  for (let n = 1; n <= 48; n += 1) {
    // Every tenth call is a subscription's (billed externally, like own keys).
    const [provider, model] =
      n % 10 === 0 ? (["codex-subscription", "gpt-sub"] as const) : models[n % 4]!;
    const made = await call(grant, {
      sessionId: chats[Math.floor(n / 4) % 4]!,
      at: new Date(now.getTime() - n * 37 * MINUTE),
      provider,
      model,
      billing: n % 5 === 0 ? "external" : "opengeni_credits",
      scheduleId: n % 3 === 0 ? tasks[n % 2]! : n % 7 === 0 ? crypto.randomUUID() : null,
    });
    await debit(grant, { of: made, at: made.at, micros: n, sessionId: made.sessionId });
    calls.push(made);
  }
  const byId = new Map(calls.map((made) => [made.id, made]));
  const rootOf = new Map([
    [root, root],
    [child, root],
    [privateRoot, privateRoot],
    [other, other],
  ]);
  const read = async (subject: string, filter: Record<string, string[]>) =>
    await withSessionRlsActorContext({ subjectId: subject }, () =>
      readInsightsCalls(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now,
        query: InsightsCallsQuery.parse({ range: "week", limit: 100, ...filter }),
      }),
    );
  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const upper = (id: string) => id.toUpperCase();
  const filters: Array<Record<string, string[]>> = [
    { provider: ["openai"] },
    { provider: ["anthropic", "openrouter"] },
    { model: ["openai/m-a"] },
    { model: ["openrouter/meta/llama", "anthropic/m-a"] },
    { model: ["openai/nothing"] },
    { payer: ["opengeni_credits"] },
    { payer: ["own_key"] },
    { payer: ["subscription"] },
    { payer: ["subscription", "own_key"] },
    { payer: ["opengeni_credits", "subscription"] },
    { scheduleId: [tasks[0]!] },
    { scheduleId: [tasks[0]!, tasks[1]!] },
    { scheduleId: [upper(tasks[0]!)] },
    { rootSessionId: [root] },
    { rootSessionId: [privateRoot] },
    { rootSessionId: [root, other] },
    { rootSessionId: [child] },
    { rootSessionId: [upper(root)] },
    { rootSessionId: [root], model: ["openai/m-b"], payer: ["opengeni_credits"] },
    { provider: ["openai"], scheduleId: [tasks[1]!] },
  ];
  for (const subject of [subjectId, stranger]) {
    const all = (await read(subject, {})).calls;
    expect(all.length).toBeGreaterThan(20);
    // The stranger sees no call of the private chat.
    expect(all.some((listed) => byId.get(listed.id)!.sessionId === privateRoot)).toBe(
      subject === subjectId,
    );
    let matching = 0;
    for (const filter of filters) {
      // insights_usage_filter's rule: every filtered field holds one of the values.
      const accepted = all.filter((listed) => {
        const made = byId.get(listed.id)!;
        const knownSchedule = tasks.includes(made.scheduleId ?? "") ? made.scheduleId : null;
        const fields: Record<string, string | null> = {
          provider: listed.provider,
          model: `${listed.provider}/${listed.model}`,
          payer: listed.payer,
          scheduleId: knownSchedule,
          rootSessionId: rootOf.get(made.sessionId)!,
        };
        return Object.entries(filter).every(([key, values]) => values.includes(fields[key] ?? ""));
      });
      if (accepted.length > 0) matching += 1;
      const filtered = (await read(subject, filter)).calls;
      expect({ filter, ids: filtered.map((listed) => listed.id) }).toEqual({
        filter,
        ids: accepted.map((listed) => listed.id),
      });
    }
    // Most filters match some calls, so the comparison is not vacuous.
    expect(matching).toBeGreaterThanOrEqual(10);
  }
}, 300_000);

// A TRUNCATE of the calls changes every debit's attribution without queueing
// it, so every scope is backfilled again (and read from the debits until
// then); one of the ledger leaves no charge. Last: it empties shared tables.
test("truncating the calls or the ledger keeps the totals exact", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const made = await call(grant, { sessionId, at, model: "m-truncated" });
  await debit(grant, { of: made, at, micros: 17, sessionId });
  await expectRollupsExact(accountId, [workspaceId]);
  await shared.admin`truncate model_call_facts cascade`;
  const [cleared] = await shared.admin<{ ready: number }[]>`
    select count(*)::int as ready from opengeni_private.insights_usage_charge_rollup_scopes where ready`;
  expect(cleared!.ready).toBe(0);
  const [attributes] = await shared.admin<{ rows: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_chat_dims)
      + (select count(*)::int from opengeni_private.insights_usage_dims)
      + (select count(*)::int from opengeni_private.insights_usage_day_rollups) as rows`;
  expect(attributes!.rows).toBe(0);
  // Not ready, so the rollups are not read until the backfill is done.
  await maintain();
  await expectRollupsExact(accountId, [workspaceId, null]);
  const [refilled] = await shared.admin<{ waiting: number }[]>`
    select count(*)::int as waiting from opengeni_private.insights_usage_charge_rollup_scopes where not ready`;
  expect(refilled!.waiting).toBe(0);
  const [unmatched] = await shared.admin<{ model: string | null; charged: string }[]>`
    select model, charged_micros::text as charged from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  expect(unmatched).toEqual({ model: null, charged: "17" });

  await debit(grant, { of: made, at, micros: 4, sessionId });
  await shared.admin`truncate credit_ledger_entries cascade`;
  const [empty] = await shared.admin<{ rows: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_charge_rollups)
      + (select count(*)::int from opengeni_private.insights_usage_charge_pending) as rows`;
  expect(empty!.rows).toBe(0);
  await debit(grant, { at, micros: 6, sessionId });
  await expectRollupsExact(accountId, [workspaceId, null]);
}, 300_000);

// A root chat's change moves its whole tree of chats in the day rollups. A
// fold moves at most its batch of chats, so a large tree moves over several
// bounded folds and Spend reads exactly meanwhile. (Before, one fold moved
// the whole tree: a big enough tree failed every pass at the statement
// timeout and held up every other scope's folds.)
test("a root's tree moves per attribute set in one bounded fold and reads exactly meanwhile", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const tree = [root];
  for (let i = 0; i < 63; i++) tree.push(await chat(grant, { parentSessionId: root }));
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  for (const sessionId of tree) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 13, sessionId });
  }
  await maintain();
  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Bounded moves" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
  const groups = async () => {
    const response = (await withSessionRlsActorContext({ subjectId }, () =>
      readInsightsUsage(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now: new Date(),
        query: InsightsUsageQuery.parse({ range: "30d", groupBy: "project" }),
      }),
    )) as unknown as { groups: Array<{ key: string; measures: { chargedMicros: number } }> };
    return response.groups.map((group) => [group.key, group.measures.chargedMicros]);
  };
  const expected = [[`item:${project.id}`, 64 * 13]];
  expect(await groups()).toEqual(expected);
  const queuedChanges = async () =>
    (
      await shared.admin<{ rows: number }[]>`
        select count(*)::int as rows from opengeni_private.insights_usage_attr_changes
        where account_id = ${accountId}::uuid`
    )[0]!.rows;
  let folds = 0;
  while ((await queuedChanges()) > 0) {
    if (++folds > 20) throw new Error("the tree did not finish moving");
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(3, false)`;
    expect(await groups()).toEqual(expected);
  }
  // A large root's tree moves per attribute set, not chat by chat: 64 chats
  // move in one fold of three queue rows (1977 moved three chats per fold).
  expect(folds).toBe(1);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

/** A scope's day level state (1999): readiness, levels and their rows. */
async function levelState(accountId: string, workspaceId: string) {
  const [row] = await shared.admin<
    {
      ready: boolean;
      levels: boolean;
      levelsReady: boolean;
      axis: number;
      ranks: number;
      roots: number;
      trees: number;
      classified: number;
    }[]
  >`
    select s.ready, s.levels, s.levels_ready as "levelsReady",
      (select count(*)::int from opengeni_private.insights_usage_axis_rollups r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as axis,
      (select count(*)::int from opengeni_private.insights_usage_root_ranks r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as ranks,
      (select count(*)::int from opengeni_private.insights_usage_root_rollups r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as roots,
      (select count(*)::int from opengeni_private.insights_usage_root_trees r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as trees,
      (select count(*)::int from opengeni_private.insights_usage_dims d
        where d.account_id = s.account_id and d.workspace_id = s.workspace_id and d.class_id is not null) as classified
    from opengeni_private.insights_usage_day_rollup_scopes s
    where s.account_id = ${accountId}::uuid and s.workspace_id = ${workspaceId}::uuid`;
  return row!;
}

/**
 * How Spend's current reader takes a workspace's day buckets (1999): 0 per
 * chat, 1 from the day rollups, 2 from the levels.
 */
async function dayReader(accountId: string, workspaceId: string): Promise<number> {
  const [row] = await owner.begin(async (tx) => {
    await tx`select set_config('opengeni.insights_usage_day_protocol', '2', true)`;
    return tx<{ reader: number }[]>`
      select opengeni_insights_internal.insights_usage_day_reader(${accountId}::uuid, ${workspaceId}::uuid)::int as reader`;
  });
  return row!.reader;
}

// Most workspaces are small: their day rollups read in well under a second,
// and the levels above them would cost more than their ledger. So a small
// workspace keeps none (1999): Spend reads its day rollups as 1977 does,
// and by root chat per chat, exactly. One that grows large gets the levels
// at its next fold that adds calls and stays ready: while its levels alone
// are backfilled it reads its day rollups (and by root chat per chat), not
// per chat, exactly; once they are whole it reads them, exactly.
test("a small workspace keeps no levels and reads exactly; once large it gets them", async () => {
  await maintain();
  // The production threshold, on this connection only.
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  try {
    const grant = await workspace();
    const { accountId, workspaceId, subjectId } = grant;
    const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 64; i++) tree.push(await chat(grant, { parentSessionId: root }));
    const privateChat = await chat(grant, { private: true });
    const loose = await chat(grant);
    const task = await schedule(grant, loose);
    const now = new Date();
    const start = Math.floor((now.getTime() - 40 * DAY) / DAY) * DAY;
    const rand = lcg(1_987);
    const chats = [...tree, privateChat, loose, loose, privateChat];
    for (let i = 0; i < 160; i++) {
      // Every chat of the tree has usage, so its tree is recorded whole.
      const sessionId = i < tree.length ? tree[i]! : chats[rand(chats.length)]!;
      const at = new Date(
        Math.min(start + rand(40 * 24) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE),
      );
      const made = await call(grant, {
        sessionId,
        at,
        model: `m-${rand(3)}`,
        billing: rand(6) === 0 ? "external" : "opengeni_credits",
        scheduleId: rand(4) === 0 ? task : null,
      });
      if (made.billing === "opengeni_credits") {
        await debit(grant, { of: made, at, micros: 10 + rand(1_000), sessionId });
      }
    }
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    expect(await levelState(accountId, workspaceId)).toEqual({
      ready: true,
      levels: false,
      levelsReady: false,
      axis: 0,
      ranks: 0,
      roots: 0,
      trees: 0,
      classified: 0,
    });
    // Nothing queued: the suite's own folds leave it as it is.
    await expectRollupsExact(accountId, [workspaceId]);
    expect((await levelState(accountId, workspaceId)).levels).toBe(false);

    const read = async () => {
      const responses: Record<string, unknown> = {};
      for (const subject of [subjectId, stranger]) {
        for (const range of ["30d", "90d"]) {
          for (const [index, query] of [
            { groupBy: "model" },
            { groupBy: "project" },
            { groupBy: "person" },
            { groupBy: "rootSession" },
            { groupBy: "rootSession", payer: ["opengeni_credits"] },
            { groupBy: "model", rootSessionId: [root] },
            { groupBy: "schedule", model: ["openai/m-1"] },
          ].entries()) {
            responses[`${subject}/${range}/${index}`] = await withSessionRlsActorContext(
              { subjectId: subject },
              () =>
                readInsightsUsage(client.db, {
                  accountId,
                  workspaceId,
                  detailsWorkspaceIds: [workspaceId],
                  now,
                  query: InsightsUsageQuery.parse({ range, seriesGroups: true, ...query }),
                }),
            );
          }
        }
      }
      return responses;
    };
    // What the debits say: read with no scope ready, then restore.
    const rawRead = async () => {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
        where account_id = ${accountId}::uuid`;
      const raw = await read();
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
        where account_id = ${accountId}::uuid`;
      return raw;
    };
    const before = await read();
    expect(before).toEqual(await rawRead());
    expect(await dayReader(accountId, workspaceId)).toBe(1);

    // Large now (the suite's threshold): its next fold that adds calls gives
    // it the levels and its large tree, and it stays ready.
    const made = await call(grant, { sessionId: loose, at: new Date(now.getTime() - 2 * HOUR) });
    await debit(grant, { of: made, at: made.at, micros: 77, sessionId: loose });
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    expect(await levelState(accountId, workspaceId)).toMatchObject({
      ready: true,
      levels: true,
      levelsReady: false,
    });
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    const crossed = await read();
    expect(crossed).not.toEqual(before);
    expect(crossed).toEqual(await rawRead());
    // Partly built levels (a few small steps of the levels alone, and a call
    // folded meanwhile) are not read: the day rollups are, exactly.
    for (let step = 0; step < 3; step++) {
      await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(2, true)`;
    }
    const late = await call(grant, { sessionId: loose, at: new Date(now.getTime() - 3 * HOUR) });
    await debit(grant, { of: late, at: late.at, micros: 5, sessionId: loose });
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    const building = await levelState(accountId, workspaceId);
    expect(building).toMatchObject({ ready: true, levels: true, levelsReady: false });
    expect(building.axis).toBeGreaterThan(0);
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    const partly = await read();
    expect(partly).not.toEqual(crossed);
    expect(partly).toEqual(await rawRead());
    await maintain();
    const grown = await levelState(accountId, workspaceId);
    expect(grown).toMatchObject({ ready: true, levels: true, levelsReady: true, trees: 1 });
    expect(Math.min(grown.axis, grown.ranks, grown.roots, grown.classified)).toBeGreaterThan(0);
    expect(await dayReader(accountId, workspaceId)).toBe(2);
    await expectRollupsExact(accountId, [workspaceId]);
    const after = await read();
    expect(after).toEqual(partly);
    expect(after).toEqual(await rawRead());
  } finally {
    await small.end();
  }
}, 600_000);

// 1999 empties the day rollups and every scope is backfilled again. A
// previous release's fold that was already running when 1999 committed
// carries on with 1977's bodies, which write the day rollups alone. The
// backfill compares each level with its own rows, so the levels still end
// exact.
test("a backfill makes whole the levels a previous release's fold did not write", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const first = await chat(grant);
  const second = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 3 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  for (const sessionId of [first, second]) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 30, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  // As 1999 leaves a scope: not ready, backfilled again from the start.
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set ready = false, backfilled_from = null
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  // A late call, whose queued delta the previous release's fold adds to the
  // day rollups alone.
  await call(grant, { sessionId: second, at: new Date(at.getTime() + HOUR), model: "m-late" });
  const [result] = await owner<{ applied: number }[]>`
    with taken as (
      delete from opengeni_private.insights_usage_call_deltas
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
      returning *
    ), deltas as (
      select row(t.account_id, t.workspace_id, date_trunc('day', t.hour at time zone 'UTC') at time zone 'UTC',
        c.dim_id, t.provider, t.model, t.payer, t.scheduled_task_id, t.recorded_at, t.calls, t."tokenKnownCalls",
        t."cacheKnownCalls", t."cacheWriteKnownCalls", t."listClassKnownCalls", t."uncachedInput", t."cacheRead",
        t."cacheWrite", t.output, t.reasoning, t."listMicros", t."pricedCalls", t."listApproxCalls",
        t."listUncachedInput", t."listCacheRead", t."listCacheWrite", t."listOutput", 0::bigint, 0::bigint
      )::opengeni_private.insights_usage_day_rollups as delta
      from taken t join opengeni_private.insights_usage_chat_dims c on c.account_id = t.account_id
        and c.workspace_id = t.workspace_id and c.session_id = t.session_id
    )
    select (select count(*)::int from deltas) as applied,
      opengeni_insights_internal.insights_usage_day_apply(array(select delta from deltas))`;
  expect(result!.applied).toBe(1);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// At the release that grants the folds, a workspace's queued calls can fold
// before its backfill starts: the folds make its chat sets while it is not
// ready, and its backfill then turns its levels on. Its large trees are
// marked and built then, though no chat set is new.
test("a backfill that turns the levels on marks the large trees among existing chat sets", async () => {
  await maintain();
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  try {
    const grant = await workspace();
    const { accountId, workspaceId } = grant;
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 64; i++) tree.push(await chat(grant, { parentSessionId: root }));
    const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
    for (const sessionId of tree) {
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros: 5, sessionId });
    }
    // Folded below the threshold: chat sets, no levels, no marked trees.
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    const trees = async () => [
      ...(await shared.admin<{ root: string; built: boolean }[]>`
        select root_session_id as root, built from opengeni_private.insights_usage_root_trees
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`),
    ];
    expect(await trees()).toEqual([]);
    // As the release leaves it: not ready, its chat sets kept.
    await forgetDayRollups(accountId);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null, levels = false, levels_ready = false, levels_from = null,
        level_hours = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await maintain();
    expect(await levelState(accountId, workspaceId)).toMatchObject({ levels: true });
    expect(await trees()).toEqual([{ root, built: true }]);
    await expectRollupsExact(accountId, [workspaceId]);
  } finally {
    await small.end();
  }
}, 300_000);

// The trees marked when a scope's levels turn on (a backfill's first step,
// or a fold that crosses the threshold) can hold a workspace's whole
// history. Their backfill builds them a step's days at a time, bounded as
// its other levels are (by max_rows), and Spend reads them per chat until
// they are built: exact at every step. Built in one step, a busy
// workspace's trees outgrew a step's time and array limits.
test("the levels build large trees a step's days at a time and read exactly meanwhile", async () => {
  await maintain();
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  try {
    const grant = await workspace();
    const { accountId, workspaceId, subjectId } = grant;
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 64; i++) tree.push(await chat(grant, { parentSessionId: root }));
    const loose = await chat(grant);
    const now = new Date();
    const start = Math.floor((now.getTime() - 14 * DAY) / DAY) * DAY;
    // Every chat of the tree has calls, on 12 days.
    for (const [i, sessionId] of [...tree, loose, loose].entries()) {
      const at = new Date(start + (i % 12) * DAY + (1 + (i % 20)) * HOUR);
      const made = await call(grant, { sessionId, at, model: `m-${i % 3}` });
      await debit(grant, { of: made, at, micros: 10 + i, sessionId });
    }
    // Folded below the threshold: no levels, no trees.
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    expect((await levelState(accountId, workspaceId)).trees).toBe(0);
    const tracked = async () =>
      (
        await shared.admin<{ built: boolean; held: boolean }[]>`
          select t.built, to_jsonb(t) ->> 'held_from' is not null as held
          from opengeni_private.insights_usage_root_trees t
          where t.account_id = ${accountId}::uuid and t.workspace_id = ${workspaceId}::uuid
            and t.root_session_id = ${root}::uuid`
      )[0];
    const read = async () => {
      const responses: Record<string, unknown> = {};
      for (const [index, query] of [
        { groupBy: "model" },
        { groupBy: "rootSession" },
        { groupBy: "model", rootSessionId: [root] },
        { groupBy: "project", rootSessionId: [root] },
      ].entries()) {
        responses[index] = await withSessionRlsActorContext({ subjectId }, () =>
          readInsightsUsage(client.db, {
            accountId,
            workspaceId,
            detailsWorkspaceIds: [workspaceId],
            now,
            query: InsightsUsageQuery.parse({ range: "30d", seriesGroups: true, ...query }),
          }),
        );
      }
      return responses;
    };
    const rawRead = async () => {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
        where account_id = ${accountId}::uuid`;
      const raw = await read();
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
        where account_id = ${accountId}::uuid`;
      return raw;
    };
    // Steps of a few hourly rows (a day or two) until the tree is built;
    // after each, the tree's root rollups are exact from the days built,
    // and Spend reads exactly.
    const build = async () => {
      let steps = 0;
      for (; (await tracked())?.built !== true; steps++) {
        if (steps > 100) throw new Error("the tree was not built");
        await maintainOnce(4);
        if (steps === 0) expect(await tracked()).toEqual({ built: false, held: true });
        // The other levels are whole once the backfill ends.
        expect(
          (await levelDifference(accountId, workspaceId)).filter(
            (row) => row.level === "root" || row.level === "tree",
          ),
        ).toEqual([]);
        expect(await read()).toEqual(await rawRead());
      }
      return steps;
    };

    // A backfill's first step turns the levels on (as at the release that
    // grants the folds).
    await forgetDayRollups(accountId);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null, levels = false, levels_ready = false, levels_from = null,
        level_hours = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(await build()).toBeGreaterThan(3);
    await expectRollupsExact(accountId, [workspaceId]);
    expect(await tracked()).toEqual({ built: true, held: false });

    // A fold that crosses the threshold turns them on: below it again
    // first, then a fold with a call at the suite's threshold.
    await forgetDayRollups(accountId);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set levels = false, levels_ready = false, levels_from = null, level_hours = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    expect(await levelState(accountId, workspaceId)).toMatchObject({ ready: true, levels: false });
    const made = await call(grant, { sessionId: tree[3]!, at: new Date(now.getTime() - 2 * HOUR) });
    await debit(grant, { of: made, at: made.at, micros: 7, sessionId: tree[3]! });
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    expect(await levelState(accountId, workspaceId)).toMatchObject({
      levels: true,
      levelsReady: false,
    });
    expect(await tracked()).toEqual({ built: false, held: true });
    // A call folded mid-build reaches the days built (and Spend) exactly.
    const late = await call(grant, { sessionId: tree[7]!, at: new Date(now.getTime() - 3 * HOUR) });
    await debit(grant, { of: late, at: late.at, micros: 9, sessionId: tree[7]! });
    expect(await build()).toBeGreaterThan(3);
    await expectRollupsExact(accountId, [workspaceId]);
    expect(await dayReader(accountId, workspaceId)).toBe(2);
    expect(await read()).toEqual(await rawRead());
  } finally {
    await small.end();
  }
}, 600_000);

// "Data through" is the latest recording time of the calls a viewer sees as
// items. A move never lowers a row's recording time (as 1977 and a delete
// do not), so once a chat is made private, or a tree whose root was, a
// viewer who no longer sees it reads a time no earlier than the per-chat
// read's and no later than the latest call recorded. Reset to their day's
// start, the rows it left showed an earlier time than the per-chat read
// when they kept other calls.
test("data through stays between the per-chat read and the latest call once a chat is made private", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const shown = await chat(grant);
  const root = await chat(grant);
  const children = [
    await chat(grant, { parentSessionId: root }),
    await chat(grant, { parentSessionId: root }),
  ];
  const hiding = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / DAY) * DAY + 3 * HOUR);
  // Recorded in this order, so the chat made private holds the latest call,
  // and the second latest is in the same rows.
  for (const sessionId of [shown, root, ...children, hiding]) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 10, sessionId });
  }
  await maintain();
  const read = async () =>
    (
      (await withSessionRlsActorContext({ subjectId: stranger }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now: new Date(),
          query: InsightsUsageQuery.parse({ range: "30d", groupBy: "model" }),
        }),
      )) as { dataThrough: string | null }
    ).dataThrough;
  const through = async () => {
    const rolled = await read();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw = await read();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return { rolled: new Date(rolled!).getTime(), raw: new Date(raw!).getTime() };
  };
  const recorded = async (sessionId: string) =>
    (
      await shared.admin<{ at: Date }[]>`
        select max(recorded_at) as at from opengeni_private.insights_usage_hourly_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and session_id = ${sessionId}::uuid`
    )[0]!.at.getTime();
  const first = await through();
  expect(first.rolled).toBe(first.raw);
  expect(first.raw).toBe(await recorded(hiding));

  // A chat made private: the stranger no longer sees its call.
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: hiding,
    actorSubjectId: grant.subjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `charge-rollups-private-${hiding}`,
  });
  await maintain();
  const hidden = await through();
  expect(hidden.raw).toBe(await recorded(children[1]!));
  expect(hidden.rolled).toBeGreaterThanOrEqual(hidden.raw);
  expect(hidden.rolled).toBeLessThanOrEqual(await recorded(hiding));

  // A tree whose root is made private, with a call recorded while its chats
  // move one fold at a time.
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: root,
    actorSubjectId: grant.subjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `charge-rollups-private-${root}`,
  });
  const late = await call(grant, { sessionId: children[0]!, at: new Date(at.getTime() + HOUR) });
  await debit(grant, { of: late, at: late.at, micros: 10, sessionId: children[0]! });
  for (let folds = 0; (await queued(accountId)) > 0; folds++) {
    if (folds > 50) throw new Error("the tree did not finish moving");
    await maintainOnce(1);
  }
  const tree = await through();
  expect(tree.raw).toBe(await recorded(shown));
  expect(tree.rolled).toBeGreaterThanOrEqual(tree.raw);
  expect(tree.rolled).toBeLessThanOrEqual(await recorded(children[0]!));
  await expectRollupsExact(accountId, [workspaceId]);

  // A chat made private, a call recorded and folded while its move is
  // queued (behind another chat's), then shared again before the move
  // runs: the move finds nothing to move, and the call's recording time
  // was given at the fold, so "data through" is that call's. Withheld at
  // the fold for the move to add, it was lost and "data through" stayed
  // earlier than the per-chat read.
  const undone = await chat(grant);
  const early = await call(grant, { sessionId: undone, at });
  await debit(grant, { of: early, at, micros: 10, sessionId: undone });
  await maintain();
  const ahead = await chat(grant);
  const visibility = async (
    sessionId: string,
    target: "user_private" | "workspace_shared",
    epoch: number,
  ) =>
    transitionSessionVisibility(client.db, {
      workspaceId,
      sessionId,
      actorSubjectId: grant.subjectId,
      targetVisibility: target,
      expectedAuthorityEpoch: epoch,
      operationKey: `charge-rollups-${target}-${sessionId}-${epoch}`,
    });
  await visibility(ahead, "user_private", 1);
  await visibility(undone, "user_private", 1);
  const meanwhile = await call(grant, { sessionId: undone, at: new Date(at.getTime() + 2 * HOUR) });
  await debit(grant, { of: meanwhile, at: meanwhile.at, micros: 10, sessionId: undone });
  await maintainOnce(1);
  expect(await queued(accountId)).toBeGreaterThan(0);
  await visibility(undone, "workspace_shared", 2);
  await maintain();
  const undoneRead = await through();
  expect(undoneRead.raw).toBe(await recorded(undone));
  expect(undoneRead.rolled).toBe(undoneRead.raw);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A move resets the recording time of the rows its amounts leave, and the
// rows they reach take it: settled before the apply, so a row that is both
// (an axis row of a value the move keeps, such as the model) keeps the
// moved calls' time. Settled after it, that row fell back to its day's
// start and "data through" showed too early a time. A large tree's root
// moves its whole sets; a small one's chat moves alone.
test("data through stays the latest call's after a large tree or a chat moves to another project", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const before = await chat(grant);
  const root = await chat(grant);
  const tree = [root];
  for (let i = 0; i < 63; i++) tree.push(await chat(grant, { parentSessionId: root }));
  const single = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / DAY) * DAY + 3 * HOUR);
  // Recorded in this order: the tree's root holds the latest call.
  for (const sessionId of [before, single, ...tree.slice(1), root]) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 10, sessionId });
  }
  await maintain();
  expect(await dayReader(accountId, workspaceId)).toBe(2);
  const read = async (groupBy: string) =>
    (
      (await withSessionRlsActorContext({ subjectId }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now: new Date(),
          query: InsightsUsageQuery.parse({ range: "30d", groupBy }),
        }),
      )) as { dataThrough: string | null }
    ).dataThrough;
  const groupings = ["model", "provider", "person", "project", "agent", "schedule"];
  const through = async () => {
    const rolled: Record<string, number> = {};
    for (const groupBy of groupings) rolled[groupBy] = new Date((await read(groupBy))!).getTime();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw: Record<string, number> = {};
    for (const groupBy of groupings) raw[groupBy] = new Date((await read(groupBy))!).getTime();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return { rolled, raw };
  };
  const latest = async (sessionId: string) =>
    (
      await shared.admin<{ at: Date }[]>`
        select max(recorded_at) as at from opengeni_private.insights_usage_hourly_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and session_id = ${sessionId}::uuid`
    )[0]!.at.getTime();
  const first = await through();
  expect(first.rolled).toEqual(first.raw);
  expect(first.raw.model).toBe(await latest(root));

  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Moved tree" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
  await maintain();
  expect((await levelState(accountId, workspaceId)).trees).toBe(1);
  const moved = await through();
  expect(moved.rolled).toEqual(moved.raw);
  expect(moved.raw.model).toBe(await latest(root));

  // The newest call on a child: its set moves whole with the root's, and
  // the rows it reaches keep that call's time (its deltas are taken before
  // the settle resets the rows it leaves).
  const child = tree[5]!;
  const newest = await call(grant, { sessionId: child, at });
  await debit(grant, { of: newest, at, micros: 10, sessionId: child });
  await maintain();
  const again = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Moved tree again" }),
  );
  await shared.admin`update sessions set channel_id = ${again.id}::uuid where id = ${root}::uuid`;
  await maintain();
  const childMoved = await through();
  expect(childMoved.rolled).toEqual(childMoved.raw);
  expect(childMoved.raw.model).toBe(await latest(child));

  // A chat recorded later, alone in its tree, moves to the project too.
  const late = await call(grant, { sessionId: single, at });
  await debit(grant, { of: late, at, micros: 10, sessionId: single });
  await maintain();
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${single}::uuid`;
  await maintain();
  const alone = await through();
  expect(alone.rolled).toEqual(alone.raw);
  expect(alone.raw.model).toBe(await latest(single));
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// Spend's day reader (1977's, which every scope without the levels uses)
// reads the folded day rollups and the queues not folded yet in one
// snapshot, so a fold that commits during a read never drops what it
// moved. Its readers were VOLATILE, so the queues were read in a later
// snapshot than the rollups; a lock taken inside the queue read holds it at
// that point while a fold commits.
test("a read that overlaps a fold reads the rollups and the queues in one snapshot", async () => {
  await maintain();
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  const holder = await shared.admin.reserve();
  const inputs =
    "opengeni_insights_internal.insights_usage_day_inputs(uuid,uuid,timestamptz,timestamptz)";
  const [found] = await owner<{ definition: string }[]>`
    select pg_get_functiondef(${inputs}::regprocedure) as definition`;
  const definition = found!.definition;
  const key = 1_977_000 + Math.floor(Math.random() * 1_000_000);
  try {
    const grant = await workspace();
    const { accountId, workspaceId, subjectId } = grant;
    const sessionId = await chat(grant);
    const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
    const charge = async (micros: number) => {
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros, sessionId });
    };
    for (let i = 0; i < 5; i++) await charge(100);
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 1_000) throw new Error("maintenance did not finish");
    }
    for (let i = 0; i < 3; i++) await charge(1_000);
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    const now = new Date();
    const read = () =>
      withSessionRlsActorContext({ subjectId }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now,
          query: InsightsUsageQuery.parse({ range: "30d", groupBy: "model" }),
        }),
      ) as Promise<{ totals: { calls: number; chargedMicros: number } }>;
    const before = await read();
    expect(before.totals).toMatchObject({ calls: 8, chargedMicros: 3_500 });

    // The queue read waits on the holder's lock, after the read's snapshot.
    const held = definition.replace(
      /\n(\s*)BEGIN\n/,
      `\n$1BEGIN\n$1  PERFORM pg_advisory_lock_shared(${key}); PERFORM pg_advisory_unlock_shared(${key});\n`,
    );
    expect(held).not.toBe(definition);
    await owner.unsafe(held);
    await holder`select pg_advisory_lock(${key})`;
    const reading = read();
    for (let waits = 0; ; waits++) {
      const [lock] = await shared.admin<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_locks
        where locktype = 'advisory' and not granted and objid = ${key}`;
      if (lock!.waiting > 0) break;
      if (waits > 200) throw new Error("the read never reached the queue read");
      await Bun.sleep(50);
    }
    await small`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    expect(await queued(accountId)).toBe(0);
    await holder`select pg_advisory_unlock(${key})`;
    const during = await reading;
    expect(during.totals).toMatchObject({ calls: 8, chargedMicros: 3_500 });
    expect(during).toEqual(before);
    await owner.unsafe(definition);
    expect(await read()).toEqual(before);
    await expectRollupsExact(accountId, [workspaceId]);
  } finally {
    await owner.unsafe(definition);
    await holder`select pg_advisory_unlock_all()`;
    holder.release();
    await small.end();
  }
}, 300_000);

// The level threshold is an operator setting. A value that is not a whole
// number falls back to the default with a warning; the folds and backfill
// steps go on.
test("a level threshold that is not a whole number falls back to the default", async () => {
  await maintain();
  const notices: string[] = [];
  const odd = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "abc" },
    onnotice: (notice) => notices.push(String(notice.message)),
  });
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  try {
    const sessionId = await chat(grant);
    const charge = async () => {
      const at = new Date(Date.now() - 2 * HOUR);
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros: 40, sessionId });
    };
    await charge();
    for (let calls = 0; (await maintainOnce(5_000, odd)) > 0; calls++) {
      if (calls > 1_000) throw new Error("maintenance did not finish");
    }
    expect(await levelState(accountId, workspaceId)).toMatchObject({ ready: true, levels: false });
    // A fold that adds calls to a ready scope without the levels counts its
    // hourly rows against the default too.
    await charge();
    for (let calls = 0; (await maintainOnce(5_000, odd)) > 0; calls++) {
      if (calls > 1_000) throw new Error("maintenance did not finish");
    }
    expect(await queued(accountId)).toBe(0);
    expect(await levelState(accountId, workspaceId)).toMatchObject({ ready: true, levels: false });
    const failed = await shared.admin`select 1 from opengeni_private.insights_usage_fold_backoff
      where account_id = ${accountId}::uuid`;
    expect(failed.length).toBe(0);
    expect(notices.some((message) => message.includes("insights_usage_level_hours"))).toBe(true);
  } finally {
    await odd.end();
  }
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// What a statement reads of some tables, from the transaction's statistics
// counters. Those also hold the connection's earlier transactions until its
// statistics are flushed (at most once a second), so the counters taken at
// the start of the same transaction are subtracted.
type TableReads = { rows: number; blocks: number; scans: number };
async function readsOf(
  tx: postgres.TransactionSql,
  tables: string[],
  statement: () => Promise<unknown>,
): Promise<Record<string, TableReads>> {
  const counters = async () => {
    const rows = await tx<{ name: string; rows: string; blocks: string; scans: string }[]>`
      select c.relname as name,
        (coalesce(t.seq_tup_read, 0) + coalesce(t.idx_tup_fetch, 0))::text as rows,
        (select coalesce(sum(pg_stat_get_xact_blocks_fetched(i.indexrelid)), 0)
          from pg_index i where i.indrelid = c.oid)::text as blocks,
        coalesce(t.idx_scan, 0)::text as scans
      from pg_class c left join pg_stat_xact_user_tables t on t.relid = c.oid
      where c.oid = any(${tables}::text[]::regclass[])`;
    return new Map(rows.map((row) => [row.name, row]));
  };
  const before = await counters();
  await statement();
  const after = await counters();
  return Object.fromEntries(
    [...after].map(([name, row]) => {
      const was = before.get(name)!;
      return [
        name,
        {
          rows: Number(row.rows) - Number(was.rows),
          blocks: Number(row.blocks) - Number(was.blocks),
          scans: Number(row.scans) - Number(was.scans),
        },
      ];
    }),
  );
}

// Right after 1999 empties the chat sets, every scope backfills into tables
// whose statistics predate its rows, so the planner may take the chat sets'
// root or workspace index for a lookup by chat. A backfill step looks its
// chats' sets up in one statement, so what it reads of the chat sets grows
// with the workspace's chat sets once, not once per chat of the step.
test("a backfill step reads the chat sets once whatever their statistics", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  const chats = 100;
  for (let i = 0; i < chats; i++) {
    const sessionId = await chat(grant);
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 7, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const table = "opengeni_private.insights_usage_chat_dims";
  const fillers = 20_000;
  await shared.admin.unsafe(`alter table ${table} set (autovacuum_enabled = false)`);
  try {
    // As 1999 leaves a scope, with statistics taken before its chat sets.
    await forgetDayRollups(accountId);
    await shared.admin`delete from opengeni_private.insights_usage_chat_dims
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await shared.admin.unsafe(`analyze ${table}`);
    // The chat sets the workspace's earlier steps recorded, without a root.
    const [set] = await owner<{ id: string }[]>`
      select opengeni_insights_internal.insights_usage_absent_dim(${accountId}::uuid, ${workspaceId}::uuid)::text as id`;
    await shared.admin`insert into opengeni_private.insights_usage_chat_dims
        (account_id, workspace_id, session_id, root_session_id, dim_id)
      select ${accountId}::uuid, ${workspaceId}::uuid, gen_random_uuid(), null, ${set!.id}::bigint
      from generate_series(1, ${fillers})`;
    let read = 0;
    for (let steps = 0; ; steps++) {
      if (steps > 100) throw new Error("the backfill did not finish");
      const step = await owner.begin(async (tx) => {
        const reads = await readsOf(
          tx,
          [table],
          () => tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, true)`,
        );
        const [scope] = await tx<{ ready: boolean }[]>`
          select s.ready from opengeni_private.insights_usage_day_rollup_scopes s
          where s.account_id = ${accountId}::uuid and s.workspace_id = ${workspaceId}::uuid`;
        return { read: Object.values(reads)[0]!.rows, ready: scope!.ready };
      });
      read += step.read;
      if (step.ready) break;
    }
    // Per chat it would be at least chats × fillers (2,000,000).
    expect(read).toBeLessThan(5 * (fillers + chats));
  } finally {
    await shared.admin`delete from opengeni_private.insights_usage_chat_dims c
      where c.account_id = ${accountId}::uuid and c.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = c.session_id)`;
    await shared.admin.unsafe(`alter table ${table} reset (autovacuum_enabled)`);
    await shared.admin.unsafe(`analyze ${table}`);
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A root's set moves whole (its root rollups, then its chats). With
// statistics that predate the workspace's rows, joins by root and set could
// plan a pass of the workspace's root rollups and chat sets for each moving
// set. Each set reads its own rows instead, so what one fold that moves
// every large tree reads of those tables follows the trees, not the
// workspace's rows times the sets.
test("a whole-set move reads each set's own rows whatever the statistics", async () => {
  await maintain();
  const tables = [
    "opengeni_private.insights_usage_root_rollups",
    "opengeni_private.insights_usage_dims",
    "opengeni_private.insights_usage_chat_dims",
  ];
  for (const table of tables) {
    await shared.admin.unsafe(`alter table ${table} set (autovacuum_enabled = false)`);
    await shared.admin.unsafe(`analyze ${table}`);
  }
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const fillers = 20_000;
  try {
    const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
    const roots: string[] = [];
    for (let t = 0; t < 5; t++) {
      const root = await chat(grant);
      roots.push(root);
      for (let i = 0; i < 64; i++) {
        const sessionId = i === 0 ? root : await chat(grant, { parentSessionId: root });
        const made = await call(grant, { sessionId, at });
        await debit(grant, { of: made, at, micros: 11, sessionId });
      }
    }
    await maintain();
    await expectRollupsExact(accountId, [workspaceId]);
    // Root rollups of other roots and chat sets of other chats of the
    // workspace, recorded after the statistics.
    await shared.admin`
      insert into opengeni_private.insights_usage_root_rollups
      select (jsonb_populate_record(null::opengeni_private.insights_usage_root_rollups,
        to_jsonb(r) || jsonb_build_object('root_session_id', gen_random_uuid()))).*
      from (select * from opengeni_private.insights_usage_root_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid limit 1) r
      cross join generate_series(1, ${fillers})`;
    const [set] = await owner<{ id: string }[]>`
      select opengeni_insights_internal.insights_usage_absent_dim(${accountId}::uuid, ${workspaceId}::uuid)::text as id`;
    await shared.admin`insert into opengeni_private.insights_usage_chat_dims
        (account_id, workspace_id, session_id, root_session_id, dim_id)
      select ${accountId}::uuid, ${workspaceId}::uuid, gen_random_uuid(), null, ${set!.id}::bigint
      from generate_series(1, ${fillers})`;
    const project = await withSessionRlsActorContext({ subjectId }, () =>
      createChannel(client.db, { accountId, workspaceId, name: "Whole-set moves" }),
    );
    await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = any(${roots}::uuid[])`;
    const move = (tx: postgres.TransactionSql) =>
      readsOf(
        tx,
        tables,
        () => tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(1000, false)`,
      );
    // First the move as the planner can take it while the chat sets'
    // statistics predate the workspace's rows: every lookup by root on the
    // workspace's index (the root index is dropped in a transaction that is
    // then rolled back, the move with it).
    class Rollback extends Error {
      constructor(readonly reads: Record<string, TableReads>) {
        super("rolled back");
      }
    }
    let worst: Record<string, TableReads> | undefined;
    try {
      await owner.begin(async (tx) => {
        await tx`drop index opengeni_private.insights_usage_chat_dims_root_idx`;
        throw new Rollback(await move(tx));
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      worst = error.reads;
    }
    const reads = await owner.begin((tx) => move(tx));
    console.log("whole-set moves read", JSON.stringify({ worst, reads }));
    const [moves] = await shared.admin<{ rows: number }[]>`
      select count(*)::int as rows from opengeni_private.insights_usage_attr_changes
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(moves!.rows).toBe(0);
    for (const read of [worst!, reads]) {
      // The sets' own root rollups, never the workspace's for each set.
      expect(read.insights_usage_root_rollups!.rows).toBeLessThan(fillers);
      // At most a pass of the workspace's chat sets for each of the move's
      // lookups (by the moving chats' ids, and by the moving roots: four),
      // never one for each of the 5 sets.
      expect(read.insights_usage_chat_dims!.rows).toBeLessThan(5 * fillers);
      expect(read.insights_usage_dims!.rows).toBeLessThan(fillers);
    }
  } finally {
    await shared.admin`delete from opengeni_private.insights_usage_root_rollups r
      where r.account_id = ${accountId}::uuid and r.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = r.root_session_id)`;
    await shared.admin`delete from opengeni_private.insights_usage_chat_dims c
      where c.account_id = ${accountId}::uuid and c.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = c.session_id)`;
    for (const table of tables) {
      await shared.admin.unsafe(`alter table ${table} reset (autovacuum_enabled)`);
      await shared.admin.unsafe(`analyze ${table}`);
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// One large root whose chats hold many attribute sets (here 64, by owner).
// The root rollups' key orders a root's rows by day before set, so looking
// one set up reads the root's whole key range: a move (and the reader's swap
// of queued sets) that looked each set up on its own rescanned the root once
// per set. Each now reads each moving root's rows once, with statistics
// taken before any of them. A btree filters a set inside the index, so the
// rescans show as index scans and index blocks, not rows.
test("a root with many attribute sets moves reading its rows once", async () => {
  await maintain();
  const tables = [
    "opengeni_private.insights_usage_root_rollups",
    "opengeni_private.insights_usage_dims",
    "opengeni_private.insights_usage_chat_dims",
  ];
  for (const table of tables) {
    await shared.admin.unsafe(`alter table ${table} set (autovacuum_enabled = false)`);
    await shared.admin.unsafe(`analyze ${table}`);
  }
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const fillers = 20_000;
  try {
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 63; i++) tree.push(await chat(grant, { parentSessionId: root }));
    // Each child its own owner, so its own attribute set. Set before any of
    // its calls exist, past the authority guard (a test-only shortcut).
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      for (const [i, sessionId] of tree.slice(1).entries()) {
        await tx`update sessions set owner_subject_id = ${`user:many-sets-${i}`}
          where id = ${sessionId}::uuid`;
      }
    });
    const days = 24;
    const first = Math.floor((Date.now() - 2 * DAY) / DAY) * DAY + 3 * HOUR;
    for (let d = 0; d < days; d++) {
      const at = new Date(first - d * 15 * DAY);
      for (const sessionId of tree) {
        const made = await call(grant, { sessionId, at });
        await debit(grant, { of: made, at, micros: 7, sessionId });
      }
    }
    await maintain();
    await expectRollupsExact(accountId, [workspaceId]);
    const [shape] = await shared.admin<{ rows: number; sets: number }[]>`
      select count(*)::int as rows, count(distinct dim_id)::int as sets
      from opengeni_private.insights_usage_root_rollups
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
        and root_session_id = ${root}::uuid`;
    expect(shape!.sets).toBe(64);
    expect(shape!.rows).toBe(64 * days);
    // Root rollups of other roots of the workspace, recorded after the
    // statistics: a pass of the workspace's rows would read them.
    await shared.admin`
      insert into opengeni_private.insights_usage_root_rollups
      select (jsonb_populate_record(null::opengeni_private.insights_usage_root_rollups,
        to_jsonb(r) || jsonb_build_object('root_session_id', gen_random_uuid()))).*
      from (select * from opengeni_private.insights_usage_root_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid limit 1) r
      cross join generate_series(1, ${fillers})`;
    const project = await withSessionRlsActorContext({ subjectId }, () =>
      createChannel(client.db, { accountId, workspaceId, name: "Many sets" }),
    );
    await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
    const reads = (statement: (tx: postgres.TransactionSql) => Promise<unknown>) =>
      owner.begin(
        async (tx) => Object.values(await readsOf(tx, [tables[0]!], () => statement(tx)))[0]!,
      );
    // Spend's read while the move is queued swaps the root's sets.
    const reading = await reads(async (tx) => {
      await tx`select set_config('opengeni.insights_usage_day_protocol', '2', true)`;
      // As the runtime sets on each transaction (sessions' policies need it).
      await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
      // Whole days only (lo = first_day, hi = last_day): no edge scans.
      const lo = new Date(Math.floor((first - 365 * DAY) / DAY) * DAY);
      const hi = new Date(Math.floor((first + DAY) / DAY) * DAY);
      await tx`select count(*) from opengeni_insights_internal.insights_usage_day_extra(
        ${accountId}::uuid, ${workspaceId}::uuid, ${lo}::timestamptz, ${hi}::timestamptz,
        ${lo}::timestamptz, ${hi}::timestamptz)`;
    });
    const moving = await reads(
      (tx) => tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(1000, false)`,
    );
    console.log("many sets: root rows", shape!.rows, "read", JSON.stringify({ reading, moving }));
    const [moves] = await shared.admin<{ rows: number }[]>`
      select count(*)::int as rows from opengeni_private.insights_usage_attr_changes
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(moves!.rows).toBe(0);
    // The read: no pass of the workspace's root rollups, and a few scans of
    // the root's range, not one per set (64).
    expect(reading.rows).toBeLessThan(fillers);
    expect(reading.scans).toBeLessThan(64);
    expect(reading.blocks).toBeLessThan(shape!.rows / 4);
    // The move: its writes look up the rows they touch (about 3 per root row
    // here); looking each set up on its own added 2 scans per set (128).
    expect(moving.scans).toBeLessThan(3 * shape!.rows + 32);
  } finally {
    await shared.admin`delete from opengeni_private.insights_usage_root_rollups r
      where r.account_id = ${accountId}::uuid and r.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = r.root_session_id)`;
    for (const table of tables) {
      await shared.admin.unsafe(`alter table ${table} reset (autovacuum_enabled)`);
      await shared.admin.unsafe(`analyze ${table}`);
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A fold or backfill step skipped because another pass holds the scope
// (its advisory lock) proves nothing about the scope's batch, so it does
// not count toward winning back a halving: only a fold that took work or a
// step that advanced does.
test("attempts skipped while another pass holds the scope do not win back its batch", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const charge = async () => {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 19, sessionId });
  };
  await charge();
  await maintain();
  const backoff = async () =>
    (
      await shared.admin<{ failures: number; wins: number }[]>`
        select failures, wins from opengeni_private.insights_usage_fold_backoff
        where account_id = ${accountId}::uuid and workspace_key = ${workspaceId}::uuid`
    )[0];
  const halved = async () => {
    await shared.admin`insert into opengeni_private.insights_usage_fold_backoff
        (account_id, workspace_key, failures, wins, retry_at, last_error)
      values (${accountId}::uuid, ${workspaceId}::uuid, 1, 0, now() - interval '1 second', 'test')
      on conflict (account_id, workspace_key) do update set failures = 1, wins = 0,
        retry_at = now() - interval '1 second'`;
  };
  const holder = await owner.reserve();
  try {
    await holder`select pg_advisory_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(
      ${accountId}::uuid, ${workspaceId}::uuid))`;
    // Folds: the scope has queued work, but another pass holds it.
    await charge();
    await halved();
    for (let attempt = 0; attempt < 4; attempt++) {
      await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    }
    expect(await queued(accountId)).toBeGreaterThan(0);
    expect(await backoff()).toEqual({ failures: 1, wins: 0 });
    // Backfill steps: the scope is being backfilled, but another pass
    // holds it.
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    for (let attempt = 0; attempt < 4; attempt++) {
      await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, true)`;
    }
    expect(await backoff()).toEqual({ failures: 1, wins: 0 });
  } finally {
    await holder`select pg_advisory_unlock_all()`;
    holder.release();
  }
  // Released: the fold and the step advance, and each counts.
  await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
  expect(await backoff()).toEqual({ failures: 1, wins: 1 });
  await maintain();
  await shared.admin`delete from opengeni_private.insights_usage_fold_backoff
    where account_id = ${accountId}::uuid and workspace_key = ${workspaceId}::uuid`;
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);
