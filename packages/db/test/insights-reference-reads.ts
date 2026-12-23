/** One plain query per number. The bundle reads are compared with these. */
import { and, desc, eq, gt, gte, inArray, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { rlsContextForWorkspace, withRlsContext, type Database } from "../src/database";
import * as schema from "../src/schema";
import {
  INSIGHTS_WARM_GROUP_UUID_RE,
  type InsightsTimeWindow,
  type ModelCallFactAggregateRow,
  type WarmGroupAggregate,
  type RootSessionDriverRow,
  type ScheduleFactAggregate,
  type ModelCallFacetRow,
  type ModelContextContributionAggregate,
  type RecentModelCallRow,
  type ModelCallFactSeriesAggregate,
} from "../src/insights";

function insightsDate(value: unknown, field: string): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`Workspace Insights returned an invalid ${field}`);
  }
  return date;
}

function insightsNumber(value: unknown, field: string): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`Workspace Insights returned an invalid ${field}`);
  }
  return number;
}

function insightsNullableNumber(value: unknown, field: string): number | null {
  return value === null ? null : insightsNumber(value, field);
}

function visibleUsageEventsSource(input: InsightsTimeWindow & { workspaceId: string }) {
  const usageEvents = alias(schema.usageEvents, "insights_visible_usage_events");
  return {
    usageEvents,
    source: sql`opengeni_private.visible_workspace_insights_usage_events(
      ${input.workspaceId},
      ${input.since.toISOString()}::timestamp with time zone,
      ${input.until.toISOString()}::timestamp with time zone
    ) "insights_visible_usage_events"`,
  };
}

function visibleUsageEventsSinceSource(input: { workspaceId: string; since: Date }) {
  const usageEvents = alias(schema.usageEvents, "insights_visible_usage_events_since");
  return {
    usageEvents,
    source: sql`opengeni_private.visible_workspace_insights_usage_events(
      ${input.workspaceId},
      ${input.since.toISOString()}::timestamp with time zone,
      'infinity'::timestamp with time zone
    ) "insights_visible_usage_events_since"`,
  };
}

function visibleModelCallFactsSource(input: InsightsTimeWindow & { workspaceId: string }) {
  const modelCallFacts = alias(schema.modelCallFacts, "insights_visible_model_call_facts");
  return {
    modelCallFacts,
    source: sql`opengeni_private.visible_workspace_insights_model_call_facts(
      ${input.workspaceId},
      ${input.since.toISOString()}::timestamp with time zone,
      ${input.until.toISOString()}::timestamp with time zone
    ) "insights_visible_model_call_facts"`,
  };
}

export async function sumUsageQuantityInRange(
  db: Database,
  input: {
    workspaceId: string;
    eventType: string;
    since: Date;
    until: Date;
  },
): Promise<number> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { usageEvents, source } = visibleUsageEventsSource(input);
    const [{ total } = { total: 0 }] = await scopedDb
      .select({
        total: sql<number>`coalesce(sum(${usageEvents.quantity}), 0)`,
      })
      .from(source)
      .where(
        and(
          eq(usageEvents.workspaceId, input.workspaceId),
          eq(usageEvents.eventType, input.eventType),
          gte(usageEvents.occurredAt, input.since),
          lt(usageEvents.occurredAt, input.until),
        ),
      );
    return Number(total);
  });
}

/** Preserve the existing strictly-after boundary used by monthly cap meters. */
export async function sumUsageQuantitySinceForInsights(
  db: Database,
  input: {
    workspaceId: string;
    eventType: string;
    since: Date;
  },
): Promise<number> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { usageEvents, source } = visibleUsageEventsSinceSource(input);
    const [{ total } = { total: 0 }] = await scopedDb
      .select({
        total: sql<number>`coalesce(sum(${usageEvents.quantity}), 0)`,
      })
      .from(source)
      .where(
        and(
          eq(usageEvents.workspaceId, input.workspaceId),
          eq(usageEvents.eventType, input.eventType),
          gt(usageEvents.occurredAt, input.since),
        ),
      );
    return Number(total);
  });
}

