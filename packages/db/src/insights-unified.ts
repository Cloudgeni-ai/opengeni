import { createHash } from "node:crypto";
import {
  resolveInsightsUsageWindow,
  type InsightsCall,
  type InsightsCallsQuery,
  type InsightsCallsResponse,
  type InsightsUsageBucket,
  type InsightsUsageQuery,
  type InsightsUsageRange,
  type InsightsUsageResponse,
} from "@opengeni/contracts/insights-usage";
import { sql, type SQL } from "drizzle-orm";
import {
  currentSessionRlsActorContext,
  isTransactionHandle,
  withDatabaseStatementTimeout,
  withRlsContext,
  type Database,
} from "./database";
import { listSelfOrganizationMemberships } from "./organization-membership-lifecycle";
import { othersPrivateSlackChatIds } from "./sessions/private-slack";

type Scope = {
  accountId: string;
  workspaceId: string | null;
  now: Date;
  /** Internal, authenticated sessions:read authority supplied by Core; not wire query fields. */
  detailsWorkspaceIds?: readonly string[];
  /** Only the existing account-scoped API-key authority proof may establish this. */
  detailsSharedWorkspaces?: boolean;
  automationWorkspaceIds?: readonly string[];
  automationSharedWorkspaces?: boolean;
};

const UNTITLED_CHAT = "Untitled chat";

async function personalAutomationWorkspaceId(
  db: Database,
  scope: Pick<Scope, "accountId" | "automationWorkspaceIds">,
) {
  const subject = currentSessionRlsActorContext()?.subjectId;
  if (!subject?.startsWith("user:") || !scope.automationWorkspaceIds?.length) return null;
  const memberships = await listSelfOrganizationMemberships(db, subject);
  const membership = memberships.find(
    (item) => item.organizationId === scope.accountId && item.status === "active",
  );
  const id = membership?.personalWorkspaceId;
  return id && scope.automationWorkspaceIds.includes(id) ? id : null;
}

/** Read-only cache invalidation through committed session activity.
 * Every session activity change stamps the session's event cursor activity_xid
 * (1878) with its writer's xid, so the (count, max, sum) fingerprint of the
 * workspace's visible activity xids changes whenever a session is created,
 * written, or deleted, including a late commit of a lower xid. The cluster-wide
 * snapshot is not used: unrelated writes anywhere would change it and the cache
 * would never hit.
 * No cached authorization: callers must establish the normal scope on every read.
 * Missing/denied clock metadata disables caching rather than reusing an old result.
 */
export async function readInsightsResponseCacheFence(
  db: Database,
  scope: Pick<Scope, "accountId" | "workspaceId" | "automationWorkspaceIds">,
): Promise<string | null> {
  try {
    const personal =
      scope.workspaceId === null ? await personalAutomationWorkspaceId(db, scope) : null;
    const inventory = await withRlsContext(db, scope, async (scoped) => {
      return await cacheMetadataRead(scoped, async (bounded) =>
        rows<{ id: string; name: string }>(
          await bounded.execute(sql`
        select w.id::text,w.name from workspaces w where w.account_id=${scope.accountId}::uuid
        and ${
          scope.workspaceId === null
            ? sql`(w.id in(select workspace_id from list_organization_workspace_ids(${scope.accountId}::uuid)) or w.id=${personal}::uuid)`
            : sql`w.id=${scope.workspaceId}::uuid`
        } order by w.id`),
        ),
      );
    });
    const metadata: unknown[] = [];
    for (const workspace of inventory) {
      const [state] = await withRlsContext(
        db,
        { accountId: scope.accountId, workspaceId: workspace.id },
        async (scoped) => {
          return await cacheMetadataRead(scoped, async (bounded) =>
            rows<{ revision: string; projects: unknown; schedules: unknown; agents: unknown }>(
              await bounded.execute(sql`
          select (
              select count(*)::text || ':'
                || coalesce(max(c.activity_xid::text::numeric), 0)::text || ':'
                || coalesce(sum(c.activity_xid::text::numeric), 0)::text
              from session_event_cursors c
              where c.account_id=${scope.accountId}::uuid and c.workspace_id=${workspace.id}::uuid
            ) as revision,
            (select coalesce(jsonb_agg(jsonb_build_array(c.id,c.name) order by c.id),'[]')
              from channels c where c.account_id=${scope.accountId}::uuid and c.workspace_id=${workspace.id}::uuid) projects,
            (select coalesce(jsonb_agg(jsonb_build_array(t.id,t.name,t.deleted_at,t.visibility,t.owner_subject_id) order by t.id),'[]')
              from scheduled_tasks t where t.account_id=${scope.accountId}::uuid and t.workspace_id=${workspace.id}::uuid) schedules,
            (select coalesce(jsonb_agg(jsonb_build_array(g.id,g.name,g.visibility,g.owner_subject_id) order by g.id),'[]')
              from agents g where g.account_id=${scope.accountId}::uuid and g.workspace_id=${workspace.id}::uuid) agents
          `),
            ),
          );
        },
      );
      if (!state) return null;
      metadata.push([workspace.id, workspace.name, state]);
    }
    if (scope.workspaceId !== null && inventory.length !== 1) return null;
    return createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
  } catch {
    return null;
  }
}

