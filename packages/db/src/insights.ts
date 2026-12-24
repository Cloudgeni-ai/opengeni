import { withEffectiveSessionPolicy } from "./session-execution-policy";
import { and, asc, desc, eq, gt, gte, inArray, lt, sql } from "drizzle-orm";
import { parseModelCallProcessingResidency } from "@opengeni/contracts";
import type { Database } from "./database";
import {
  rlsContextForWorkspace,
  withRlsContext,
  withDatabaseMaintenanceLifetime,
} from "./database";
import * as schema from "./schema";
import { othersPrivateSlackChatSql } from "./sessions/private-slack";
import { modelCallTimingColumns, modelCallTimingOrNull } from "./model-call-timing";
import { reconcileModelCallFactPage } from "./model-call-fact-reconciliation";
import { finiteNumberOrNull } from "@opengeni/contracts/values";

export const INSIGHTS_WARM_GROUP_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A chat's title, or null when it is somebody else's private Slack chat. */
const visibleTitle = sql<string | null>`case when ${othersPrivateSlackChatSql(
  {
    workspaceId: sql`${schema.sessions.workspaceId}`,
    rootSessionId: sql`${schema.sessions.rootSessionId}`,
  },
  "rls_actor",
)} then null else ${schema.sessions.title} end`;

export type InsightsTimeWindow = {
  since: Date;
  until: Date;
};

export type ModelCallFactAggregateRow = {
  provider: string;
  model: string;
  billingPath: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  tokenKnownCalls: number;
  cacheKnownCalls: number;
  pricedCostMicros: number;
  estimatedProviderCostMicros: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditCostMicros: number;
  equivalentCreditCostKnownCalls: number;
};

export type WarmGroupAggregate = {
  groupId: string;
  warmSeconds: number;
};

export type LiveWarmLeaseRow = {
  id: string;
  groupId: string;
  backend: string;
  turnHolders: number;
  viewerHolders: number;
  lastMeterAt: Date | null;
};

export type RootSessionDriverRow = {
  rootSessionId: string;
  title: string | null;
  pricedCostMicros: number;
  estimatedProviderCostMicros: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditCostMicros: number;
  equivalentCreditCostKnownCalls: number;
  totalTokens: number;
  cachedTokens: number;
  cacheInputTokens: number;
};

export type ScheduleFactAggregate = {
  scheduledTaskId: string;
  pricedCostMicros: number;
  estimatedProviderCostMicros: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditCostMicros: number;
  equivalentCreditCostKnownCalls: number;
  totalTokens: number;
  cachedTokens: number;
  cacheInputTokens: number;
  calls: number;
  /** Prefer credits whenever any credits-path call exists in the window. */
  billingPath: string;
};

export type ModelCallFacetRow = {
  provider: string;
  model: string;
};

export type ModelContextContributionAggregate = {
  estimatedTokens: number;
  utf8Bytes: number;
  coveredCalls: number;
  totalCalls: number;
  sources: Array<{
    source: string;
    items: number;
    utf8Bytes: number;
    estimatedTokens: number;
    calls: number;
  }>;
};

export type SessionDepthAggregate = {
  depth: number;
  sessions: number;
};

export type FloorSessionRow = {
  id: string;
  title: string | null;
  status: string;
  directControlState: string;
  nestedAgentDepth: number;
  model: string;
  sandboxBackend: string;
  updatedAt: Date;
  createdAt: Date;
};

export type RecentModelCallRow = {
  id: string;
  occurredAt: Date;
  recordedAt: Date;
  sessionId: string;
  sessionTitle: string | null;
  sessionDepth: number | null;
  turnId: string;
  provider: string;
  providerApi: string;
  model: string;
  billingPath: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  pricedCostMicros: number;
  estimatedProviderCostMicros: number | null;
  equivalentCreditCostMicros: number | null;
  pricingSource: string | null;
};