async function sumUsageQuantityByBucket(
  db: Database,
  input: {
    workspaceId: string;
    eventType: string;
    since: Date;
    until: Date;
  },
  granularity: "day" | "hour",
): Promise<Map<string, number>> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { usageEvents, source } = visibleUsageEventsSource(input);
    const bucket =
      granularity === "hour"
        ? sql<string>`to_char(date_trunc('hour', ${usageEvents.occurredAt} at time zone 'UTC'), 'YYYY-MM-DD"T"HH24:00')`
        : sql<string>`to_char(date_trunc('day', ${usageEvents.occurredAt} at time zone 'UTC'), 'YYYY-MM-DD')`;
    const bucketGroup =
      granularity === "hour"
        ? sql`date_trunc('hour', ${usageEvents.occurredAt} at time zone 'UTC')`
        : sql`date_trunc('day', ${usageEvents.occurredAt} at time zone 'UTC')`;
    const rows = await scopedDb
      .select({
        bucket,
        total: sql<number>`coalesce(sum(${usageEvents.quantity}), 0)`,
      })
      .from(source)
      .where(
        and(
          eq(usageEvents.workspaceId, input.workspaceId),
          eq(usageEvents.eventType, input.eventType),
          gte(usageEvents.occurredAt, input.since),
          lt(usageEvents.occurredAt, input.until),
        ),
      )
      .groupBy(bucketGroup);
    return new Map(rows.map((row) => [row.bucket, Number(row.total)]));
  });
}

export async function sumUsageQuantityByDay(
  db: Database,
  input: {
    workspaceId: string;
    eventType: string;
    since: Date;
    until: Date;
  },
): Promise<Map<string, number>> {
  return await sumUsageQuantityByBucket(db, input, "day");
}

export async function sumUsageQuantityByHour(
  db: Database,
  input: {
    workspaceId: string;
    eventType: string;
    since: Date;
    until: Date;
  },
): Promise<Map<string, number>> {
  return await sumUsageQuantityByBucket(db, input, "hour");
}