async function cacheMetadataRead<T>(db: Database, read: (db: Database) => Promise<T>): Promise<T> {
  const [prior] = rows<{ timeout: string }>(
    await db.execute(sql`select current_setting('statement_timeout') as timeout`),
  );
  return await withDatabaseStatementTimeout(db, 1_000, async (bounded) => {
    const result = await read(bounded);
    // SET LOCAL survives nested savepoint release; do not shorten a parent request's timeout.
    await bounded.execute(sql`select set_config('statement_timeout', ${prior!.timeout}, true)`);
    return result;
  });
}

/** The ranges this reader answers, advertised on every usage response. */
export const INSIGHTS_USAGE_SERVED_RANGES: readonly InsightsUsageRange[] = [
  "1h",
  "3h",
  "24h",
  "today",
  "week",
  "30d",
  "month",
  "90d",
  "ytd",
  "custom",
];

/** See resolveInsightsUsageWindow: one window rule for every Insights reader. */
export function insightsUsageWindow(
  selection: { range: InsightsUsageRange; from?: string | undefined; to?: string | undefined },
  now: Date,
) {
  return resolveInsightsUsageWindow(selection, now);
}

/** Start of the bucket holding `value`, in SQL. Five-minute bins are absolute, not zone-relative. */
function bucketStart(bucket: InsightsUsageBucket, value: SQL): SQL {
  return bucket === "five_minutes"
    ? sql`date_bin('5 minutes'::interval,${value},'2000-01-01 00:00:00+00'::timestamptz)`
    : sql`date_trunc(${bucket},${value} at time zone 'UTC') at time zone 'UTC'`;
}

/** A bucket's length. A UTC day is 24 hours; interval '1 day' would count in the session's time zone. */
function bucketStep(bucket: InsightsUsageBucket): SQL {
  return bucket === "five_minutes"
    ? sql`interval '5 minutes'`
    : bucket === "hour"
      ? sql`interval '1 hour'`
      : sql`interval '24 hours'`;
}

function numericTree(value: unknown): void {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error("Insights quantity exceeds the exact non-negative wire range");
  }
  if (Array.isArray(value)) for (const item of value) numericTree(item);
  else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) numericTree(item);
  }
}

function rows<T>(value: unknown): T[] {
  return (Array.isArray(value) ? value : (value as { rows: unknown[] }).rows) as T[];
}

function sum(field: string, payer?: string): SQL {
  const selected = sql`${sql.identifier(field)}`;
  return payer === undefined
    ? sql`coalesce(sum(${selected}),0)`
    : sql`coalesce(sum(${selected}) filter(where payer=${payer}),0)`;
}

const USAGE_MEASURE_FIELDS = [
  "calls",
  "tokenKnownCalls",
  "cacheKnownCalls",
  "cacheWriteKnownCalls",
  "listClassKnownCalls",
  "uncachedInput",
  "cacheRead",
  "cacheWrite",
  "output",
  "reasoning",
  "chargedMicros",
  "listMicros",
  "pricedCalls",
  "listApproxCalls",
  "listUncachedInput",
  "listCacheRead",
  "listCacheWrite",
  "listOutput",
] as const;

/** Decode once before repeated aggregates; intermediate rows retain only needed columns. */
function usageMeasureColumns(): SQL {
  return sql.join(
    USAGE_MEASURE_FIELDS.map(
      (field) => sql`(payload->'m'->>${field})::bigint as ${sql.identifier(field)}`,
    ),
    sql`, `,
  );
}

function tokens(): SQL {
  return sql`jsonb_build_object('uncachedInput',${sum("uncachedInput")},'cacheRead',${sum("cacheRead")},
    'cacheWrite',${sum("cacheWrite")},'output',${sum("output")},'reasoning',${sum("reasoning")})`;
}

function payers(): SQL {
  const triplet = (payer: string) => sql`jsonb_build_object('calls',${sum("calls", payer)},
    'chargedMicros',${sum("chargedMicros", payer)},'listMicros',${sum("listMicros", payer)})`;
  return sql`jsonb_build_object('opengeni_credits',${triplet("opengeni_credits")},
    'subscription',${triplet("subscription")},'own_key',${triplet("own_key")})`;
}

function measures(): SQL {
  return sql`jsonb_build_object('calls',${sum("calls")},'tokenKnownCalls',${sum("tokenKnownCalls")},
    'cacheKnownCalls',${sum("cacheKnownCalls")},'cacheWriteKnownCalls',${sum("cacheWriteKnownCalls")},
    'listClassKnownCalls',${sum("listClassKnownCalls")},'tokens',${tokens()},
    'chargedMicros',${sum("chargedMicros")},'listMicros',${sum("listMicros")},
    'pricedCalls',${sum("pricedCalls")},'byPayer',${payers()},
    'listByClassMicros',case when ${sum("listClassKnownCalls")}>0 then jsonb_build_object(
      'uncachedInput',${sum("listUncachedInput")},'cacheRead',${sum("listCacheRead")},
      'cacheWrite',${sum("listCacheWrite")},'output',${sum("listOutput")}) end,
    'listByClassApprox',${sum("listApproxCalls")}>0 or
      (${sum("listClassKnownCalls")}>0 and ${sum("listClassKnownCalls")}<${sum("pricedCalls")}))`;
}