function dayKeyUtc(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function hourKeyUtc(value: Date): string {
  return `${value.toISOString().slice(0, 13)}:00`;
}

export type ModelCallFactSeriesAggregate = {
  costMicros: number;
  estimatedProviderCostMicros: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditCostMicros: number;
  equivalentCreditCostKnownCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  tokenKnownCalls: number;
  cacheKnownCalls: number;
  calls: number;
};

export async function listLiveWarmLeases(
  db: Database,
  workspaceId: string,
): Promise<LiveWarmLeaseRow[]> {
  const context = await rlsContextForWorkspace(db, workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        id: schema.sandboxLeases.id,
        groupId: schema.sandboxLeases.sandboxGroupId,
        backend: schema.sandboxLeases.backend,
        turnHolders: schema.sandboxLeases.turnHolders,
        viewerHolders: schema.sandboxLeases.viewerHolders,
        lastMeterAt: schema.sandboxLeases.lastMeterAt,
      })
      .from(schema.sandboxLeases)
      // A shared child may use an invisible parent's box. It cannot attest
      // that group's identity; require the visible session owning the group.
      .innerJoin(
        schema.sessions,
        and(
          eq(schema.sessions.accountId, schema.sandboxLeases.accountId),
          eq(schema.sessions.workspaceId, schema.sandboxLeases.workspaceId),
          eq(schema.sessions.id, schema.sandboxLeases.sandboxGroupId),
          sql`(${schema.sessions.sandboxGroupId} is null or ${schema.sessions.sandboxGroupId} = ${schema.sessions.id})`,
        ),
      )
      .where(
        and(
          eq(schema.sandboxLeases.workspaceId, workspaceId),
          // Only ready warm boxes — warming leases are not yet idle/usable compute.
          eq(schema.sandboxLeases.liveness, "warm"),
        ),
      )
      .orderBy(desc(schema.sandboxLeases.updatedAt));
    return rows.map((row) => ({
      id: row.id,
      groupId: row.groupId,
      backend: row.backend,
      turnHolders: row.turnHolders,
      viewerHolders: row.viewerHolders,
      lastMeterAt: row.lastMeterAt,
    }));
  });
}

export async function countSessionsAttachedToGroups(
  db: Database,
  workspaceId: string,
  groupIds: string[],
): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const context = await rlsContextForWorkspace(db, workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        groupId: schema.sessions.sandboxGroupId,
        n: sql<number>`count(*)::int`,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          inArray(schema.sessions.sandboxGroupId, groupIds),
        ),
      )
      .groupBy(schema.sessions.sandboxGroupId);
    return new Map(
      rows
        .filter((row): row is { groupId: string; n: number } => typeof row.groupId === "string")
        .map((row) => [row.groupId, Number(row.n)]),
    );
  });
}

export async function countScheduledTaskFires(
  db: Database,
  input: InsightsTimeWindow & { workspaceId: string; taskIds: string[] },
): Promise<Map<string, number>> {
  if (input.taskIds.length === 0) return new Map();
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        taskId: schema.scheduledTaskRuns.taskId,
        n: sql<number>`count(*)::int`,
      })
      .from(schema.scheduledTaskRuns)
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
          inArray(schema.scheduledTaskRuns.taskId, input.taskIds),
          gte(schema.scheduledTaskRuns.createdAt, input.since),
          lt(schema.scheduledTaskRuns.createdAt, input.until),
        ),
      )
      .groupBy(schema.scheduledTaskRuns.taskId);
    return new Map(rows.map((row) => [row.taskId, Number(row.n)]));
  });
}

