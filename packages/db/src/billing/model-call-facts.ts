import {
  type ModelCallProcessingResidencyV1,
  ModelContextContributionSummaries,
  type ModelContextContributionSummary,
  ModelContextUsageSummary,
  type PromptCacheCallSample,
  type PromptCacheDiagnostics,
  type PromptCacheObservation,
  PROMPT_CACHE_IDLE_GAP_MS,
  classifyPromptCacheWarmMiss,
  modelCallProcessingResidency,
  parseModelCallProcessingResidency,
  parsePromptCacheObservation,
} from "@opengeni/contracts";
import { and, asc, desc, eq, gt, inArray, lt, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, isTransactionHandle, withRlsContext } from "../database";
import { sent } from "../sent-together";
import {
  type ModelCallTiming,
  modelCallTimingColumns,
  modelCallTimingOrNull,
} from "../model-call-timing";

export type ModelCallBillingPath = "opengeni_credits" | "external";

export type ModelCallFact = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnAttemptId: string | null;
  sourceKey: string;
  provider: string;
  providerApi: string;
  model: string;
  billingPath: ModelCallBillingPath;
  turnSource: string | null;
  /** Accepted turn surface when returned by the fact writer; telemetry only. */
  turnSurface?: string | null;
  initiatorKind: string | null;
  initiatorSubjectId: string | null;
  scheduledTaskId: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  pricedCostMicros: number;
  estimatedProviderCostMicros: number | null;
  equivalentCreditCostMicros: number | null;
  pricingSource: "configured_list_price" | "gateway_reported" | null;
  contextContributions: readonly ModelContextContributionSummary[] | null;
  /** Prompt-cache observation and warm-miss classification, when recorded. */
  promptCacheDiagnostics: PromptCacheDiagnostics | null;
  /**
   * Set when returned by the fact writer for a call another connection than
   * the previous call's served; telemetry only, not stored.
   */
  accountChange?: ModelCallAccountChange | null;
  /**
   * Where the route that served the call processed it (no evidence). Null
   * only for calls recorded before calls carried a processing residency.
   */
  processingResidency: ModelCallProcessingResidencyV1 | null;
  /**
   * How a provider response ended that did not complete; null for a
   * completed call. A failed or incomplete response, and an interrupted one
   * without reported usage, record the provider's usage (or its estimate)
   * and charge nothing; a response a Steer cut short that reported usage is
   * charged as usual.
   */
  responseStatus: ModelCallResponseStatus | null;
  /**
   * True when the provider billed the call but reported no usage (an
   * interrupted response), so its tokens are a local estimate of the request
   * and of the streamed output. Null for reported usage.
   */
  usageEstimated: boolean | null;
  occurredAt: Date;
  recordedAt: Date;
};

/** Why a chat's subscription account changed, as its binding records it. */
export const MODEL_CALL_ACCOUNT_CHANGE_REASONS = [
  "initial",
  "reselected_cold",
  "failover_same_provider",
  "failover_cross_provider",
  "return_to_preferred",
  "explicit_choice",
  "revoked",
  /** No binding of the chat explains it: it keeps none, or has moved on since. */
  "unknown",
] as const;
export type ModelCallAccountChangeReason = (typeof MODEL_CALL_ACCOUNT_CHANGE_REASONS)[number];

/** Another subscription connection served this call than the previous call of the same model. */
export type ModelCallAccountChange = {
  reason: ModelCallAccountChangeReason;
  gapMs: number;
  /**
   * The previous call was within the prompt-cache lifetime the warm-miss
   * classes use, so the change gave up a cache that was still valid.
   */
  warm: boolean;
};

/** How an unsuccessful provider response ended (see ModelCallFact.responseStatus). */
export type ModelCallResponseStatus = "failed" | "incomplete" | "interrupted";

function modelCallResponseStatus(value: unknown): ModelCallResponseStatus | null {
  return value === "failed" || value === "incomplete" || value === "interrupted" ? value : null;
}

