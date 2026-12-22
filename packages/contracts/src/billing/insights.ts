import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/** UTC Insights windows. "this month" aligns with billing's UTC month. */
export const InsightsRange = /* @__PURE__ */ defineSchema(() =>
  z.enum(["today", "week", "month", "ytd"]),
);

export type InsightsRange = z.infer<typeof InsightsRange>;

export const InsightsBillingPath = /* @__PURE__ */ defineSchema(() =>
  z.enum(["opengeni_credits", "external"]),
);

export type InsightsBillingPath = z.infer<typeof InsightsBillingPath>;

export const InsightsPricingSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["configured_list_price", "gateway_reported"]),
);

export type InsightsPricingSource = z.infer<typeof InsightsPricingSource>;

export const ModelContextContributionSource = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "workspace_instruction_policy",
    "legacy_workspace_instructions",
    "preference_registry_descriptor",
    "company_profile",
    "legacy_memory_v1",
    "runtime_skill_catalog",
  ]),
);

export type ModelContextContributionSource = z.infer<typeof ModelContextContributionSource>;

/** Content-free per-call summary of model-visible Agent Knowledge material. */
export const ModelContextContributionSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      source: ModelContextContributionSource,
      items: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      utf8Bytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      estimatedTokens: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
);

export type ModelContextContributionSummary = z.infer<typeof ModelContextContributionSummary>;

export const ModelContextContributionSummaries = /* @__PURE__ */ defineSchema(() =>
  z
    .array(ModelContextContributionSummary)
    .max(6)
    .superRefine((summaries, context) => {
      const seen = new Set<ModelContextContributionSource>();
      for (const [index, summary] of summaries.entries()) {
        if (seen.has(summary.source)) {
          context.addIssue({
            code: "custom",
            message: "Model context contribution sources must be unique",
            path: [index, "source"],
          });
        }
        seen.add(summary.source);
      }
    }),
);

export const InsightsPromptContributionRow = /* @__PURE__ */ defineSchema(() =>
  ModelContextContributionSummary.extend({
    calls: primitives.nonnegativeInteger,
  }),
);

export type InsightsPromptContributionRow = z.infer<typeof InsightsPromptContributionRow>;

export const InsightsPromptContributions = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Sum of UTF-8 byte / 4 estimates across calls with contribution receipts. */
    estimatedTokens: primitives.nonnegativeInteger,
    utf8Bytes: primitives.nonnegativeInteger,
    coveredCalls: primitives.nonnegativeInteger,
    totalCalls: primitives.nonnegativeInteger,
    sources: z.array(InsightsPromptContributionRow),
  }),
);

export type InsightsPromptContributions = z.infer<typeof InsightsPromptContributions>;

export const InsightsModelUsageRow = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.nonEmptyString,
    model: primitives.nonEmptyString,
    provider: primitives.nonEmptyString,
    billing: InsightsBillingPath,
    calls: primitives.nonnegativeInteger,
    inputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    cachedTokens: z.number().nonnegative(),
    cacheInputTokens: z.number().nonnegative(),
    cacheWriteTokens: z.number().nonnegative(),
    reasoningTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
    tokenKnownCalls: primitives.nonnegativeInteger,
    cacheKnownCalls: primitives.nonnegativeInteger,
    /** Priced Opengeni credit $ for this model×provider (from model_call_facts). */
    creditUsd: z.number().nonnegative(),
    /** Hypothetical provider-rate USD; never an Opengeni charge. */
    estimatedProviderUsd: z.number().nonnegative(),
    estimatedProviderCostKnownCalls: primitives.nonnegativeInteger,
    /** Opengeni credit price at the captured rate, whether or not credits paid for the call. */
    equivalentCreditUsd: z.number().nonnegative(),
    equivalentCreditCostKnownCalls: primitives.nonnegativeInteger,
  }),
);

export type InsightsModelUsageRow = z.infer<typeof InsightsModelUsageRow>;