export async function aggregateSessionDepth(
  db: Database,
  workspaceId: string,
): Promise<{
  buckets: SessionDepthAggregate[];
  sessionsTouched: number;
  rootSessions: number;
  deepestDepth: number;
  deepestSessionId: string | null;
  deepestSessionTitle: string;
  avgDepth: number;
  goalsActive: number;
  goalsCompleted: number;
}> {
  const context = await rlsContextForWorkspace(db, workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    // One grouped pass over the workspace's sessions yields every count the
    // summary needs; the totals, root count, deepest depth, and mean are
    // derived from the buckets instead of rescanning a wide sessions heap.
    const buckets = (
      await scopedDb
        .select({
          depth: schema.sessions.nestedAgentDepth,
          sessions: sql<number>`count(*)::int`,
        })
        .from(schema.sessions)
        .where(eq(schema.sessions.workspaceId, workspaceId))
        .groupBy(schema.sessions.nestedAgentDepth)
        .orderBy(schema.sessions.nestedAgentDepth)
    ).map((row) => ({ depth: row.depth, sessions: Number(row.sessions) }));
    const sessionsTouched = buckets.reduce((sum, bucket) => sum + bucket.sessions, 0);
    const rootSessions = buckets.find((bucket) => bucket.depth === 0)?.sessions ?? 0;
    const deepestDepth = buckets.reduce((max, bucket) => Math.max(max, bucket.depth), 0);
    const avgDepth =
      sessionsTouched > 0
        ? buckets.reduce((sum, bucket) => sum + bucket.depth * bucket.sessions, 0) / sessionsTouched
        : 0;
    const [deepest] =
      sessionsTouched > 0
        ? await scopedDb
            .select({
              id: schema.sessions.id,
              title: visibleTitle,
              depth: schema.sessions.nestedAgentDepth,
            })
            .from(schema.sessions)
            .innerJoin(
              schema.sessionEventCursors,
              and(
                eq(schema.sessionEventCursors.workspaceId, schema.sessions.workspaceId),
                eq(schema.sessionEventCursors.sessionId, schema.sessions.id),
              ),
            )
            .where(
              and(
                eq(schema.sessions.workspaceId, workspaceId),
                eq(schema.sessions.nestedAgentDepth, deepestDepth),
              ),
            )
            .orderBy(desc(schema.sessionEventCursors.activityAt))
            .limit(1)
        : [];
    const [goals] = await scopedDb
      .select({
        active: sql<number>`count(*) filter (where ${schema.sessionGoals.status} = 'active')::int`,
        completed: sql<number>`count(*) filter (where ${schema.sessionGoals.status} = 'completed')::int`,
      })
      .from(schema.sessionGoals)
      .where(eq(schema.sessionGoals.workspaceId, workspaceId));
    return {
      buckets,
      sessionsTouched,
      rootSessions,
      deepestDepth,
      deepestSessionId: deepest?.id ?? null,
      deepestSessionTitle: deepest?.title?.trim() || "",
      avgDepth,
      goalsActive: Number(goals?.active ?? 0),
      goalsCompleted: Number(goals?.completed ?? 0),
    };
  });
}

export async function listFloorSessions(
  db: Database,
  workspaceId: string,
  limit = 24,
): Promise<FloorSessionRow[]> {
  const context = await rlsContextForWorkspace(db, workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        id: schema.sessions.id,
        title: visibleTitle,
        status: schema.sessions.status,
        directControlState: schema.sessions.directControlState,
        nestedAgentDepth: schema.sessions.nestedAgentDepth,
        model: schema.sessions.model,
        reasoningEffort: schema.sessions.reasoningEffort,
        latencyMode: schema.sessions.latencyMode,
        sandboxBackend: schema.sessions.sandboxBackend,
        // The session's activity lives on its event cursor (1878).
        updatedAt:
          sql<Date>`coalesce(${schema.sessionEventCursors.activityAt}, ${schema.sessions.updatedAt})`.mapWith(
            schema.sessions.updatedAt,
          ),
        createdAt: schema.sessions.createdAt,
      })
      .from(schema.sessions)
      .innerJoin(
        schema.sessionEventCursors,
        and(
          eq(schema.sessionEventCursors.workspaceId, schema.sessions.workspaceId),
          eq(schema.sessionEventCursors.sessionId, schema.sessions.id),
        ),
      )
      .where(eq(schema.sessions.workspaceId, workspaceId))
      .orderBy(desc(schema.sessionEventCursors.activityAt))
      .limit(limit);
    return await withEffectiveSessionPolicy(scopedDb, workspaceId, rows);
  });
}