function mapModelCallFact(row: typeof schema.modelCallFacts.$inferSelect): ModelCallFact {
  const billingPath = row.billingPath;
  if (billingPath !== "opengeni_credits" && billingPath !== "external") {
    throw new Error(`model_call_facts: invalid billing_path ${billingPath}`);
  }
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    turnAttemptId: row.turnAttemptId,
    sourceKey: row.sourceKey,
    provider: row.provider,
    providerApi: row.providerApi,
    model: row.model,
    billingPath,
    turnSource: row.turnSource,
    initiatorKind: row.initiatorKind,
    initiatorSubjectId: row.initiatorSubjectId,
    scheduledTaskId: row.scheduledTaskId,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cachedTokens: row.cachedTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    reasoningTokens: row.reasoningTokens,
    totalTokens: row.totalTokens,
    pricedCostMicros: row.pricedCostMicros,
    estimatedProviderCostMicros: row.estimatedProviderCostMicros,
    equivalentCreditCostMicros: row.equivalentCreditCostMicros,
    pricingSource:
      row.pricingSource === "configured_list_price" || row.pricingSource === "gateway_reported"
        ? row.pricingSource
        : null,
    contextContributions: row.contextContributions,
    promptCacheDiagnostics: row.promptCacheDiagnostics ?? null,
    processingResidency: parseModelCallProcessingResidency(row.processingResidency),
    responseStatus: modelCallResponseStatus(row.responseStatus),
    usageEstimated: row.usageEstimated ?? null,
    occurredAt: row.occurredAt,
    recordedAt: row.recordedAt,
  };
}

function scheduledRunIdsFromContext(context: unknown): string[] {
  if (!context || typeof context !== "object" || Array.isArray(context)) return [];
  const raw = (context as Record<string, unknown>).scheduledRunIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string" && value.length > 0);
}

async function resolveScheduledTaskIdForTurn(
  scopedDb: Database,
  input: {
    workspaceId: string;
    initiatorSubjectId: string | null;
    initiatorContext: unknown;
  },
): Promise<string | null> {
  // initiatorSubjectId is intentionally unused: any turn that carries
  // scheduledRunIds is eligible for schedule attribution (scheduler wakes and
  // inherited contexts alike). Mis-bucketing by turn.source remains forbidden.
  void input.initiatorSubjectId;
  const runIds = scheduledRunIdsFromContext(input.initiatorContext);
  if (runIds.length === 0) return null;
  // Prefer the earliest run when a batch somehow carries multiple ids so
  // attribution is deterministic across retries.
  const [run] = await scopedDb
    .select({ taskId: schema.scheduledTaskRuns.taskId })
    .from(schema.scheduledTaskRuns)
    .where(
      and(
        eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
        inArray(schema.scheduledTaskRuns.id, runIds),
      ),
    )
    .orderBy(schema.scheduledTaskRuns.createdAt)
    .limit(1);
  return run?.taskId ?? null;
}

/**
 * Idempotent Insights fact for one authoritative model call. Soft-callers must
 * never let failures affect billing; this writer itself is safe to retry.
 */