function mini(): SQL {
  return sql`jsonb_build_object('calls',${sum("calls")},'tokens',${tokens()},
    'chargedMicros',${sum("chargedMicros")},'listMicros',${sum("listMicros")},'byPayer',${payers()})`;
}

function grouping(groupBy: InsightsUsageQuery["groupBy"]) {
  const keys = {
    model: sql`payload->>'provider'||'/'||(payload->>'model')`,
    provider: sql`payload->>'provider'`,
    payer: sql`payload->>'payer'`,
    workspace: sql`payload->>'workspaceId'`,
    project: sql`coalesce(payload->>'projectId','unfiled')`,
    rootSession: sql`coalesce(payload->>'rootSessionId','deleted')`,
    person: sql`coalesce(payload->>'person','service')`,
    schedule: sql`coalesce(payload->>'scheduleId','service')`,
    // Agents the caller may not see share one row, so their ids stay hidden.
    agent: sql`case when payload->>'agentId' is null then 'none' when payload->>'agentName' is null then 'unavailable' else payload->>'agentId' end`,
  };
  const labels = {
    model: sql`payload->>'model'`,
    provider: sql`payload->>'provider'`,
    payer: sql`payload->>'payer'`,
    workspace: sql`payload->>'workspaceName'`,
    project: sql`coalesce(payload->>'projectName','Unfiled chats')`,
    rootSession: sql`coalesce(payload->>'rootTitle',${UNTITLED_CHAT}::text)`,
    person: sql`coalesce(payload->>'personName','Service')`,
    schedule: sql`coalesce(payload->>'scheduleName',case when payload->>'scheduleId' is null then 'Interactive' else 'Unavailable schedule' end)`,
    // agentName is set only for agents the caller may see (migration 1564).
    agent: sql`coalesce(payload->>'agentName',case when payload->>'agentId' is null then 'No agent' else 'Unavailable agent' end)`,
  };
  if (!Object.hasOwn(keys, groupBy)) {
    throw new Error("Raw Insights does not support this grouping");
  }
  const supportedGroup = groupBy as keyof typeof keys;
  const key = keys[supportedGroup];
  const label = labels[supportedGroup];
  const normalKind =
    groupBy === "project"
      ? sql`case when payload->>'projectId' is null then 'unfiled' else 'item' end`
      : groupBy === "agent"
        ? sql`case when payload->>'agentId' is null or payload->>'agentName' is null then 'unfiled' else 'item' end`
        : groupBy === "person" || groupBy === "schedule"
          ? sql`case when ${key}='service' then 'service' else 'item' end`
          : sql`'item'::text`;
  return {
    key: sql`case when payload->>'kind' in ('private','personal') then payload->>'kind'||':'||(payload->>'person')
      when payload->>'kind'<>'item' then payload->>'kind'||case when ${groupBy}='workspace' and payload->>'workspaceId' is not null then ':'||(payload->>'workspaceId') else '' end else (${normalKind})||':'||(${key}) end`,
    kind: sql`case when payload->>'kind'<>'item' then payload->>'kind' else ${normalKind} end`,
    label: sql`case payload->>'kind' when 'private' then coalesce(payload->>'personName','Private chats')
      when 'personal' then coalesce(payload->>'personName','Personal usage') when 'deleted' then 'Deleted chats'
      when 'restricted' then 'Restricted usage' when 'service' then 'Service' else ${label} end`,
  };
}