export async function aggregateModelCallFacts(
  db: Database,
  input: {
    workspaceId: string;
    since: Date;
    until: Date;
    provider?: string | null;
    model?: string | null;
  },
): Promise<ModelCallFactAggregateRow[]> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { modelCallFacts, source } = visibleModelCallFactsSource(input);
    const clauses = [
      eq(modelCallFacts.workspaceId, input.workspaceId),
      gte(modelCallFacts.occurredAt, input.since),
      lt(modelCallFacts.occurredAt, input.until),
      ...(input.provider ? [eq(modelCallFacts.provider, input.provider)] : []),
      ...(input.model ? [eq(modelCallFacts.model, input.model)] : []),
    ];
    const rows = await scopedDb
      .select({
        provider: sql<string>`${modelCallFacts.provider}`,
        model: sql<string>`${modelCallFacts.model}`,
        billingPath: sql<string>`${modelCallFacts.billingPath}`,
        calls: sql<number>`count(*)::int`,
        inputTokens: sql<number>`coalesce(sum(${modelCallFacts.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${modelCallFacts.outputTokens}), 0)`,
        cachedTokens: sql<number>`coalesce(sum(${modelCallFacts.cachedTokens}), 0)`,
        cacheInputTokens: sql<number>`coalesce(sum(${modelCallFacts.inputTokens}) filter (where ${modelCallFacts.cachedTokens} is not null and ${modelCallFacts.inputTokens} is not null), 0)`,
        cacheWriteTokens: sql<number>`coalesce(sum(${modelCallFacts.cacheWriteTokens}), 0)`,
        reasoningTokens: sql<number>`coalesce(sum(${modelCallFacts.reasoningTokens}), 0)`,
        totalTokens: sql<number>`coalesce(sum(${modelCallFacts.totalTokens}), 0)`,
        tokenKnownCalls: sql<number>`count(${modelCallFacts.totalTokens})::int`,
        cacheKnownCalls: sql<number>`count(*) filter (where ${modelCallFacts.cachedTokens} is not null and ${modelCallFacts.inputTokens} is not null)::int`,
        pricedCostMicros: sql<number>`coalesce(sum(${modelCallFacts.pricedCostMicros}) filter (where ${modelCallFacts.billingPath} = 'opengeni_credits'), 0)`,
        estimatedProviderCostMicros: sql<number>`coalesce(sum(${modelCallFacts.estimatedProviderCostMicros}), 0)`,
        estimatedProviderCostKnownCalls: sql<number>`count(${modelCallFacts.estimatedProviderCostMicros})::int`,
        equivalentCreditCostMicros: sql<number>`coalesce(sum(${modelCallFacts.equivalentCreditCostMicros}), 0)`,
        equivalentCreditCostKnownCalls: sql<number>`count(${modelCallFacts.equivalentCreditCostMicros})::int`,
      })
      .from(source)
      .where(and(...clauses))
      .groupBy(modelCallFacts.provider, modelCallFacts.model, modelCallFacts.billingPath);
    return rows.map((row) => ({
      provider: row.provider,
      model: row.model,
      billingPath: row.billingPath,
      calls: Number(row.calls),
      inputTokens: Number(row.inputTokens),
      outputTokens: Number(row.outputTokens),
      cachedTokens: Number(row.cachedTokens),
      cacheInputTokens: Number(row.cacheInputTokens),
      cacheWriteTokens: Number(row.cacheWriteTokens),
      reasoningTokens: Number(row.reasoningTokens),
      totalTokens: Number(row.totalTokens),
      tokenKnownCalls: Number(row.tokenKnownCalls),
      cacheKnownCalls: Number(row.cacheKnownCalls),
      pricedCostMicros: Number(row.pricedCostMicros),
      estimatedProviderCostMicros: Number(row.estimatedProviderCostMicros),
      estimatedProviderCostKnownCalls: Number(row.estimatedProviderCostKnownCalls),
      equivalentCreditCostMicros: Number(row.equivalentCreditCostMicros),
      equivalentCreditCostKnownCalls: Number(row.equivalentCreditCostKnownCalls),
    }));
  });
}