export async function recordModelCallFact(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    turnAttemptId?: string | null;
    sourceKey: string;
    provider: string;
    providerApi: string;
    model: string;
    billingPath: ModelCallBillingPath;
    pricedCostMicros: number;
    estimatedProviderCostMicros?: number | null;
    equivalentCreditCostMicros?: number | null;
    /** Captured classes must conserve the already-recorded provider total. */
    listByClassMicros?: {
      uncachedInput: number;
      cacheRead: number;
      cacheWrite: number;
      output: number;
    } | null;
    listByClassApprox?: boolean;
    pricingSource?: "configured_list_price" | "gateway_reported" | null;
    contextContributions?: readonly ModelContextContributionSummary[] | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    cachedTokens?: number | null;
    cacheWriteTokens?: number | null;
    reasoningTokens?: number | null;
    totalTokens?: number | null;
    /**
     * Content-free summary of the call's request for the chat's Details panel.
     * One that does not validate is stored as unknown; it never costs the fact.
     */
    contextSummary?: ModelContextUsageSummary | null;
    /** Worker-measured timing of the call; absent for calls it did not stream. */
    timing?: ModelCallTiming | null;
    /**
     * What the worker observed about the call's prompt cache. When present
     * (even null), the write classifies a warm-cache miss against the previous
     * call with positive input for the same model in the session. Omitted by repair paths.
     */
    promptCache?: PromptCacheObservation | null;
    /**
     * Processing residency claim of the route that served the call. Only the
     * claim is stored, never evidence; a call whose route is not known is
     * recorded as unknown, never null.
     */
    processingResidency?: ModelCallProcessingResidencyV1 | null;
    /** Set only for a response that ended failed, incomplete or interrupted. */
    responseStatus?: ModelCallResponseStatus | null;
    /** True only when the tokens are a local estimate (see ModelCallFact.usageEstimated). */
    usageEstimated?: boolean | null;
    occurredAt?: Date;
    /**
     * The shared-core subscription connection that served the call (core
     * Codex turns). Legacy and non-subscription calls leave it NULL.
     */
    connectionId?: string | null;
  },
): Promise<ModelCallFact> {
  if (input.pricedCostMicros < 0 || !Number.isSafeInteger(input.pricedCostMicros)) {
    throw new Error("recordModelCallFact: pricedCostMicros must be a non-negative safe integer");
  }
  if (
    input.estimatedProviderCostMicros != null &&
    (input.estimatedProviderCostMicros < 0 ||
      !Number.isSafeInteger(input.estimatedProviderCostMicros))
  ) {
    throw new Error(
      "recordModelCallFact: estimatedProviderCostMicros must be null or a non-negative safe integer",
    );
  }
  if (
    input.equivalentCreditCostMicros != null &&
    (input.equivalentCreditCostMicros < 0 ||
      !Number.isSafeInteger(input.equivalentCreditCostMicros))
  ) {
    throw new Error(
      "recordModelCallFact: equivalentCreditCostMicros must be null or a non-negative safe integer",
    );
  }
  if (input.equivalentCreditCostMicros != null && input.estimatedProviderCostMicros == null) {
    throw new Error(
      "recordModelCallFact: equivalentCreditCostMicros requires estimatedProviderCostMicros",
    );
  }
  if ((input.estimatedProviderCostMicros == null) !== (input.pricingSource == null)) {
    throw new Error(
      "recordModelCallFact: estimatedProviderCostMicros and pricingSource must be present together",
    );
  }
  const contextContributions =
    input.contextContributions == null
      ? null
      : ModelContextContributionSummaries.parse(input.contextContributions);
  const parsedContextSummary =
    input.contextSummary == null ? null : ModelContextUsageSummary.safeParse(input.contextSummary);
  const contextSummary = parsedContextSummary?.success ? parsedContextSummary.data : null;
  const timing = modelCallTimingOrNull(input.timing);
  const classes = input.listByClassMicros;
  if (
    classes != null &&
    (Object.values(classes).some((value) => !Number.isSafeInteger(value) || value < 0) ||
      input.estimatedProviderCostMicros == null ||
      Object.values(classes).reduce((total, value) => total + BigInt(value), 0n) !==
        BigInt(input.estimatedProviderCostMicros))
  ) {
    throw new Error(
      "recordModelCallFact: list classes must be non-negative safe integers conserving the recorded total",
    );
  }
  if (input.responseStatus != null && modelCallResponseStatus(input.responseStatus) === null) {
    throw new Error(
      "recordModelCallFact: responseStatus must be failed, incomplete, interrupted or null",
    );
  }
  const occurredAt = input.occurredAt ?? new Date();
  const current: PromptCacheCallSample | undefined =
    input.promptCache === undefined
      ? undefined
      : {
          sourceKey: input.sourceKey,
          inputTokens: input.inputTokens ?? null,
          cachedTokens: input.cachedTokens ?? null,
          connectionId: input.connectionId ?? null,
          occurredAt,
          observation: parsePromptCacheObservation(input.promptCache),
        };
  const earlierCalls = current && earlierMeasuredCalls({ ...input, current });
  const readFirst = (tx: Database) => ({
    turn: sent(turnOfModelCall(tx, input)),
    previous: earlierCalls && sent(lastMeasuredCall(tx, earlierCalls)),
  });
  // Both reads leave with BEGIN and the fact with COMMIT, so recording a call
  // usually waits on the database twice.
  let asked: ReturnType<typeof readFirst> | undefined;
  let storing: Promise<(typeof schema.modelCallFacts.$inferSelect)[]> | undefined;
  const read = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const { turn: turnRead, previous } = asked ?? readFirst(scopedDb);
      const [turn] = await turnRead;
      const scheduledTaskId = turn
        ? await resolveScheduledTaskIdForTurn(scopedDb, {
            workspaceId: input.workspaceId,
            initiatorSubjectId: turn.initiatorSubjectId,
            initiatorContext: turn.initiatorContext,
          })
        : null;
      const { diagnostics: promptCacheDiagnostics, accountChange } =
        current && earlierCalls && previous
          ? await comparisonWithPreviousCall(scopedDb, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              earlierCalls,
              previous: (await previous)[0],
              current,
            })
          : { diagnostics: null, accountChange: null };
      storing = sent(
        scopedDb
          .insert(schema.modelCallFacts)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            turnAttemptId: input.turnAttemptId ?? null,
            sourceKey: input.sourceKey,
            provider: input.provider,
            providerApi: input.providerApi,
            model: input.model,
            billingPath: input.billingPath,
            turnSource: turn?.source ?? null,
            initiatorKind: turn?.initiatorKind ?? null,
            initiatorSubjectId: turn?.initiatorSubjectId ?? null,
            scheduledTaskId,
            inputTokens: input.inputTokens ?? null,
            outputTokens: input.outputTokens ?? null,
            cachedTokens: input.cachedTokens ?? null,
            cacheWriteTokens: input.cacheWriteTokens ?? null,
            reasoningTokens: input.reasoningTokens ?? null,
            totalTokens: input.totalTokens ?? null,
            pricedCostMicros: input.pricedCostMicros,
            estimatedProviderCostMicros: input.estimatedProviderCostMicros ?? null,
            equivalentCreditCostMicros: input.equivalentCreditCostMicros ?? null,
            pricingSource: input.pricingSource ?? null,
            listUncachedInputCostMicros: classes?.uncachedInput ?? null,
            listCacheReadCostMicros: classes?.cacheRead ?? null,
            listCacheWriteCostMicros: classes?.cacheWrite ?? null,
            listOutputCostMicros: classes?.output ?? null,
            listCostIsApprox: classes == null ? null : (input.listByClassApprox ?? false),
            contextContributions,
            contextSummary,
            connectionId: input.connectionId ?? null,
            ...modelCallTimingColumns(timing),
            promptCacheDiagnostics,
            processingResidency:
              parseModelCallProcessingResidency(input.processingResidency) ??
              modelCallProcessingResidency(null),
            responseStatus: input.responseStatus ?? null,
            usageEstimated: input.usageEstimated === true ? true : null,
            occurredAt,
          })
          .onConflictDoUpdate({
            target: [
              schema.modelCallFacts.workspaceId,
              schema.modelCallFacts.turnId,
              schema.modelCallFacts.sourceKey,
            ],
            set: {
              turnAttemptId: sql`coalesce(${schema.modelCallFacts.turnAttemptId}, excluded.turn_attempt_id)`,
              scheduledTaskId: sql`coalesce(${schema.modelCallFacts.scheduledTaskId}, excluded.scheduled_task_id)`,
              initiatorKind: sql`coalesce(${schema.modelCallFacts.initiatorKind}, excluded.initiator_kind)`,
              initiatorSubjectId: sql`coalesce(${schema.modelCallFacts.initiatorSubjectId}, excluded.initiator_subject_id)`,
              turnSource: sql`coalesce(${schema.modelCallFacts.turnSource}, excluded.turn_source)`,
              estimatedProviderCostMicros: sql`coalesce(${schema.modelCallFacts.estimatedProviderCostMicros}, excluded.estimated_provider_cost_micros)`,
              equivalentCreditCostMicros: sql`coalesce(${schema.modelCallFacts.equivalentCreditCostMicros}, excluded.equivalent_credit_cost_micros)`,
              pricingSource: sql`coalesce(${schema.modelCallFacts.pricingSource}, excluded.pricing_source)`,
              listUncachedInputCostMicros: sql`coalesce(${schema.modelCallFacts.listUncachedInputCostMicros}, excluded.list_uncached_input_cost_micros)`,
              listCacheReadCostMicros: sql`coalesce(${schema.modelCallFacts.listCacheReadCostMicros}, excluded.list_cache_read_cost_micros)`,
              listCacheWriteCostMicros: sql`coalesce(${schema.modelCallFacts.listCacheWriteCostMicros}, excluded.list_cache_write_cost_micros)`,
              listOutputCostMicros: sql`coalesce(${schema.modelCallFacts.listOutputCostMicros}, excluded.list_output_cost_micros)`,
              listCostIsApprox: sql`coalesce(${schema.modelCallFacts.listCostIsApprox}, excluded.list_cost_is_approx)`,
              contextContributions: sql`coalesce(${schema.modelCallFacts.contextContributions}, excluded.context_contributions)`,
              contextSummary: sql`coalesce(${schema.modelCallFacts.contextSummary}, excluded.context_summary)`,
              connectionId: sql`coalesce(${schema.modelCallFacts.connectionId}, excluded.connection_id)`,
              preDispatchMs: sql`coalesce(${schema.modelCallFacts.preDispatchMs}, excluded.pre_dispatch_ms)`,
              timeToFirstTokenMs: sql`coalesce(${schema.modelCallFacts.timeToFirstTokenMs}, excluded.time_to_first_token_ms)`,
              timeToFirstTextMs: sql`coalesce(${schema.modelCallFacts.timeToFirstTextMs}, excluded.time_to_first_text_ms)`,
              durationMs: sql`coalesce(${schema.modelCallFacts.durationMs}, excluded.duration_ms)`,
              promptCacheDiagnostics: sql`coalesce(${schema.modelCallFacts.promptCacheDiagnostics}, excluded.prompt_cache_diagnostics)`,
              processingResidency: sql`coalesce(${schema.modelCallFacts.processingResidency}, excluded.processing_residency)`,
            },
          })
          .returning(),
      );
      // A savepoint has no COMMIT to send along, and its scope is restored next.
      if (isTransactionHandle(db)) await storing;
      return { turnSurface: turn?.surface ?? null, accountChange };
    },
    {
      sendFirst: (opening) => {
        asked = readFirst(opening);
      },
    },
  );
  // Sent with COMMIT; had it failed, the transaction would have thrown that.
  const [row] = (await storing) ?? [];
  if (!row) {
    throw new Error("Failed to record model call fact");
  }
  return { ...mapModelCallFact(row), ...read };
}

