export type InsightsRange = "today" | "week" | "month" | "ytd";

export type InsightsBillingPath = "opengeni_credits" | "external";

export type InsightsPricingSource = "configured_list_price" | "gateway_reported";

export type InsightsModelUsageRow = {
  id: string;
  model: string;
  provider: string;
  billing: InsightsBillingPath;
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
  creditUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
};

export type InsightsSeriesPoint = {
  label: string;
  modelCostUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
  warmSeconds: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  tokenKnownCalls: number;
  cacheKnownCalls: number;
  cacheHitPct: number;
  calls: number;
};

export type InsightsScope = {
  rootSessionId: string | null;
  sessionId: string | null;
};

export type InsightsDepthBucket = {
  depth: number;
  sessions: number;
};

export type InsightsModelFacet = {
  provider: string;
  model: string;
};

export type InsightsSpendDriver = {
  id: string;
  groupBy: "root_session" | "schedule";
  label: string;
  creditUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
  tokens: number;
  cacheHitPct: number;
  pctOfCreditUsd: number;
  pctOfTokens: number;
  deltaUsdVsPrior: number;
};

export type InsightsProjectRow = {
  id: string;
  kind: "project" | "other" | "unfiled" | "unavailable" | "deleted";
  label: string;
  projects: number;
  rootSessions: number;
  calls: number;
  creditUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  tokens: number;
  cacheHitPct: number | null;
};

export type InsightsWarmGroupRow = {
  id: string;
  groupId: string;
  label: string;
  backend: string | null;
  warmSeconds: number;
  sessionsAttached: number;
};

export type InsightsLiveWarmLease = {
  id: string;
  groupId: string;
  backend: string;
  turnHolders: number;
  viewerHolders: number;
  warmForLabel: string;
  warmSeconds: number;
};

export type InsightsFloorSession = {
  id: string;
  title: string;
  state: "running" | "paused" | "failed" | "idle" | "compacting" | "waiting";
  depth: number;
  model: string | null;
  provider: string | null;
  ageLabel: string;
  cacheHitPct: number | null;
  route: string | null;
};

export type InsightsScheduleRow = {
  id: string;
  name: string;
  fires: number;
  creditUsd: number | null;
  estimatedProviderUsd: number | null;
  estimatedProviderCostKnownCalls: number | null;
  equivalentCreditUsd: number | null;
  equivalentCreditCostKnownCalls: number | null;
  tokens: number | null;
  cacheHitPct: number | null;
  billing: InsightsBillingPath | null;
};

export type InsightsModelCallRow = {
  id: string;
  occurredAt: string;
  recordedAt: string;
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  provider: string;
  providerApi: string;
  model: string;
  billing: InsightsBillingPath;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  creditUsd: number;
  estimatedProviderUsd: number | null;
  equivalentCreditUsd: number | null;
  pricingSource: InsightsPricingSource | null;
};

export type ModelContextContributionSource =
  | "workspace_instruction_policy"
  | "legacy_workspace_instructions"
  | "preference_registry_descriptor"
  | "company_profile"
  | "legacy_memory_v1"
  | "runtime_skill_catalog";

export type InsightsPromptContributionRow = {
  source: ModelContextContributionSource;
  items: number;
  utf8Bytes: number;
  estimatedTokens: number;
  calls: number;
};

export type InsightsPromptContributions = {
  estimatedTokens: number;
  utf8Bytes: number;
  coveredCalls: number;
  totalCalls: number;
  sources: InsightsPromptContributionRow[];
};

export type WorkspaceInsightsSnapshot = {
  range: InsightsRange;
  rangeLabel: string;
  priorLabel: string;
  seriesLabel: string;
  cacheSeriesLabel: string;
  windowStart: string;
  windowEnd: string;
  generatedAt: string;
  timezone: "UTC";
  models: InsightsModelUsageRow[];
  facets: InsightsModelFacet[];
  series: InsightsSeriesPoint[];
  depth: InsightsDepthBucket[];
  drivers: InsightsSpendDriver[];
  projects: InsightsProjectRow[];
  privateChats: {
    ownerKey: string;
    name: string | null;
    you: boolean;
    calls: number;
    tokens: number;
    creditUsd: number;
    estimatedProviderUsd: number;
    estimatedProviderCostKnownCalls: number;
  }[];
  privateChatsTruncated: boolean;
  schedules: InsightsScheduleRow[];
  recentCalls: InsightsModelCallRow[];
  promptContributions: InsightsPromptContributions;
  warmSeconds: number;
  priorWarmSeconds: number;
  warmGroups: InsightsWarmGroupRow[];
  liveWarm: InsightsLiveWarmLease[];
  floor: InsightsFloorSession[];
  selfhostedEnabled: boolean;
  /** Whether a session here can ask for a large compute sandbox; warm time
   * then counts a large one as that many standard ones. Absent from older
   * servers, which offer none. */
  largeSandboxOffered?: boolean | undefined;
  machinesOnline: number;
  workspaceCreditUsd: number;
  priorWorkspaceCreditUsd: number;
  creditUsd: number;
  priorCreditUsd: number;
  estimatedProviderUsd: number;
  priorEstimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  priorEstimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  priorEquivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
  priorEquivalentCreditCostKnownCalls: number;
  modelCalls: number;
  priorInputTokens: number;
  priorTotalTokens: number;
  priorCacheHitPct: number;
  priorCalls: number;
  goalsActive: number;
  goalsCompleted: number;
  sessionsTouched: number;
  rootSessions: number;
  deepestDepth: number;
  deepestSessionTitle: string;
  avgDepth: number;
  warmIdleNow: number;
  billableTokensUsed: number;
  billableTokenCap: number | null;
  agentRunsUsed: number;
  agentRunCap: number | null;
  modelFilterActive: boolean;
  dataThrough: string | null;
  cacheHitPct: number;
  scope: InsightsScope;
  driverGroups: number;
  driversTruncated: boolean;
  facetsTruncated: boolean;
  recentCallsTruncated: boolean;
};

export type WorkspaceInsightsResponse = {
  snapshot: WorkspaceInsightsSnapshot;
};