async function aggregateModelCallFactsByBucket(
  db: Database,
  input: {
    workspaceId: string;
    since: Date;
    until: Date;
    provider?: string | null;
    model?: string | null;
  },
  granularity: "day" | "hour",
): Promise<Map<string, ModelCallFactSeriesAggregate>> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { modelCallFacts, source } = visibleModelCallFactsSource(input);
    const clauses = [
      eq(modelCallFacts.workspaceId, input.workspaceId),
      gte(modelCallFacts.occurredAt, input.since),
      lt(modelCallFacts.occurredAt, input.until),
      ...(input.provider ? [eq(modelCallFacts.provider, input.provider)] : []),
      ...(input.model ? [eq(modelCallFacts.model, input.model)] : []),
    ];
    const bucket =
      granularity === "hour"
        ? sql<string>`to_char(date_trunc('hour', ${modelCallFacts.occurredAt} at time zone 'UTC'), 'YYYY-MM-DD"T"HH24:00')`
        : sql<string>`to_char(date_trunc('day', ${modelCallFacts.occurredAt} at time zone 'UTC'), 'YYYY-MM-DD')`;
    const bucketGroup =
      granularity === "hour"
        ? sql`date_trunc('hour', ${modelCallFacts.occurredAt} at time zone 'UTC')`
        : sql`date_trunc('day', ${modelCallFacts.occurredAt} at time zone 'UTC')`;
    const rows = await scopedDb
      .select({
        bucket,
        costMicros: sql<number>`coalesce(sum(${modelCallFacts.pricedCostMicros}) filter (where ${modelCallFacts.billingPath} = 'opengeni_credits'), 0)`,
        estimatedProviderCostMicros: sql<number>`coalesce(sum(${modelCallFacts.estimatedProviderCostMicros}), 0)`,
        estimatedProviderCostKnownCalls: sql<number>`count(${modelCallFacts.estimatedProviderCostMicros})::int`,
        equivalentCreditCostMicros: sql<number>`coalesce(sum(${modelCallFacts.equivalentCreditCostMicros}), 0)`,
        equivalentCreditCostKnownCalls: sql<number>`count(${modelCallFacts.equivalentCreditCostMicros})::int`,
        inputTokens: sql<number>`coalesce(sum(${modelCallFacts.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${modelCallFacts.outputTokens}), 0)`,
        cachedTokens: sql<number>`coalesce(sum(${modelCallFacts.cachedTokens}), 0)`,
        cacheInputTokens: sql<number>`coalesce(sum(${modelCallFacts.inputTokens}) filter (where ${modelCallFacts.cachedTokens} is not null and ${modelCallFacts.inputTokens} is not null), 0)`,
        cacheWriteTokens: sql<number>`coalesce(sum(${modelCallFacts.cacheWriteTokens}), 0)`,
        reasoningTokens: sql<number>`coalesce(sum(${modelCallFacts.reasoningTokens}), 0)`,
        totalTokens: sql<number>`coalesce(sum(${modelCallFacts.totalTokens}), 0)`,
        tokenKnownCalls: sql<number>`count(${modelCallFacts.totalTokens})::int`,
        cacheKnownCalls: sql<number>`count(*) filter (where ${modelCallFacts.cachedTokens} is not null and ${modelCallFacts.inputTokens} is not null)::int`,
        calls: sql<number>`count(*)::int`,
      })
      .from(source)
      .where(and(...clauses))
      .groupBy(bucketGroup);
    return new Map(
      rows.map((row) => [
        row.bucket,
        {
          costMicros: Number(row.costMicros),
          estimatedProviderCostMicros: Number(row.estimatedProviderCostMicros),
          estimatedProviderCostKnownCalls: Number(row.estimatedProviderCostKnownCalls),
          equivalentCreditCostMicros: Number(row.equivalentCreditCostMicros),
          equivalentCreditCostKnownCalls: Number(row.equivalentCreditCostKnownCalls),
          inputTokens: Number(row.inputTokens),
          outputTokens: Number(row.outputTokens),
          cachedTokens: Number(row.cachedTokens),
          cacheInputTokens: Number(row.cacheInputTokens),
          cacheWriteTokens: Number(row.cacheWriteTokens),
          reasoningTokens: Number(row.reasoningTokens),
          totalTokens: Number(row.totalTokens),
          tokenKnownCalls: Number(row.tokenKnownCalls),
          cacheKnownCalls: Number(row.cacheKnownCalls),
          calls: Number(row.calls),
        },
      ]),
    );
  });
}

export async function aggregateModelCallFactsByDay(
  db: Database,
  input: {
    workspaceId: string;
    since: Date;
    until: Date;
    provider?: string | null;
    model?: string | null;
  },
): Promise<Map<string, ModelCallFactSeriesAggregate>> {
  return await aggregateModelCallFactsByBucket(db, input, "day");
}

export async function aggregateModelCallFactsByHour(
  db: Database,
  input: {
    workspaceId: string;
    since: Date;
    until: Date;
    provider?: string | null;
    model?: string | null;
  },
): Promise<Map<string, ModelCallFactSeriesAggregate>> {
  return await aggregateModelCallFactsByBucket(db, input, "hour");
}

export async function aggregateWarmSecondsByGroup(
  db: Database,
  input: InsightsTimeWindow & { workspaceId: string; limit?: number },
): Promise<WarmGroupAggregate[]> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  const limit = input.limit ?? 24;
  return await withRlsContext(db, context, async (scopedDb) => {
    const { usageEvents, source } = visibleUsageEventsSource(input);
    const rows = await scopedDb
      .select({
        groupId: sql<string>`split_part(${usageEvents.sourceResourceId}, ':', 1)`,
        warmSeconds: sql<number>`coalesce(sum(${usageEvents.quantity}), 0)`,
      })
      .from(source)
      .where(
        and(
          eq(usageEvents.workspaceId, input.workspaceId),
          eq(usageEvents.eventType, "sandbox.warm_seconds"),
          gte(usageEvents.occurredAt, input.since),
          lt(usageEvents.occurredAt, input.until),
          sql`${usageEvents.sourceResourceId} is not null`,
        ),
      )
      .groupBy(sql`split_part(${usageEvents.sourceResourceId}, ':', 1)`)
      .orderBy(sql`coalesce(sum(${usageEvents.quantity}), 0) desc`)
      .limit(Math.max(limit * 4, limit));
    return rows
      .filter((row) => INSIGHTS_WARM_GROUP_UUID_RE.test(row.groupId))
      .slice(0, limit)
      .map((row) => ({
        groupId: row.groupId,
        warmSeconds: Number(row.warmSeconds),
      }));
  });
}

