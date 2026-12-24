import { afterAll, beforeAll, expect } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  createDb,
  createScheduledTask,
  createSession,
  ensureManagedAccessForUser,
  getOrganizationPrivateSessionSettings,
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
//
// This module holds the shared setup and helpers. The tests are split across
// three files so CI can run most of them in its parallel lane: the
// day-buckets and reads files, and the postgres test file, which holds the
// timed, locking and time-zone tests that must run alone.

export const NIL = "00000000-0000-0000-0000-000000000000";

/** Seeded 32-bit LCG; `Math.imul` keeps it exact and the high bits are the random ones. */
export const lcg = (seed: number) => (n: number) => {
  seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
  return (seed >>> 16) % n;
};

export let shared: RestrictedRuntimeTestDatabase;
export let client: ReturnType<typeof createDb>;
export let owner: postgres.Sql;

/**
 * Acquires the suite's restricted-runtime database for the calling test file,
 * before its first test, and releases it after its last.
 */
export function useChargeRollupsDatabase(): void {
  beforeAll(async () => {
    const acquired = await acquireRestrictedRuntimeTestDatabase(
      "insights-usage-charge-rollups",
      "charge_rollups_data",
    );
    if (!acquired) throw new Error("PostgreSQL restricted-runtime fixture unavailable");
    shared = acquired;
    // Every workspace here keeps the levels above its day rollups (2002), as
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
}

/**
 * One round of the worker's maintenance, run as the owner: a fold pass, then
 * a backfill step, each its own transaction.
 */
export async function maintainOnce(maxRows = 5_000, sql: postgres.Sql = owner): Promise<number> {
  const [fold] = await sql<{ units: number }[]>`
    select opengeni_private.maintain_insights_usage_charge_rollups_v1(${maxRows}::integer, false) as units`;
  const [step] = await sql<{ units: number }[]>`
    select opengeni_private.maintain_insights_usage_charge_rollups_v1(${maxRows}::integer, true) as units`;
  return fold!.units + step!.units;
}

/** Fold every queue and finish every backfill. */
export async function maintain(maxRows = 5_000): Promise<void> {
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
export async function rollupDifference(accountId: string, scope: string | null, folded = false) {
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
export async function queued(accountId: string): Promise<number> {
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
export async function dayDifference(accountId: string, scope: string | null) {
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
 * The rows by which the levels above one workspace's day rollups (2002)
 * differ from its chats' folded amounts under each chat's recorded root
 * and set, after a full fold: the root rollups hold exactly the large
 * trees' (every root with at least 64 recorded chats is one, and a tree
 * that shrank below stays one), the root ranks every root's per day, class
 * and payer, and the axis rollups the day rollups' per class and grouping
 * value, per day and per month; the month rollups (2034) the day rollups'
 * priced rows per UTC month of the closed months (before the build's
 * months_to; never the open month), and the root spans (2034) every root's per
 * attribute set and whether priced, over the days this release's backfill
 * has built (insights_usage_month_builds), each with its first and last day
 * around them and marked single when it is its root's only one; a scope
 * without the levels holds none of them. Empty when exact.
 */
export async function levelDifference(accountId: string, workspaceId: string) {
  return [
    ...(await shared.admin`
    with levels as (
      select coalesce((select levels from opengeni_private.insights_usage_day_rollup_scopes
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid), false) as kept
    ), built as (
      -- The first day the month rows and root spans hold, and the first
      -- month the month rows do not (2034).
      select opengeni_insights_internal.insights_usage_built_from(${accountId}::uuid, ${workspaceId}::uuid) as since,
        coalesce((select b.months_to from opengeni_private.insights_usage_month_builds b
          where b.account_id = ${accountId}::uuid and b.workspace_id = ${workspaceId}::uuid),
          '-infinity'::timestamptz) as months_to
    ), day as (
      select r.*, k.class_id, k.root_channel_id, k.root_agent_id, k.leaf_owner_subject, k.leaf_owner_membership,
        coalesce(k.leaf_present and k.root_present, false) as present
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
      union all
      select 'month', to_jsonb(x), 1 from (
        select month, dim_id, provider, model, payer, scheduled_task_id, calls, output, "listMicros", charged_micros, debits
        from opengeni_private.insights_usage_month_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) x
      union all
      select 'month', to_jsonb(x), -1 from (
        select date_trunc('month', d.day at time zone 'UTC') at time zone 'UTC' as month, d.dim_id, d.provider, d.model,
          d.payer, d.scheduled_task_id, sum(d.calls)::bigint as calls, sum(d.output)::bigint as output,
          sum(d."listMicros")::bigint as "listMicros", sum(d.charged_micros)::bigint as charged_micros,
          sum(d.debits)::bigint as debits
        from day d where d.provider is not null and d.day >= (select since from built)
          and d.day < (select months_to from built)
        group by 1, 2, 3, 4, 5, 6) x
      union all
      select 'span', to_jsonb(x), 1 from (
        select root_session_id, dim_id, class_id, priced, calls, amount, debits, single
        from opengeni_private.insights_usage_root_spans
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) x
      union all
      select 'span', to_jsonb(x), -1 from (
        select c.root_session_id, c.dim_id, c.class_id, c.provider is not null as priced, sum(c.calls)::bigint as calls,
          sum(c."listMicros" + c.charged_micros)::bigint as amount, sum(c.debits)::bigint as debits,
          count(*) over (partition by c.root_session_id) = 1 as single
        from chats c
        where c.root_session_id is not null and c.day >= (select since from built)
        group by 1, 2, 3, 4
        having sum(c.calls) <> 0 or sum(c."listMicros" + c.charged_micros) <> 0 or sum(c.debits) <> 0) x
      union all
      -- A span's first and last day hold every day of its rows.
      select 'span bounds', to_jsonb(x), 1 from (
        select s.root_session_id, s.dim_id, s.priced, 1 as calls
        from opengeni_private.insights_usage_root_spans s
        join chats c on c.root_session_id = s.root_session_id and c.dim_id = s.dim_id
          and (c.provider is not null) = s.priced
          and c.day >= (select since from built)
        where s.account_id = ${accountId}::uuid and s.workspace_id = ${workspaceId}::uuid
        group by 1, 2, 3, s.from_day, s.to_day
        having s.from_day > min(c.day) or s.to_day < max(c.day)) x
    )
    select level, row, sum(side)::int as side from pairs
    where (row->>'calls')::bigint <> 0 or coalesce((row->>'output')::bigint, 0) <> 0 or (row->>'listMicros')::bigint <> 0
      or (row->>'charged_micros')::bigint <> 0 or (row->>'debits')::bigint <> 0
      or coalesce((row->>'amount')::bigint, 0) <> 0
    group by level, row having sum(side) <> 0
    order by 1, 2`),
  ];
}

/**
 * Empties one account's day rollups and the levels above them (2002); its
 * large trees are built again at the next fold or backfill step.
 */
export async function forgetDayRollups(accountId: string) {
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
export async function expectRollupsExact(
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
      // Once folded, a workspace with levels has its month rows and root
      // spans whole (2034), as its levels are.
      const [months] = await shared.admin<{ levels: boolean; whole: boolean }[]>`
        select s.levels and s.levels_ready as levels,
          opengeni_insights_internal.insights_usage_built_from(s.account_id, s.workspace_id) = '-infinity' as whole
        from opengeni_private.insights_usage_day_rollup_scopes s
        where s.account_id = ${accountId}::uuid and s.workspace_id = ${scope}::uuid`;
      if (months) expect({ scope, whole: months.whole }).toEqual({ scope, whole: months.levels });
    }
  }
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export type Grant = { accountId: string; workspaceId: string; subjectId: string };

/** A workspace whose owner can make chats private. */
export async function workspace(): Promise<Grant> {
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

export async function chat(
  grant: Grant,
  options: { parentSessionId?: string; private?: boolean } = {},
) {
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

export async function schedule(grant: Grant, targetSessionId: string) {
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

export type Call = {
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
export async function call(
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
export async function debit(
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

/**
 * How Spend's current reader takes a workspace's day buckets (2002): 0 per
 * chat, 1 from the day rollups, 2 from the levels.
 */
export async function dayReader(accountId: string, workspaceId: string): Promise<number> {
  const [row] = await owner.begin(async (tx) => {
    await tx`select set_config('opengeni.insights_usage_day_protocol', '2', true)`;
    return tx<{ reader: number }[]>`
      select opengeni_insights_internal.insights_usage_day_reader(${accountId}::uuid, ${workspaceId}::uuid)::int as reader`;
  });
  return row!.reader;
}