export const InsightsSeriesPoint = /* @__PURE__ */ defineSchema(() =>
  z.object({
    label: primitives.nonEmptyString,
    /** UTC hour/day-bucketed sum of usage_events.model.cost (workspace-wide) or filtered facts when provider/model set. */
    modelCostUsd: z.number().nonnegative(),
    /** UTC hour/day-bucketed hypothetical provider-rate USD for calls with captured pricing. */
    estimatedProviderUsd: z.number().nonnegative(),
    estimatedProviderCostKnownCalls: primitives.nonnegativeInteger,
    /** UTC hour/day-bucketed equivalent Opengeni credit price for calls with captured pricing. */
    equivalentCreditUsd: z.number().nonnegative(),
    equivalentCreditCostKnownCalls: primitives.nonnegativeInteger,
    warmSeconds: z.number().nonnegative(),
    inputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    cachedTokens: z.number().nonnegative(),
    cacheInputTokens: z.number().nonnegative(),
    cacheWriteTokens: z.number().nonnegative(),
    reasoningTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
    tokenKnownCalls: primitives.nonnegativeInteger,
    cacheKnownCalls: primitives.nonnegativeInteger,
    cacheHitPct: z.number().int().min(0).max(100),
    calls: primitives.nonnegativeInteger,
  }),
);

export type InsightsSeriesPoint = z.infer<typeof InsightsSeriesPoint>;

export const InsightsDepthBucket = /* @__PURE__ */ defineSchema(() =>
  z.object({
    depth: primitives.nonnegativeInteger,
    sessions: primitives.nonnegativeInteger,
  }),
);

export type InsightsDepthBucket = z.infer<typeof InsightsDepthBucket>;

export const InsightsModelFacet = /* @__PURE__ */ defineSchema(() =>
  z.object({
    provider: primitives.nonEmptyString,
    model: primitives.nonEmptyString,
  }),
);

export type InsightsModelFacet = z.infer<typeof InsightsModelFacet>;

export const InsightsSpendDriver = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.nonEmptyString,
    groupBy: z.enum(["root_session", "schedule"]),
    label: primitives.nonEmptyString,
    creditUsd: z.number().nonnegative(),
    estimatedProviderUsd: z.number().nonnegative(),
    estimatedProviderCostKnownCalls: primitives.nonnegativeInteger,
    equivalentCreditUsd: z.number().nonnegative(),
    equivalentCreditCostKnownCalls: primitives.nonnegativeInteger,
    tokens: z.number().nonnegative(),
    cacheHitPct: z.number().int().min(0).max(100),
    pctOfCreditUsd: z.number().int().min(0).max(100),
    pctOfTokens: z.number().int().min(0).max(100),
    deltaUsdVsPrior: z.number(),
  }),
);

export type InsightsSpendDriver = z.infer<typeof InsightsSpendDriver>;

/**
 * Usage grouped by each root session's current project. `other` folds the
 * projects past the listed limit; `unavailable` holds private trees whose root
 * the viewer cannot read; `deleted` holds retained usage without a session.
 * Rows sum to the window totals. Neither amounts-only bucket identifies chats.
 */
export const InsightsProjectRow = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.nonEmptyString,
    kind: z.enum(["project", "other", "unfiled", "unavailable", "deleted"]),
    label: primitives.nonEmptyString,
    projects: primitives.nonnegativeInteger,
    rootSessions: primitives.nonnegativeInteger,
    calls: primitives.nonnegativeInteger,
    creditUsd: z.number().nonnegative(),
    estimatedProviderUsd: z.number().nonnegative(),
    estimatedProviderCostKnownCalls: primitives.nonnegativeInteger,
    tokens: z.number().nonnegative(),
    cacheHitPct: z.number().int().min(0).max(100).nullable(),
  }),
);

export type InsightsProjectRow = z.infer<typeof InsightsProjectRow>;

export const InsightsWarmGroupRow = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.nonEmptyString,
    groupId: primitives.uuid,
    label: primitives.nonEmptyString,
    /** Live lease backend when known; null when only historical warm ticks exist. */
    backend: primitives.nullableString,
    warmSeconds: z.number().nonnegative(),
    /** Currently attached sessions — not cost share. */
    sessionsAttached: primitives.nonnegativeInteger,
  }),
);

export type InsightsWarmGroupRow = z.infer<typeof InsightsWarmGroupRow>;

export const InsightsLiveWarmLease = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    groupId: primitives.uuid,
    backend: primitives.nonEmptyString,
    turnHolders: primitives.nonnegativeInteger,
    viewerHolders: primitives.nonnegativeInteger,
    warmForLabel: primitives.nonEmptyString,
    warmSeconds: z.number().nonnegative(),
  }),
);

export type InsightsLiveWarmLease = z.infer<typeof InsightsLiveWarmLease>;