export async function aggregateRootSessionDrivers(
  db: Database,
  input: InsightsTimeWindow & {
    workspaceId: string;
    provider?: string | null;
    model?: string | null;
    rootSessionIds?: string[];
    limit?: number;
  },
): Promise<RootSessionDriverRow[]> {
  if (input.rootSessionIds && input.rootSessionIds.length === 0) return [];
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  const childSessions = alias(schema.sessions, "insight_child_sessions");
  const rootSessions = alias(schema.sessions, "insight_root_sessions");
  return await withRlsContext(db, context, async (scopedDb) => {
    const { modelCallFacts, source } = visibleModelCallFactsSource(input);
    const clauses = [
      eq(modelCallFacts.workspaceId, input.workspaceId),
      gte(modelCallFacts.occurredAt, input.since),
      lt(modelCallFacts.occurredAt, input.until),
      ...(input.provider ? [eq(modelCallFacts.provider, input.provider)] : []),
      ...(input.model ? [eq(modelCallFacts.model, input.model)] : []),
      ...(input.rootSessionIds ? [inArray(childSessions.rootSessionId, input.rootSessionIds)] : []),
    ];
    const query = scopedDb
      .select({
        rootSessionId: childSessions.rootSessionId,
        title: rootSessions.title,
        pricedCostMicros: sql<number>`coalesce(sum(${modelCallFacts.pricedCostMicros}) filter (where ${modelCallFacts.billingPath} = 'opengeni_credits'), 0)`,
        estimatedProviderCostMicros: sql<number>`coalesce(sum(${modelCallFacts.estimatedProviderCostMicros}), 0)`,
        estimatedProviderCostKnownCalls: sql<number>`count(${modelCallFacts.estimatedProviderCostMicros})::int`,
        equivalentCreditCostMicros: sql<number>`coalesce(sum(${modelCallFacts.equivalentCreditCostMicros}), 0)`,
        equivalentCreditCostKnownCalls: sql<number>`count(${modelCallFacts.equivalentCreditCostMicros})::int`,
        totalTokens: sql<number>`coalesce(sum(${modelCallFacts.totalTokens}), 0)`,
        cachedTokens: sql<number>`coalesce(sum(${modelCallFacts.cachedTokens}), 0)`,
        cacheInputTokens: sql<number>`coalesce(sum(${modelCallFacts.inputTokens}) filter (where ${modelCallFacts.cachedTokens} is not null and ${modelCallFacts.inputTokens} is not null), 0)`,
      })
      .from(source)
      .innerJoin(
        childSessions,
        and(
          eq(childSessions.workspaceId, modelCallFacts.workspaceId),
          eq(childSessions.id, modelCallFacts.sessionId),
        ),
      )
      .leftJoin(
        rootSessions,
        and(
          eq(rootSessions.workspaceId, childSessions.workspaceId),
          eq(rootSessions.id, childSessions.rootSessionId),
        ),
      )
      .where(and(...clauses))
      .groupBy(childSessions.rootSessionId, rootSessions.title)
      .orderBy(sql`coalesce(sum(${modelCallFacts.totalTokens}), 0) desc`);
    const rows = input.rootSessionIds ? await query : await query.limit(input.limit ?? 8);
    return rows.map((row) => ({
      rootSessionId: row.rootSessionId,
      title: row.title,
      pricedCostMicros: Number(row.pricedCostMicros),
      estimatedProviderCostMicros: Number(row.estimatedProviderCostMicros),
      estimatedProviderCostKnownCalls: Number(row.estimatedProviderCostKnownCalls),
      equivalentCreditCostMicros: Number(row.equivalentCreditCostMicros),
      equivalentCreditCostKnownCalls: Number(row.equivalentCreditCostKnownCalls),
      totalTokens: Number(row.totalTokens),
      cachedTokens: Number(row.cachedTokens),
      cacheInputTokens: Number(row.cacheInputTokens),
    }));
  });
}