function turnOfModelCall(scopedDb: Database, input: { workspaceId: string; turnId: string }) {
  return scopedDb
    .select({
      source: schema.sessionTurns.source,
      surface: schema.sessionTurns.surface,
      initiatorKind: schema.sessionTurns.initiatorKind,
      initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
      initiatorContext: schema.sessionTurns.initiatorContext,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.id, input.turnId),
      ),
    )
    .limit(1);
}

/** The measured calls of the same model in the same session before this one. */
function earlierMeasuredCalls(input: {
  workspaceId: string;
  sessionId: string;
  model: string;
  current: PromptCacheCallSample;
}) {
  return and(
    eq(schema.modelCallFacts.workspaceId, input.workspaceId),
    eq(schema.modelCallFacts.sessionId, input.sessionId),
    eq(schema.modelCallFacts.model, input.model),
    gt(schema.modelCallFacts.inputTokens, 0),
    lt(schema.modelCallFacts.occurredAt, input.current.occurredAt),
    ne(schema.modelCallFacts.sourceKey, input.current.sourceKey),
  );
}

type EarlierMeasuredCalls = ReturnType<typeof earlierMeasuredCalls>;

function lastMeasuredCall(scopedDb: Database, earlierCalls: EarlierMeasuredCalls) {
  return scopedDb
    .select({
      sourceKey: schema.modelCallFacts.sourceKey,
      inputTokens: schema.modelCallFacts.inputTokens,
      cachedTokens: schema.modelCallFacts.cachedTokens,
      connectionId: schema.modelCallFacts.connectionId,
      occurredAt: schema.modelCallFacts.occurredAt,
      promptCacheDiagnostics: schema.modelCallFacts.promptCacheDiagnostics,
    })
    .from(schema.modelCallFacts)
    .where(earlierCalls)
    .orderBy(desc(schema.modelCallFacts.occurredAt))
    .limit(1);
}