/** One shared read shape for workspace and organization routes; writable primary only. */
export async function readInsightsUsage(
  db: Database,
  input: Scope & { query: InsightsUsageQuery },
): Promise<InsightsUsageResponse> {
  const { query } = input;
  if (
    input.workspaceId !== null &&
    (query.groupBy === "workspace" || query.workspaceId !== undefined)
  ) {
    throw new Error("Workspace Insights does not accept organization grouping or filters");
  }
  const window = insightsUsageWindow(query, input.now);
  const personal =
    input.workspaceId === null ? await personalAutomationWorkspaceId(db, input) : null;
  const group = grouping(query.groupBy);
  // Each series point joins its bucket's group amounts, summed once per
  // bucket, instead of rescanning every row for every point.
  const seriesGroups = query.seriesGroups === true;
  const queryJson = JSON.stringify(query);
  // The capability already masks hidden identities. Do not call a SQL function
  // once per fact when the request has no identity/dimension predicates.
  const filteredQuery = Object.keys(query).some((key) =>
    [
      "workspaceId",
      "provider",
      "model",
      "payer",
      "projectId",
      "person",
      "rootSessionId",
      "scheduleId",
    ].includes(key),
  );
  // insights_usage_filter predates agents and ignores agentId. Like its other
  // fields, an agent filter matches only visible usage of those agents.
  const agentFilter =
    query.agentId === undefined
      ? sql`true`
      : sql`(payload->>'kind'='item' and payload->>'agentId' in (${sql.join(
          query.agentId.map((id) => sql`${id}`),
          sql`, `,
        )}))`;
  const filter = filteredQuery
    ? sql`opengeni_private.insights_usage_filter(payload,${queryJson}::jsonb) and ${agentFilter}`
    : agentFilter;
  const details = sql`array[${sql.join(
    (input.detailsWorkspaceIds ?? []).map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]`;
  const source = (
    since: Date,
    until: Date,
    bucket: InsightsUsageBucket,
  ) => sql`opengeni_private.insights_scoped_usage_rows(
    ${input.accountId}::uuid,${input.workspaceId}::uuid,${since.toISOString()}::timestamptz,
    ${until.toISOString()}::timestamptz,${bucket}::text,${details},${input.detailsSharedWorkspaces === true}::boolean)`;
  // Each window is its own statement with its own timeout: combining both raw
  // scans in one statement exhausted its timeout before the current-period
  // dashboard could finish at staging's data volume.
  // Day buckets of ready workspaces read pre-summed rollups (1977, 2002),
  // grouped or filtered by root chat too, so no window reads per chat.
  // The day rollups sum their visible rows per day, payer and only the
  // attributes this read groups or filters by, and list the filter options
  // in separate facet rows (1977), so the rows read scale with the days and
  // groups, not with the kinds of chat.
  const filterGrain = [
    "payer",
    ...(query.provider === undefined ? [] : ["provider"]),
    ...(query.model === undefined ? [] : ["model"]),
    ...(query.projectId === undefined ? [] : ["project"]),
    ...(query.person === undefined ? [] : ["person"]),
    ...(query.scheduleId === undefined ? [] : ["schedule"]),
    ...(query.agentId === undefined ? [] : ["agent"]),
  ];
  const groupGrain: Partial<Record<InsightsUsageQuery["groupBy"], string>> = {
    model: "model",
    provider: "provider",
    project: "project",
    person: "person",
    schedule: "schedule",
    agent: "agent",
  };
  const priorGrain = [...new Set(filterGrain)].sort().join(",");
  const currentGrain = [
    ...new Set([...filterGrain, groupGrain[query.groupBy] ?? "", "facets"].filter(Boolean)),
  ]
    .sort()
    .join(",");
  // The single-pass rollup read (2002) is told what Spend asks for: it ranks
  // the groups, returns window rows for the groups and totals and per-day
  // series rows only for the chart's largest groups and the rest.
  const fine = (
    ["provider", "model", "projectId", "person", "scheduleId", "agentId", "workspaceId"] as const
  ).some((key) => query[key] !== undefined);
  // The filters, so a workspace's levels serve a filtered read too (2034);
  // a reader without them reads the day rollups. Rows the levels already
  // filtered say so ("filtered": a read by root chat sums the rest of its
  // root chats in rows that name no project, person or model).
  const dayFilter = Object.fromEntries(
    (["provider", "model", "projectId", "person", "scheduleId", "agentId"] as const).flatMap(
      (key) => (query[key] === undefined ? [] : [[key, query[key]]]),
    ),
  );
  const dayQuery = (current: boolean) =>
    JSON.stringify({
      groupBy: current ? query.groupBy : "none",
      roots: query.rootSessionId ?? null,
      payers: query.payer ?? null,
      fine,
      filter: dayFilter,
      limit: query.limit,
      series: current,
      facets: current,
    });
  const daySetting = (on: boolean, grain: string, current = true) =>
    sql`set_config('opengeni.insights_usage_day_rollups',${on ? "on" : "off"},true),
      set_config('opengeni.insights_usage_day_grain',${grain},true),
      set_config('opengeni.insights_usage_day_protocol','2',true),
      set_config('opengeni.insights_usage_day_query',${dayQuery(current)},true)`;
  const scopedWindow = <T>(
    dayRollups: boolean,
    grain: string,
    read: (scoped: Database) => Promise<T>,
    current = true,
  ) =>
    withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scoped) => {
        await scoped.execute(
          sql`select set_config('statement_timeout','10s',true),set_config('jit','off',true),
            ${daySetting(dayRollups, grain, current)}`,
        );
        return await read(scoped);
      },
    );
  // Rollup rows may carry a span: 'window' rows sum a group over the whole
  // window (totals and groups), 'series' rows a day of the chart's largest
  // groups or the rest; rows without one serve both. 'tail' rows sum the
  // root chats after the largest ones (n of them) and a 'through' row holds
  // the latest recording time.
  const span = sql`coalesce(payload->>'span','both')`;
  const readPrior = async (scoped: Database) =>
    rows<{ prior: unknown }>(
      await scoped.execute(sql`
        select case when ${sum("calls")}>0 or ${sum("chargedMicros")}>0 or ${sum("listMicros")}>0
          then ${measures()} end as prior
        from(select ${usageMeasureColumns()},payload->>'payer' as payer
          from ${source(window.priorSince, window.priorUntil, "day")}
          where ${span}<>'series' and payload->>'kind' not in ('facet','through')
            and (payload ? 'filtered' or ${filter})) prior_filtered`),
    )[0]!.prior;
  const readCurrent = async (scoped: Database) => {
    const result = await scoped.execute(sql`
      with current_rows as materialized(select payload from ${source(window.since, window.until, window.bucket)}),
      filtered as not materialized(select payload from current_rows
        where payload->>'kind' not in ('facet','through') and (payload ? 'filtered' or ${filter})),
      categorized as materialized(select ${usageMeasureColumns()},payload->>'payer' as payer,
        ${group.key} as key,${group.kind} as kind,${group.label} as label,
        case when payload->>'kind'='item' then payload->>'provider' end as provider,
        case when payload->>'kind'='item' then payload->>'model' end as model,
        payload->>'workspaceId' as workspace_id,coalesce((payload->>'you')::boolean,false) as you,
        ${bucketStart(window.bucket, sql`(payload->>'occurredAt')::timestamptz`)} as bucket,
        ${span} as span,payload->>'kind' as row_kind,coalesce((payload->>'n')::bigint,0) as n
        from filtered),
      group_rows as materialized(select key,max(kind) as kind,max(label) as label,${measures()} as measures,
        max(provider) as provider,max(model) as model,max(workspace_id) as workspace_id,bool_or(you) as you
        from categorized where span<>'series' and row_kind<>'tail' group by key),
      ranked as materialized(select *,row_number() over(partition by kind in ('private','personal','deleted','restricted')
        order by (measures->>'chargedMicros')::bigint+(measures->>'listMicros')::bigint desc,
        (measures->>'calls')::bigint desc,key) as rank from group_rows),
      tail as materialized(select c.* from categorized c join ranked r using(key)
        where c.span<>'series' and r.kind not in ('private','personal','deleted','restricted') and r.rank>${query.limit}
        union all select c.* from categorized c where c.row_kind='tail'),
      selected_groups as (select key,kind,label,measures,provider,model,workspace_id,you from ranked
        where kind in ('private','personal','deleted','restricted') or rank<=${query.limit}
        union all select 'other','other','Other',${measures()},null,null,null,false from tail having count(*)>0),
      top_series as materialized(select key from group_rows order by
        (measures->>'chargedMicros')::bigint+(measures->>'listMicros')::bigint desc,(measures->>'calls')::bigint desc,key limit 6),
      mini_rows as (select bucket,case when key in(select key from top_series) then key else 'other' end as key,
        ${mini()} as measures from categorized where span<>'window'
        group by bucket,case when key in(select key from top_series) then key else 'other' end),
      mini_groups as (select bucket,jsonb_object_agg(key,measures) as groups from mini_rows group by bucket),
      buckets as (select bucket,${measures()} as measures from categorized where span<>'window' group by bucket),
      points as (select generate_series(${bucketStart(window.bucket, sql`${window.since.toISOString()}::timestamptz`)},
        ${window.until.toISOString()}::timestamptz-interval '1 microsecond',
        ${bucketStep(window.bucket)}) as start),
      zero as(select ${measures()} as measures from categorized where false),
      visible as materialized(select distinct payload-array['kind','m','occurredAt','recordedAt','rootSessionId','rootTitle'] as payload
        from current_rows where payload->>'kind'='facet' or (payload->>'kind'='item' and payload->'collapsed' is null))
      select jsonb_build_object(
        'totals',(select ${measures()} from categorized where span<>'series'),
        'dataThrough',(select max((payload->>'recordedAt')::timestamptz) from current_rows
          where payload->>'kind' in ('item','through')),
        'groupCount',(select count(*) from group_rows)+(select coalesce(sum(n),0) from categorized where row_kind='tail'),
        'groupsTruncated',exists(select 1 from tail),
        'groups',coalesce((select jsonb_agg(jsonb_build_object('key',key,'kind',kind,'label',label,'measures',measures)
          ||jsonb_strip_nulls(jsonb_build_object(
          'provider',case when ${query.groupBy} in ('model','provider') then provider end,
          'model',case when ${query.groupBy}='model' then model end,
          'workspaceId',case when ${query.groupBy}='workspace'
            or (${query.groupBy}='rootSession' and kind='item') then workspace_id end,
          'you',case when ${query.groupBy}='person' or kind='personal' then you end))
          order by (measures->>'chargedMicros')::bigint+(measures->>'listMicros')::bigint desc,key) from selected_groups),'[]'::jsonb),
        'series',coalesce((select jsonb_agg(jsonb_build_object('start',points.start,'measures',coalesce(buckets.measures,zero.measures))
          ||${seriesGroups ? sql`jsonb_build_object('groups',coalesce(mini_groups.groups,'{}'::jsonb))` : sql`'{}'::jsonb`}
          order by points.start)
          from points left join buckets on buckets.bucket=points.start
          ${seriesGroups ? sql`left join mini_groups on mini_groups.bucket=points.start` : sql``}
          cross join zero),'[]'::jsonb),
        'facets',jsonb_build_object(
          'workspaces',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'personal',personal) order by name,id)
            from(select payload->>'workspaceId' as id,max(payload->>'workspaceName') as name,bool_or(coalesce((payload->>'personal')::boolean,false)) as personal from visible group by payload->>'workspaceId') v),'[]'::jsonb),
          'providers',coalesce((select jsonb_agg(provider order by provider) from(select distinct payload->>'provider' as provider from visible where payload->>'provider' is not null) v),'[]'::jsonb),
          'models',coalesce((select jsonb_agg(jsonb_build_object('provider',provider,'model',model) order by provider,model)
            from(select distinct payload->>'provider' as provider,payload->>'model' as model from visible where payload->>'provider' is not null) v),'[]'::jsonb),
          'payers',coalesce((select jsonb_agg(payer order by payer) from(select distinct payload->>'payer' as payer from visible where payload->>'payer' is not null) v),'[]'::jsonb),
          'projects',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id)
            from(select distinct payload->>'projectId' as id,payload->>'projectName' as name from visible where payload->>'projectId' is not null) v),'[]'::jsonb),
          'people',coalesce((select jsonb_agg(jsonb_build_object('key',key,'name',name,'you',you) order by key)
            from(select payload->>'person' as key,max(payload->>'personName') as name,bool_or(coalesce((payload->>'you')::boolean,false)) as you
              from visible where payload->>'person' is not null group by payload->>'person') v),'[]'::jsonb),
          'schedules',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id)
            from(select distinct payload->>'scheduleId' as id,payload->>'scheduleName' as name from visible where payload->>'scheduleId' is not null and payload->>'scheduleName' is not null) v),'[]'::jsonb),
          'agents',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id)
            from(select distinct payload->>'agentId' as id,payload->>'agentName' as name from visible where payload->>'agentId' is not null and payload->>'agentName' is not null) v),'[]'::jsonb))
      ) as payload`);
    return {
      usage: rows<{ payload: Record<string, unknown> }>(result)[0]!.payload,
      automation:
        input.workspaceId === null
          ? await readOrganizationAutomationInventory(scoped, input, window, personal)
          : {},
    };
  };
  // The windows are independent, so from the pool each reads on its own
  // transaction at once and the response waits for the slower one, not both.
  // Neither holds a connection while waiting for the other's. Inside a
  // caller's transaction they share its connection, one after the other.
  const [prior, current] = isTransactionHandle(db)
    ? await scopedWindow(
        true,
        priorGrain,
        async (scoped) => {
          const priorTotals = await readPrior(scoped);
          await scoped.execute(sql`select ${daySetting(true, currentGrain)}`);
          return [priorTotals, await readCurrent(scoped)] as const;
        },
        false,
      )
    : await Promise.all([
        scopedWindow(true, priorGrain, readPrior, false),
        scopedWindow(true, currentGrain, readCurrent),
      ]);
  const payload: Record<string, unknown> = { ...current.usage, prior, ...current.automation };
  numericTree(payload);
  const series = payload.series as Array<{ start: string }>;
  for (const point of series) point.start = new Date(point.start).toISOString();
  if (query.groupBy === "rootSession") {
    const chats = (
      payload.groups as Array<{ key: string; kind: string; label: string; workspaceId?: string }>
    ).flatMap((row) =>
      row.kind === "item" && row.workspaceId
        ? [{ row, workspaceId: row.workspaceId, sessionId: row.key.replace(/^item:/, "") }]
        : [],
    );
    const hidden = await othersPrivateSlackChatIds(db, input.accountId, chats);
    for (const chat of chats) if (hidden.has(chat.sessionId)) chat.row.label = UNTITLED_CHAT;
  }
  return {
    ...payload,
    scope:
      input.workspaceId === null
        ? { kind: "organization", accountId: input.accountId, workspaceId: null }
        : { kind: "workspace", accountId: input.accountId, workspaceId: input.workspaceId },
    range: query.range,
    groupBy: query.groupBy,
    bucket: window.bucket,
    generatedAt: input.now.toISOString(),
    windowStart: window.since.toISOString(),
    windowEnd: window.until.toISOString(),
    priorWindowStart: window.priorSince.toISOString(),
    priorWindowEnd: window.priorUntil.toISOString(),
    availableRanges: [...INSIGHTS_USAGE_SERVED_RANGES],
    dataThrough:
      payload.dataThrough === null ? null : new Date(payload.dataThrough as string).toISOString(),
  } as InsightsUsageResponse;
}