export async function countOnlineMachines(
  db: Database,
  workspaceId: string,
  heartbeatFreshMs: number,
  now = new Date(),
): Promise<number> {
  const context = await rlsContextForWorkspace(db, workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const cutoff = new Date(now.getTime() - heartbeatFreshMs);
    const [{ n } = { n: 0 }] = await scopedDb
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.enrollments)
      .where(
        and(
          eq(schema.enrollments.workspaceId, workspaceId),
          eq(schema.enrollments.kind, "machine"),
          eq(schema.enrollments.status, "active"),
          gte(schema.enrollments.lastSeenAt, cutoff),
        ),
      );
    return Number(n);
  });
}

export function enumerateUtcDays(since: Date, until: Date): string[] {
  const days: string[] = [];
  const cursor = new Date(
    Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()),
  );
  const end = until.getTime();
  while (cursor.getTime() < end) {
    days.push(dayKeyUtc(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

export function enumerateUtcHours(since: Date, until: Date): string[] {
  const hours: string[] = [];
  const cursor = new Date(since);
  cursor.setUTCMinutes(0, 0, 0);
  const end = until.getTime();
  while (cursor.getTime() < end) {
    hours.push(hourKeyUtc(cursor));
    cursor.setUTCHours(cursor.getUTCHours() + 1);
  }
  return hours;
}

type ModelUsageEventRow = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string | null;
  turnAttemptId: string | null;
  payload: unknown;
  occurredAt: Date;
};

/**
 * Rebuild one fact from its durable `agent.model.usage` event. Idempotent: an
 * existing (workspace, turn, source_key) fact is left untouched.
 */
async function insertModelCallFactFromUsageEvent(
  scopedDb: Database,
  workspaceId: string,
  event: ModelUsageEventRow,
): Promise<boolean> {
  if (!event.turnId) return false;
  const payload =
    event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
      ? (event.payload as Record<string, unknown>)
      : null;
  if (!payload) return false;
  const sourceKey = typeof payload.sourceKey === "string" ? payload.sourceKey : null;
  const provider = typeof payload.provider === "string" ? payload.provider : null;
  const providerApi = typeof payload.providerApi === "string" ? payload.providerApi : null;
  const model = typeof payload.model === "string" ? payload.model : null;
  if (!sourceKey || !provider || !providerApi || !model) return false;
  // Durable annotations are frozen observations, never recomputed prices.
  const safeMicros = (value: unknown): number | null =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const durableEstimate = safeMicros(payload.estimatedProviderCostMicros);
  const durablePricingSource =
    payload.pricingSource === "configured_list_price" ||
    payload.pricingSource === "gateway_reported"
      ? payload.pricingSource
      : null;
  const estimate = durablePricingSource === null ? null : durableEstimate;
  const classPayload =
    payload.listByClassMicros !== null &&
    typeof payload.listByClassMicros === "object" &&
    !Array.isArray(payload.listByClassMicros)
      ? (payload.listByClassMicros as Record<string, unknown>)
      : null;
  const classValues = ["uncachedInput", "cacheRead", "cacheWrite", "output"].map((key) =>
    safeMicros(classPayload?.[key]),
  );
  const capturedClasses =
    estimate !== null &&
    classValues.every((value) => value !== null) &&
    classValues.reduce<bigint>((total, value) => total + BigInt(value ?? 0), 0n) ===
      BigInt(estimate);
  const upstreamProvider =
    typeof payload.upstreamProvider === "string" &&
    /^[a-z0-9][a-z0-9-]{0,63}$/.test(payload.upstreamProvider)
      ? payload.upstreamProvider
      : null;
  const durableBillingPath =
    payload.billingPath === "external" || payload.billingPath === "opengeni_credits"
      ? payload.billingPath
      : null;

  const sourceResourceId = `${event.turnId}:${sourceKey}`;
  const [cost] = await scopedDb
    .select({ quantity: schema.usageEvents.quantity })
    .from(schema.usageEvents)
    .where(
      and(
        eq(schema.usageEvents.workspaceId, workspaceId),
        eq(schema.usageEvents.eventType, "model.cost"),
        eq(schema.usageEvents.sourceResourceId, sourceResourceId),
      ),
    )
    .limit(1);
  const [tokenRow] = await scopedDb
    .select({ id: schema.usageEvents.id })
    .from(schema.usageEvents)
    .where(
      and(
        eq(schema.usageEvents.workspaceId, workspaceId),
        eq(schema.usageEvents.eventType, "model.tokens"),
        eq(schema.usageEvents.sourceResourceId, sourceResourceId),
      ),
    )
    .limit(1);

  // New usage events carry the accepted billing authority because a
  // deployment-funded free call legitimately writes both model.tokens
  // and model.cost=0. Older events predate that field: their external
  // subscription/workspace calls wrote cost=0 without tokens, while
  // zero-token credits calls wrote neither.
  const pricedCostMicros = cost ? Number(cost.quantity) : 0;
  const billingPath =
    durableBillingPath ??
    (cost != null && pricedCostMicros === 0 && !tokenRow ? "external" : "opengeni_credits");

  const [turn] = await scopedDb
    .select({
      source: schema.sessionTurns.source,
      initiatorKind: schema.sessionTurns.initiatorKind,
      initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
      initiatorContext: schema.sessionTurns.initiatorContext,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.id, event.turnId),
      ),
    )
    .limit(1);

  let scheduledTaskId: string | null = null;
  const runIds =
    turn?.initiatorContext &&
    typeof turn.initiatorContext === "object" &&
    !Array.isArray(turn.initiatorContext) &&
    Array.isArray((turn.initiatorContext as Record<string, unknown>).scheduledRunIds)
      ? ((turn.initiatorContext as Record<string, unknown>).scheduledRunIds as unknown[]).filter(
          (value): value is string => typeof value === "string",
        )
      : [];
  if (runIds.length > 0) {
    const [run] = await scopedDb
      .select({ taskId: schema.scheduledTaskRuns.taskId })
      .from(schema.scheduledTaskRuns)
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, workspaceId),
          inArray(schema.scheduledTaskRuns.id, runIds),
        ),
      )
      .orderBy(schema.scheduledTaskRuns.createdAt)
      .limit(1);
    scheduledTaskId = run?.taskId ?? null;
  }

  const insertedRows = await scopedDb
    .insert(schema.modelCallFacts)
    .values({
      accountId: event.accountId,
      workspaceId: event.workspaceId,
      sessionId: event.sessionId,
      turnId: event.turnId,
      turnAttemptId: event.turnAttemptId,
      sourceKey,
      provider: upstreamProvider ?? provider,
      providerApi,
      model,
      billingPath,
      turnSource: turn?.source ?? null,
      initiatorKind: turn?.initiatorKind ?? null,
      initiatorSubjectId: turn?.initiatorSubjectId ?? null,
      scheduledTaskId,
      inputTokens: finiteNumberOrNull(payload.inputTokens),
      outputTokens: finiteNumberOrNull(payload.outputTokens),
      cachedTokens: finiteNumberOrNull(payload.cachedTokens),
      cacheWriteTokens: finiteNumberOrNull(payload.cacheWriteTokens),
      reasoningTokens: finiteNumberOrNull(payload.reasoningTokens),
      totalTokens:
        finiteNumberOrNull(payload.inputTokens) !== null ||
        finiteNumberOrNull(payload.outputTokens) !== null
          ? (finiteNumberOrNull(payload.inputTokens) ?? 0) +
            (finiteNumberOrNull(payload.outputTokens) ?? 0)
          : null,
      pricedCostMicros,
      estimatedProviderCostMicros: estimate,
      equivalentCreditCostMicros:
        estimate === null ? null : safeMicros(payload.equivalentCreditCostMicros),
      pricingSource: estimate === null ? null : durablePricingSource,
      listUncachedInputCostMicros: capturedClasses ? classValues[0]! : null,
      listCacheReadCostMicros: capturedClasses ? classValues[1]! : null,
      listCacheWriteCostMicros: capturedClasses ? classValues[2]! : null,
      listOutputCostMicros: capturedClasses ? classValues[3]! : null,
      listCostIsApprox: capturedClasses ? payload.listByClassApprox === true : null,
      ...modelCallTimingColumns(modelCallTimingOrNull(payload.timing)),
      // The event's recorded route residency; events from before calls
      // carried one rebuild a null (recorded before), never a guessed value.
      processingResidency: parseModelCallProcessingResidency(payload.processingResidency),
      occurredAt: event.occurredAt,
      connectionId:
        provider === "codex-subscription"
          ? await repairedCodexFactConnectionId(scopedDb, workspaceId, event)
          : null,
    })
    .onConflictDoNothing({
      target: [
        schema.modelCallFacts.workspaceId,
        schema.modelCallFacts.turnId,
        schema.modelCallFacts.sourceKey,
      ],
    })
    .returning({ id: schema.modelCallFacts.id });
  return insertedRows.length > 0;
}