export async function listModelCallFacets(
  db: Database,
  input: InsightsTimeWindow & { workspaceId: string },
): Promise<ModelCallFacetRow[]> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { modelCallFacts, source } = visibleModelCallFactsSource(input);
    const rows = await scopedDb
      .selectDistinct({
        provider: sql<string>`${modelCallFacts.provider}`,
        model: sql<string>`${modelCallFacts.model}`,
      })
      .from(source)
      .where(
        and(
          eq(modelCallFacts.workspaceId, input.workspaceId),
          gte(modelCallFacts.occurredAt, input.since),
          lt(modelCallFacts.occurredAt, input.until),
        ),
      )
      .orderBy(modelCallFacts.provider, modelCallFacts.model)
      .limit(500);
    return rows;
  });
}

export async function listRecentModelCalls(
  db: Database,
  input: InsightsTimeWindow & {
    workspaceId: string;
    provider?: string | null;
    model?: string | null;
    limit?: number;
  },
): Promise<RecentModelCallRow[]> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  const factSessions = alias(schema.sessions, "insight_recent_fact_sessions");
  return await withRlsContext(db, context, async (scopedDb) => {
    const { modelCallFacts, source } = visibleModelCallFactsSource(input);
    const clauses = [
      eq(modelCallFacts.workspaceId, input.workspaceId),
      gte(modelCallFacts.occurredAt, input.since),
      lt(modelCallFacts.occurredAt, input.until),
      ...(input.provider ? [eq(modelCallFacts.provider, input.provider)] : []),
      ...(input.model ? [eq(modelCallFacts.model, input.model)] : []),
    ];
    const rows = await scopedDb
      .select({
        id: sql<string>`${modelCallFacts.id}`,
        occurredAt: sql<Date>`${modelCallFacts.occurredAt}`,
        recordedAt: sql<Date>`${modelCallFacts.recordedAt}`,
        sessionId: sql<string>`${modelCallFacts.sessionId}`,
        sessionTitle: factSessions.title,
        sessionDepth: factSessions.nestedAgentDepth,
        turnId: sql<string>`${modelCallFacts.turnId}`,
        provider: sql<string>`${modelCallFacts.provider}`,
        providerApi: sql<string>`${modelCallFacts.providerApi}`,
        model: sql<string>`${modelCallFacts.model}`,
        billingPath: sql<string>`${modelCallFacts.billingPath}`,
        inputTokens: sql<number | null>`${modelCallFacts.inputTokens}`,
        outputTokens: sql<number | null>`${modelCallFacts.outputTokens}`,
        cachedTokens: sql<number | null>`${modelCallFacts.cachedTokens}`,
        cacheWriteTokens: sql<number | null>`${modelCallFacts.cacheWriteTokens}`,
        reasoningTokens: sql<number | null>`${modelCallFacts.reasoningTokens}`,
        totalTokens: sql<number | null>`${modelCallFacts.totalTokens}`,
        pricedCostMicros: sql<number>`${modelCallFacts.pricedCostMicros}`,
        estimatedProviderCostMicros: sql<
          number | null
        >`${modelCallFacts.estimatedProviderCostMicros}`,
        equivalentCreditCostMicros: sql<
          number | null
        >`${modelCallFacts.equivalentCreditCostMicros}`,
        pricingSource: sql<string | null>`${modelCallFacts.pricingSource}`,
      })
      .from(source)
      .leftJoin(
        factSessions,
        and(
          eq(factSessions.workspaceId, modelCallFacts.workspaceId),
          eq(factSessions.id, modelCallFacts.sessionId),
        ),
      )
      .where(and(...clauses))
      .orderBy(desc(modelCallFacts.occurredAt), desc(modelCallFacts.id))
      .limit(Math.max(1, Math.min(input.limit ?? 50, 100)));
    return rows.map((row) => ({
      ...row,
      occurredAt: insightsDate(row.occurredAt, "model-call occurrence timestamp"),
      recordedAt: insightsDate(row.recordedAt, "model-call recording timestamp"),
      inputTokens: insightsNullableNumber(row.inputTokens, "input token count"),
      outputTokens: insightsNullableNumber(row.outputTokens, "output token count"),
      cachedTokens: insightsNullableNumber(row.cachedTokens, "cached token count"),
      cacheWriteTokens: insightsNullableNumber(row.cacheWriteTokens, "cache-write token count"),
      reasoningTokens: insightsNullableNumber(row.reasoningTokens, "reasoning token count"),
      totalTokens: insightsNullableNumber(row.totalTokens, "total token count"),
      pricedCostMicros: insightsNumber(row.pricedCostMicros, "priced cost"),
      estimatedProviderCostMicros: insightsNullableNumber(
        row.estimatedProviderCostMicros,
        "estimated provider cost",
      ),
      equivalentCreditCostMicros: insightsNullableNumber(
        row.equivalentCreditCostMicros,
        "equivalent credit cost",
      ),
    }));
  });
}