type AutomationInventoryRow = {
  id: string;
  name: string;
  status: string;
  owner_subject_id: string | null;
  created_by_kind: string;
  chat_id: string | null;
  trigger_kind: string;
  fires: number;
  last_run_at: Date | string | null;
  runs_24h: number;
  failures_24h: number;
  runs_7d: number;
  failures_7d: number;
  runs_30d: number;
  failures_30d: number;
  cost_24h: string;
  cost_7d: string;
  cost_30d: string;
};

type AutomationInventoryEntry = NonNullable<InsightsUsageResponse["automations"]>[number];

function automationInventoryEntry(
  row: AutomationInventoryRow,
  workspace: { id: string; name: string },
): AutomationInventoryEntry {
  const lastRunAt = row.last_run_at === null ? null : new Date(row.last_run_at).toISOString();
  return {
    id: row.id,
    name: row.name,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    fires: row.fires,
    triggerKind: row.trigger_kind as AutomationInventoryEntry["triggerKind"],
    status: row.status as AutomationInventoryEntry["status"],
    ownerSubjectId: row.owner_subject_id,
    createdByKind: row.created_by_kind,
    chatId: row.chat_id,
    lastRunAt,
    recent: {
      "24h": {
        runs: row.runs_24h,
        failures: row.failures_24h,
        providerCostMicros: Number(row.cost_24h),
      },
      "7d": {
        runs: row.runs_7d,
        failures: row.failures_7d,
        providerCostMicros: Number(row.cost_7d),
      },
      "30d": {
        runs: row.runs_30d,
        failures: row.failures_30d,
        providerCostMicros: Number(row.cost_30d),
      },
    },
  };
}