/**
 * The shared-core connection that served a repaired Codex call (M3 PR 3):
 * the account the same turn attempt recorded in `codex.credential.selected`
 * (one connection per attempt; a re-placement starts a new attempt), resolved
 * through the provider's aliases to its canonical id. Read under the caller's
 * row security, so a connection this workspace cannot see (a personal one)
 * is not attributed and the fact keeps a NULL `connection_id`.
 */
async function repairedCodexFactConnectionId(
  scopedDb: Database,
  workspaceId: string,
  event: ModelUsageEventRow,
): Promise<string | null> {
  if (!event.turnAttemptId || !event.turnId) return null;
  const [row] = await scopedDb.execute<{ id: string | null }>(sql`
    select coalesce(direct.id, alias.connection_id)::text as id
    from ${schema.sessionEvents} selected
    left join subscription_connections direct
      on direct.account_id = selected.account_id and direct.provider = 'codex'
     and direct.id::text = selected.payload->>'credentialId'
    left join subscription_connection_aliases alias
      on alias.account_id = selected.account_id and alias.provider = 'codex'
     and alias.alias_connection_id::text = selected.payload->>'credentialId'
    where selected.workspace_id = ${workspaceId}::uuid
      and selected.turn_id = ${event.turnId}::uuid
      and selected.turn_attempt_id = ${event.turnAttemptId}::uuid
      and selected.type = 'codex.credential.selected'
      and selected.occurred_at <= ${new Date(event.occurredAt).toISOString()}::timestamptz
    order by selected.sequence desc
    limit 1
  `);
  return row?.id ?? null;
}