export async function aggregateModelContextContributions(
  db: Database,
  input: InsightsTimeWindow & {
    workspaceId: string;
    provider?: string | null;
    model?: string | null;
  },
): Promise<ModelContextContributionAggregate> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { modelCallFacts, source } = visibleModelCallFactsSource(input);
    const clauses = [
      eq(modelCallFacts.workspaceId, input.workspaceId),
      gte(modelCallFacts.occurredAt, input.since),
      lt(modelCallFacts.occurredAt, input.until),
      ...(input.provider ? [eq(modelCallFacts.provider, input.provider)] : []),
      ...(input.model ? [eq(modelCallFacts.model, input.model)] : []),
    ];
    type ContributionRow = {
      total_calls: number | string;
      covered_calls: number | string;
      source: string | null;
      items: number | string | null;
      utf8_bytes: number | string | null;
      estimated_tokens: number | string | null;
      calls: number | string | null;
    };
    const rows = (await scopedDb.execute(sql<ContributionRow>`
      with filtered as (
        select
          ${modelCallFacts.id} as id,
          ${modelCallFacts.contextContributions} as context_contributions
        from ${source}
        where ${and(...clauses)}
      ), coverage as (
        select
          count(*)::bigint as total_calls,
          count(context_contributions)::bigint as covered_calls
        from filtered
      ), source_rows as (
        select
          filtered.id,
          contribution->>'source' as source,
          (contribution->>'items')::bigint as items,
          (contribution->>'utf8Bytes')::bigint as utf8_bytes,
          (contribution->>'estimatedTokens')::bigint as estimated_tokens
        from filtered
        cross join lateral jsonb_array_elements(filtered.context_contributions) contribution
      ), source_totals as (
        select
          source,
          sum(items)::bigint as items,
          sum(utf8_bytes)::bigint as utf8_bytes,
          sum(estimated_tokens)::bigint as estimated_tokens,
          count(distinct id)::bigint as calls
        from source_rows
        group by source
      )
      select
        coverage.total_calls,
        coverage.covered_calls,
        source_totals.source,
        source_totals.items,
        source_totals.utf8_bytes,
        source_totals.estimated_tokens,
        source_totals.calls
      from coverage
      left join source_totals on true
      order by source_totals.estimated_tokens desc nulls last, source_totals.source
    `)) as ContributionRow[];
    const first = rows[0];
    const sources = rows.flatMap((row) =>
      row.source
        ? [
            {
              source: row.source,
              items: Number(row.items ?? 0),
              utf8Bytes: Number(row.utf8_bytes ?? 0),
              estimatedTokens: Number(row.estimated_tokens ?? 0),
              calls: Number(row.calls ?? 0),
            },
          ]
        : [],
    );
    return {
      estimatedTokens: sources.reduce((sum, row) => sum + row.estimatedTokens, 0),
      utf8Bytes: sources.reduce((sum, row) => sum + row.utf8Bytes, 0),
      coveredCalls: Number(first?.covered_calls ?? 0),
      totalCalls: Number(first?.total_calls ?? 0),
      sources,
    };
  });
}