async function readOrganizationAutomationInventory(
  db: Database,
  input: Scope & { query: InsightsUsageQuery },
  window: { since: Date; until: Date },
  personal: string | null,
): Promise<Pick<InsightsUsageResponse, "automations" | "automationNextCursor">> {
  const subject = currentSessionRlsActorContext()?.subjectId;
  const inventory: NonNullable<InsightsUsageResponse["automations"]> = [];
  const allowed = new Set(input.automationWorkspaceIds ?? []);
  if (!subject || (allowed.size === 0 && !input.automationSharedWorkspaces))
    return { automations: inventory, automationNextCursor: null };
  const [afterWorkspace, afterTask] = input.query.automationCursor?.split(".") ?? [];
  const pageSize = Math.min(50, input.query.limit);
  // The rolling 24 h / 7 d / 30 d windows end at the request's clock.
  const now = input.now.toISOString();
  const selected = input.query.workspaceId && new Set(input.query.workspaceId);
  const workspaces = rows<{ id: string; name: string }>(
    await db.execute(sql`
    select w.id::text,w.name from workspaces w where w.account_id=${input.accountId}::uuid
      ${afterWorkspace ? sql`and w.id>=${afterWorkspace}::uuid` : sql``}
      and (w.id in(select workspace_id from list_organization_workspace_ids(${input.accountId}::uuid))
        or w.id=${personal}::uuid) order by w.id`),
  );
  for (const workspace of workspaces) {
    if (
      (!input.automationSharedWorkspaces && !allowed.has(workspace.id)) ||
      (selected && !selected.has(workspace.id))
    )
      continue;
    const tasks = await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: workspace.id },
      async (scoped) =>
        rows<AutomationInventoryRow>(
          await scoped.execute(sql`
        with page as materialized (
          select id,name,workspace_id,status,schedule,owner_subject_id,created_by_kind,reusable_session_id
          from scheduled_tasks t where t.account_id=${input.accountId}::uuid
            and t.workspace_id=${workspace.id}::uuid and t.deleted_at is null
            and (t.visibility='workspace_shared' or t.owner_subject_id=${subject})
            ${afterTask && workspace.id === afterWorkspace ? sql`and t.id>${afterTask}::uuid` : sql``}
          order by t.id limit ${pageSize + 1 - inventory.length}
        )
        select t.id::text,t.name,t.status,t.owner_subject_id,t.created_by_kind,
          t.reusable_session_id::text as chat_id,
          case when exists(select 1 from scheduled_task_event_settings e
              where e.workspace_id=t.workspace_id and e.task_id=t.id) then 'event'
            when t.schedule->>'type' in ('once','manual') then t.schedule->>'type'
            else 'clock' end as trigger_kind,
          (select count(*)::int from scheduled_task_runs r
            where r.workspace_id=t.workspace_id and r.task_id=t.id
              and r.created_at>=${window.since.toISOString()}::timestamptz
              and r.created_at<${window.until.toISOString()}::timestamptz) as fires,
          runs.last_run_at,runs.runs_24h,runs.failures_24h,runs.runs_7d,runs.failures_7d,
          runs.runs_30d,runs.failures_30d,
          cost.cost_24h::text,cost.cost_7d::text,cost.cost_30d::text
        from page t
        cross join lateral (
          select max(r.created_at) as last_run_at,
            count(*) filter (where r.created_at>=${now}::timestamptz-interval '24 hours')::int as runs_24h,
            count(*) filter (where r.created_at>=${now}::timestamptz-interval '24 hours'
              and r.status='failed')::int as failures_24h,
            count(*) filter (where r.created_at>=${now}::timestamptz-interval '7 days')::int as runs_7d,
            count(*) filter (where r.created_at>=${now}::timestamptz-interval '7 days'
              and r.status='failed')::int as failures_7d,
            count(*) filter (where r.created_at>=${now}::timestamptz-interval '30 days')::int as runs_30d,
            count(*) filter (where r.status='failed')::int as failures_30d
          from scheduled_task_runs r
          where r.workspace_id=t.workspace_id and r.task_id=t.id
            and r.created_at>=${now}::timestamptz-interval '30 days'
        ) runs
        cross join lateral (
          select
            coalesce(sum(f.estimated_provider_cost_micros) filter (
              where f.occurred_at>=${now}::timestamptz-interval '24 hours'),0) as cost_24h,
            coalesce(sum(f.estimated_provider_cost_micros) filter (
              where f.occurred_at>=${now}::timestamptz-interval '7 days'),0) as cost_7d,
            coalesce(sum(f.estimated_provider_cost_micros),0) as cost_30d
          from model_call_facts f
          where f.workspace_id=t.workspace_id and f.scheduled_task_id=t.id
            and f.occurred_at>=${now}::timestamptz-interval '30 days'
        ) cost
        order by t.id`),
        ),
    );
    for (const task of tasks) inventory.push(automationInventoryEntry(task, workspace));
    if (inventory.length > pageSize) break;
  }
  const hasMore = inventory.length > pageSize;
  if (hasMore) inventory.pop();
  const last = inventory.at(-1);
  return {
    automations: inventory,
    automationNextCursor: hasMore && last ? `${last.workspaceId}.${last.id}` : null,
  };
}