/**
 * Idempotent YTD backfill from authoritative agent.model.usage into model_call_facts.
 * Never rewrites billing rows or existing live facts (onConflictDoNothing).
 * Commits in bounded batches so a long YTD run cannot pin one multi-hour txn.
 */
export async function backfillModelCallFactsFromSessionEvents(
  db: Database,
  input: {
    workspaceId: string;
    since: Date;
    until?: Date;
    limit?: number;
    batchSize?: number;
  },
): Promise<{ considered: number; upserted: number }> {
  const until = input.until ?? new Date();
  const limit = input.limit ?? 50_000;
  const batchSize = Math.max(1, Math.min(input.batchSize ?? 500, limit));
  const context = await rlsContextForWorkspace(db, input.workspaceId);

  let considered = 0;
  let upserted = 0;
  let cursorOccurredAt = input.since.toISOString();
  let cursorId = "00000000-0000-0000-0000-000000000000";

  while (considered < limit) {
    const remaining = limit - considered;
    const page = await withRlsContext(db, context, async (scopedDb) => {
      return await scopedDb
        .select({
          id: schema.sessionEvents.id,
          accountId: schema.sessionEvents.accountId,
          workspaceId: schema.sessionEvents.workspaceId,
          sessionId: schema.sessionEvents.sessionId,
          turnId: schema.sessionEvents.turnId,
          turnAttemptId: schema.sessionEvents.turnAttemptId,
          payload: schema.sessionEvents.payload,
          occurredAt: schema.sessionEvents.occurredAt,
          cursorOccurredAt: sql<string>`${schema.sessionEvents.occurredAt}::text`,
        })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.type, "agent.model.usage"),
            eq(schema.sessionEvents.turnAssociation, "current"),
            lt(schema.sessionEvents.occurredAt, until),
            sql`${schema.sessionEvents.turnId} is not null`,
            // Keyset on (occurred_at, id) so same-millisecond bursts cannot be skipped.
            sql`(${schema.sessionEvents.occurredAt}, ${schema.sessionEvents.id}) > (${cursorOccurredAt}::timestamptz, ${cursorId}::uuid)`,
          ),
        )
        .orderBy(schema.sessionEvents.occurredAt, schema.sessionEvents.id)
        .limit(Math.min(batchSize, remaining));
    });
    if (page.length === 0) break;
    considered += page.length;
    const last = page[page.length - 1]!;
    cursorOccurredAt = last.cursorOccurredAt;
    cursorId = last.id;

    const batchUpserted = await withRlsContext(db, context, async (scopedDb) => {
      let inserted = 0;
      for (const event of page) {
        if (await insertModelCallFactFromUsageEvent(scopedDb, input.workspaceId, event)) {
          inserted += 1;
        }
      }
      return inserted;
    });
    upserted += batchUpserted;
    if (page.length < Math.min(batchSize, remaining)) break;
  }

  return { considered, upserted };
}