export async function aggregateScheduleFacts(
  db: Database,
  input: InsightsTimeWindow & {
    workspaceId: string;
    provider?: string | null;
    model?: string | null;
  },
): Promise<ScheduleFactAggregate[]> {
  const context = await rlsContextForWorkspace(db, input.workspaceId);
  return await withRlsContext(db, context, async (scopedDb) => {
    const { modelCallFacts, source } = visibleModelCallFactsSource(input);
    const clauses = [
      eq(modelCallFacts.workspaceId, input.workspaceId),
      gte(modelCallFacts.occurredAt, input.since),
      lt(modelCallFacts.occurredAt, input.until),
      sql`${modelCallFacts.scheduledTaskId} is not null`,
      ...(input.provider ? [eq(modelCallFacts.provider, input.provider)] : []),
      ...(input.model ? [eq(modelCallFacts.model, input.model)] : []),
    ];
    const rows = await scopedDb
      .select({
        scheduledTaskId: sql<string | null>`${modelCallFacts.scheduledTaskId}`,
        pricedCostMicros: sql<number>`coalesce(sum(${modelCallFacts.pricedCostMicros}) filter (where ${modelCallFacts.billingPath} = 'opengeni_credits'), 0)`,
        estimatedProviderCostMicros: sql<number>`coalesce(sum(${modelCallFacts.estimatedProviderCostMicros}), 0)`,
        estimatedProviderCostKnownCalls: sql<number>`count(${modelCallFacts.estimatedProviderCostMicros})::int`,
        equivalentCreditCostMicros: sql<number>`coalesce(sum(${modelCallFacts.equivalentCreditCostMicros}), 0)`,
        equivalentCreditCostKnownCalls: sql<number>`count(${modelCallFacts.equivalentCreditCostMicros})::int`,
        totalTokens: sql<number>`coalesce(sum(${modelCallFacts.totalTokens}), 0)`,
        cachedTokens: sql<number>`coalesce(sum(${modelCallFacts.cachedTokens}), 0)`,
        cacheInputTokens: sql<number>`coalesce(sum(${modelCallFacts.inputTokens}) filter (where ${modelCallFacts.cachedTokens} is not null and ${modelCallFacts.inputTokens} is not null), 0)`,
        calls: sql<number>`count(*)::int`,
        billingPath: sql<string>`case
          when bool_or(${modelCallFacts.billingPath} = 'opengeni_credits')
          then 'opengeni_credits'
          else 'external'
        end`,
      })
      .from(source)
      .where(and(...clauses))
      .groupBy(modelCallFacts.scheduledTaskId);
    return rows
      .filter((row): row is typeof row & { scheduledTaskId: string } => row.scheduledTaskId != null)
      .map((row) => ({
        scheduledTaskId: row.scheduledTaskId,
        pricedCostMicros: Number(row.pricedCostMicros),
        estimatedProviderCostMicros: Number(row.estimatedProviderCostMicros),
        estimatedProviderCostKnownCalls: Number(row.estimatedProviderCostKnownCalls),
        equivalentCreditCostMicros: Number(row.equivalentCreditCostMicros),
        equivalentCreditCostKnownCalls: Number(row.equivalentCreditCostKnownCalls),
        totalTokens: Number(row.totalTokens),
        cachedTokens: Number(row.cachedTokens),
        cacheInputTokens: Number(row.cacheInputTokens),
        calls: Number(row.calls),
        billingPath: row.billingPath,
      }));
  });
}