function cursorScope(input: Scope & { query: InsightsCallsQuery }): string {
  const { cursor: _, limit: __, ...filters } = input.query;
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.accountId,
        input.workspaceId,
        [...new Set(input.detailsWorkspaceIds ?? [])].sort(),
        input.detailsSharedWorkspaces === true,
        filters,
      ]),
    )
    .digest("hex");
}

export class InvalidInsightsCallsCursorError extends Error {
  constructor() {
    super("Invalid Insights calls cursor for this scope and filters");
    this.name = "InvalidInsightsCallsCursorError";
  }
}

/** Date.parse alone normalizes impossible calendar days and 24:00 into another day. */
function validCursorTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
  )
    return false;
  const parsed = Date.parse(value);
  return (
    Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

/**
 * Private reader keys added to the calls query (migration 1030). The SQL filter
 * ignores them; the reader returns the added fields only when asked, so the
 * previous release keeps receiving the response shape it parses.
 */
const CALLS_READER_FIELDS = { processingGeography: true } as const;

/** Visible details only; cursor and all filters are inside the bounded raw read. */
export async function readInsightsCalls(
  db: Database,
  input: Scope & { query: InsightsCallsQuery },
): Promise<InsightsCallsResponse> {
  if (input.workspaceId !== null && input.query.workspaceId !== undefined)
    throw new Error("Workspace calls do not accept workspace filters");
  const window = insightsUsageWindow(input.query, input.now);
  const scope = cursorScope(input);
  const details = sql`array[${sql.join(
    (input.detailsWorkspaceIds ?? []).map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]`;
  let cursorAt: string | null = null;
  let cursorId: string | null = null;
  if (input.query.cursor !== undefined) {
    try {
      if (input.query.cursor.length > 2048) throw new Error("cursor length");
      const value = JSON.parse(
        Buffer.from(input.query.cursor, "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      if (
        value.v !== 1 ||
        value.scope !== scope ||
        !validCursorTimestamp(value.at) ||
        typeof value.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.id)
      )
        throw new Error("cursor shape");
      cursorAt = value.at;
      cursorId = value.id;
    } catch {
      throw new InvalidInsightsCallsCursorError();
    }
  }
  const calls = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scoped) => {
      await scoped.execute(
        sql`select set_config('statement_timeout','10s',true),set_config('jit','off',true)`,
      );
      const result =
        await scoped.execute(sql`select payload from opengeni_private.insights_scoped_calls_rows(
      ${input.accountId}::uuid,${input.workspaceId}::uuid,${window.since.toISOString()}::timestamptz,${window.until.toISOString()}::timestamptz,
      ${JSON.stringify({ ...input.query, ...CALLS_READER_FIELDS })}::jsonb,${cursorAt}::timestamptz,${cursorId}::uuid,${input.query.limit + 1}::int,
      ${details},${input.detailsSharedWorkspaces === true}::boolean)
      order by (payload->>'occurredAt')::timestamptz desc,payload->>'id' desc limit ${input.query.limit + 1}`);
      return rows<{ payload: InsightsCall }>(result).map((row) => row.payload);
    },
  );
  numericTree(calls);
  const selected = calls.slice(0, input.query.limit);
  const last = selected.at(-1);
  const nextCursor =
    calls.length > input.query.limit && last
      ? Buffer.from(JSON.stringify({ v: 1, scope, at: last.occurredAt, id: last.id })).toString(
          "base64url",
        )
      : null;
  const hidden = await othersPrivateSlackChatIds(
    db,
    input.accountId,
    selected.flatMap(({ workspaceId, sessionId, sessionTitle }) =>
      sessionId !== null && sessionTitle !== null ? [{ workspaceId, sessionId }] : [],
    ),
  );
  for (const call of selected) {
    if (call.sessionId !== null && hidden.has(call.sessionId)) call.sessionTitle = null;
    call.occurredAt = new Date(call.occurredAt).toISOString();
    call.processingGeography ??= null;
  }
  return { calls: selected, nextCursor };
}