/** One ordered page of workspace ids for global maintenance sweeps. */
export async function listWorkspaceIdsAfter(
  db: Database,
  input: {
    afterId: string | null;
    limit: number;
    signal?: AbortSignal;
    deadlineAtMs?: number;
  },
): Promise<string[]> {
  if (input.signal)
    return withDatabaseMaintenanceLifetime(
      db,
      {
        signal: input.signal,
        ...(input.deadlineAtMs === undefined ? {} : { deadlineAtMs: input.deadlineAtMs }),
      },
      (scoped) => listWorkspaceIdsAfter(scoped, { afterId: input.afterId, limit: input.limit }),
    );
  const rows = await db
    .select({ id: schema.workspaces.id })
    .from(schema.workspaces)
    .where(input.afterId ? gt(schema.workspaces.id, input.afterId) : undefined)
    .orderBy(asc(schema.workspaces.id))
    .limit(Math.max(1, Math.min(input.limit, 1_000)));
  return rows.map((row) => row.id);
}

export type ModelCallFactReconciliation = {
  /** Missing calls resolved (repaired or unrepairable) in this page. */
  missing: number;
  /** Missing facts rebuilt from their durable `agent.model.usage` event. */
  repaired: number;
  /** Missing facts not rebuilt: no usable durable usage event (or a concurrent writer won). */
  unrepaired: number;
  /** True while the persisted ledger/event scan has further pages. */
  truncated: boolean;
};

/**
 * Advance one durable ledger/event page, repairing exact missing (turn, source
 * key) facts. `limit` bounds scanned input, not only returned gaps. Repeated
 * calls finish the persisted window before beginning the requested new one.
 * Never rewrites the ledger or an existing fact.
 */
export async function reconcileModelCallFacts(
  db: Database,
  input: {
    workspaceId: string;
    since: Date;
    until: Date;
    limit?: number;
    signal?: AbortSignal;
    deadlineAtMs?: number;
  },
): Promise<ModelCallFactReconciliation> {
  if (input.signal)
    return withDatabaseMaintenanceLifetime(
      db,
      {
        signal: input.signal,
        ...(input.deadlineAtMs === undefined ? {} : { deadlineAtMs: input.deadlineAtMs }),
      },
      (scoped) => reconcileModelCallFactPage(scoped, input, insertModelCallFactFromUsageEvent),
    );
  return reconcileModelCallFactPage(db, input, insertModelCallFactFromUsageEvent);
}