export const InsightsFloorSession = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    title: primitives.string,
    state: z.enum(["running", "paused", "failed", "idle", "compacting", "waiting"]),
    depth: primitives.nonnegativeInteger,
    model: primitives.nullableString,
    provider: primitives.nullableString,
    ageLabel: primitives.string,
    cacheHitPct: z.number().int().min(0).max(100).nullable(),
    route: primitives.nullableString,
  }),
);

export type InsightsFloorSession = z.infer<typeof InsightsFloorSession>;

export const InsightsScheduleRow = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    name: primitives.string,
    fires: primitives.nonnegativeInteger,
    /** Null when no facts carry scheduled_task_id for this window. */
    creditUsd: z.number().nonnegative().nullable(),
    estimatedProviderUsd: z.number().nonnegative().nullable(),
    estimatedProviderCostKnownCalls: z.number().int().nonnegative().nullable(),
    equivalentCreditUsd: z.number().nonnegative().nullable(),
    equivalentCreditCostKnownCalls: z.number().int().nonnegative().nullable(),
    tokens: z.number().nonnegative().nullable(),
    cacheHitPct: z.number().int().min(0).max(100).nullable(),
    billing: InsightsBillingPath.nullable(),
  }),
);

export type InsightsScheduleRow = z.infer<typeof InsightsScheduleRow>;

export const InsightsModelCallRow = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    occurredAt: primitives.dateTime,
    recordedAt: primitives.dateTime,
    sessionId: primitives.uuid,
    sessionTitle: primitives.string,
    turnId: primitives.uuid,
    provider: primitives.nonEmptyString,
    providerApi: primitives.nonEmptyString,
    model: primitives.nonEmptyString,
    billing: InsightsBillingPath,
    inputTokens: z.number().nonnegative().nullable(),
    outputTokens: z.number().nonnegative().nullable(),
    cachedTokens: z.number().nonnegative().nullable(),
    cacheWriteTokens: z.number().nonnegative().nullable(),
    reasoningTokens: z.number().nonnegative().nullable(),
    totalTokens: z.number().nonnegative().nullable(),
    /** Opengeni credit price for this call. External calls are always zero. */
    creditUsd: z.number().nonnegative(),
    /** Hypothetical provider-rate USD; null when historical pricing is unavailable. */
    estimatedProviderUsd: z.number().nonnegative().nullable(),
    /** Equivalent Opengeni credit price; null when historical pricing is unavailable. */
    equivalentCreditUsd: z.number().nonnegative().nullable(),
    pricingSource: InsightsPricingSource.nullable(),
  }),
);

export type InsightsModelCallRow = z.infer<typeof InsightsModelCallRow>;

export const InsightsScope = /* @__PURE__ */ defineSchema(() =>
  z.object({
    rootSessionId: primitives.nullableUuid,
    sessionId: primitives.nullableUuid,
  }),
);

export type InsightsScope = z.infer<typeof InsightsScope>;