/**
 * What the previous measured prompt of the same model in the same session says
 * about this call: its prompt-cache observation with a warm-miss
 * classification, and whether the subscription account changed in between.
 * An interrupted call can record zero or unknown input. Keep its observation,
 * but use only positive input counts for both the predecessor and the first
 * prompt's shared-prefix baseline. A cache read count is not required.
 */
async function comparisonWithPreviousCall(
  scopedDb: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    earlierCalls: EarlierMeasuredCalls;
    previous: Awaited<ReturnType<typeof lastMeasuredCall>>[number] | undefined;
    current: PromptCacheCallSample;
  },
): Promise<{
  diagnostics: PromptCacheDiagnostics | null;
  accountChange: ModelCallAccountChange | null;
}> {
  const { previous } = input;
  const previousSample: PromptCacheCallSample | null = previous
    ? {
        sourceKey: previous.sourceKey,
        inputTokens: previous.inputTokens,
        cachedTokens: previous.cachedTokens,
        connectionId: previous.connectionId,
        occurredAt: previous.occurredAt,
        observation: parsePromptCacheObservation(previous.promptCacheDiagnostics),
      }
    : null;
  let warmMiss = classifyPromptCacheWarmMiss(previousSample, input.current);
  // The session baseline only ever tells an unexplained partial miss apart, so
  // read it for those alone. In a chat that switched models, the model's first
  // call sits behind every call of the earlier model, and reading it for every
  // call cost more than recording the call.
  if (warmMiss?.class === "unexplained" && (input.current.cachedTokens ?? 0) > 0) {
    const [firstCall] = await scopedDb
      .select({ cachedTokens: schema.modelCallFacts.cachedTokens })
      .from(schema.modelCallFacts)
      .where(input.earlierCalls)
      .orderBy(asc(schema.modelCallFacts.occurredAt))
      .limit(1);
    warmMiss = classifyPromptCacheWarmMiss(previousSample, input.current, {
      firstCallCachedTokens: firstCall?.cachedTokens ?? null,
    });
  }
  const observation = input.current.observation;
  return {
    diagnostics:
      observation || warmMiss ? { ...observation, ...(warmMiss ? { warmMiss } : {}) } : null,
    accountChange: await accountChangeBetweenCalls(scopedDb, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      previous: previousSample,
      current: input.current,
    }),
  };
}

/**
 * The change of subscription connection between two calls, or null. The reason
 * comes from the chat's binding to the connection that served this call and is
 * read only when there was a change.
 */
async function accountChangeBetweenCalls(
  scopedDb: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    previous: PromptCacheCallSample | null;
    current: PromptCacheCallSample;
  },
): Promise<ModelCallAccountChange | null> {
  const { previous, current } = input;
  if (!previous?.connectionId || !current.connectionId) return null;
  if (previous.connectionId === current.connectionId) return null;
  const [binding] = await scopedDb
    .select({ reason: schema.subscriptionSessionBindings.lastSwitchReason })
    .from(schema.subscriptionSessionBindings)
    .where(
      and(
        eq(schema.subscriptionSessionBindings.workspaceId, input.workspaceId),
        eq(schema.subscriptionSessionBindings.sessionId, input.sessionId),
        eq(schema.subscriptionSessionBindings.connectionId, current.connectionId),
      ),
    )
    .limit(1);
  const gapMs = Math.max(0, current.occurredAt.getTime() - previous.occurredAt.getTime());
  return {
    reason:
      MODEL_CALL_ACCOUNT_CHANGE_REASONS.find((reason) => reason === binding?.reason) ?? "unknown",
    gapMs,
    warm: gapMs <= PROMPT_CACHE_IDLE_GAP_MS,
  };
}