export const WorkspaceInsightsSnapshot = /* @__PURE__ */ defineSchema(() =>
  z.object({
    range: InsightsRange,
    rangeLabel: primitives.nonEmptyString,
    priorLabel: primitives.nonEmptyString,
    seriesLabel: primitives.nonEmptyString,
    cacheSeriesLabel: primitives.nonEmptyString,
    windowStart: primitives.dateTime,
    windowEnd: primitives.dateTime,
    generatedAt: primitives.dateTime,
    /** All ranges/series are UTC. */
    timezone: z.literal("UTC"),
    models: z.array(InsightsModelUsageRow),
    /** Unfiltered provider×model pairs in the window — drives filter dropdowns. */
    facets: z.array(InsightsModelFacet),
    series: z.array(InsightsSeriesPoint),
    depth: z.array(InsightsDepthBucket),
    drivers: z.array(InsightsSpendDriver),
    projects: z.array(InsightsProjectRow).default([]),
    /** Invisible chats, amounts only, grouped by opaque person key (never a session id). */
    privateChats: z
      .array(
        z.object({
          ownerKey: primitives.nonEmptyString,
          name: primitives.nullableString,
          you: primitives.boolean,
          calls: primitives.nonnegativeInteger,
          tokens: z.number().nonnegative(),
          creditUsd: z.number().nonnegative(),
          estimatedProviderUsd: z.number().nonnegative(),
          estimatedProviderCostKnownCalls: primitives.nonnegativeInteger,
        }),
      )
      .max(200)
      .default([]),
    privateChatsTruncated: primitives.boolean.default(false),
    schedules: z.array(InsightsScheduleRow),
    recentCalls: z.array(InsightsModelCallRow),
    promptContributions: InsightsPromptContributions.default({
      estimatedTokens: 0,
      utf8Bytes: 0,
      coveredCalls: 0,
      totalCalls: 0,
      sources: [],
    }),
    warmSeconds: z.number().nonnegative(),
    priorWarmSeconds: z.number().nonnegative(),
    warmGroups: z.array(InsightsWarmGroupRow),
    liveWarm: z.array(InsightsLiveWarmLease),
    floor: z.array(InsightsFloorSession),
    selfhostedEnabled: primitives.boolean,
    /** Whether a session here can ask for a large compute sandbox; warm time
     * then counts a large one as that many standard ones. Absent from older
     * servers, which offer none. */
    largeSandboxOffered: primitives.boolean.optional(),
    machinesOnline: primitives.nonnegativeInteger,
    /** Workspace-wide Opengeni credit $ from usage_events.model.cost (unfiltered). */
    workspaceCreditUsd: z.number().nonnegative(),
    priorWorkspaceCreditUsd: z.number().nonnegative(),
    /** Model-filterable credit $ from facts (equals workspace when unfiltered, ignoring late-reject drift). */
    creditUsd: z.number().nonnegative(),
    priorCreditUsd: z.number().nonnegative(),
    /** Hypothetical provider-rate USD for calls whose historical price was captured. */
    estimatedProviderUsd: z.number().nonnegative(),
    priorEstimatedProviderUsd: z.number().nonnegative(),
    estimatedProviderCostKnownCalls: primitives.nonnegativeInteger,
    priorEstimatedProviderCostKnownCalls: primitives.nonnegativeInteger,
    /** Equivalent Opengeni credit price across calls whose historical price was captured. */
    equivalentCreditUsd: z.number().nonnegative(),
    priorEquivalentCreditUsd: z.number().nonnegative(),
    equivalentCreditCostKnownCalls: primitives.nonnegativeInteger,
    priorEquivalentCreditCostKnownCalls: primitives.nonnegativeInteger,
    modelCalls: primitives.nonnegativeInteger,
    priorInputTokens: z.number().nonnegative(),
    priorTotalTokens: z.number().nonnegative(),
    priorCacheHitPct: z.number().int().min(0).max(100),
    /** Prior input whose cache details are known. Omitted by older API replicas. */
    priorCacheInputTokens: z.number().nonnegative().optional(),
    priorCalls: primitives.nonnegativeInteger,
    /** Lifetime workspace topology (not scoped to the selected Insights range). */
    goalsActive: primitives.nonnegativeInteger,
    goalsCompleted: primitives.nonnegativeInteger,
    sessionsTouched: primitives.nonnegativeInteger,
    rootSessions: primitives.nonnegativeInteger,
    deepestDepth: primitives.nonnegativeInteger,
    deepestSessionTitle: primitives.string,
    avgDepth: z.number().nonnegative(),
    warmIdleNow: primitives.nonnegativeInteger,
    /** Billable credits-path tokens this UTC month (usage_events.model.tokens). */
    billableTokensUsed: z.number().nonnegative(),
    billableTokenCap: z.number().int().positive().nullable(),
    /** Agent runs this UTC month (usage_events.agent_run.created). */
    agentRunsUsed: z.number().nonnegative(),
    agentRunCap: z.number().int().positive().nullable(),
    /** True when provider/model filters exclude workspace-wide warm/caps meaning. */
    modelFilterActive: primitives.boolean,
    /** Latest `recorded_at` among visible facts in the window; null when none were ingested. */
    dataThrough: z.string().datetime().nullable().default(null),
    /** Released v1 percentage computation; zero when no positive cache-input denominator exists. */
    cacheHitPct: z.number().int().min(0).max(100).default(0),
    scope: InsightsScope.default({ rootSessionId: null, sessionId: null }),
    /** Root sessions with spend in the window; `drivers` holds the top slice. */
    driverGroups: primitives.nonnegativeInteger.default(0),
    driversTruncated: primitives.boolean.default(false),
    facetsTruncated: primitives.boolean.default(false),
    recentCallsTruncated: primitives.boolean.default(false),
  }),
);

export type WorkspaceInsightsSnapshot = z.infer<typeof WorkspaceInsightsSnapshot>;

export const WorkspaceInsightsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    snapshot: WorkspaceInsightsSnapshot,
  }),
);

export type WorkspaceInsightsResponse = z.infer<typeof WorkspaceInsightsResponse>;
