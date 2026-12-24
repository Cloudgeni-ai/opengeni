import type { ModelProviderApi, Settings } from "@opengeni/config";
import type {
  LatencyMode,
  ModelCallProcessingResidencyV1,
  ModelContextContributionSummary,
  ModelContextUsageSummary,
  PromptCacheObservation,
} from "@opengeni/contracts";
import {
  type InsightsUsageSource,
  classifyInsightsUsageSource,
} from "@opengeni/contracts/insights-usage";
import type { ModelUsageBillingRecord } from "@opengeni/core";
import {
  type ModelCallResponseStatus,
  type ModelCallTiming,
  recordModelCallFact,
} from "@opengeni/db";
import {
  type ModelCallUsageInput,
  type ModelResponseUsage,
  type UnsuccessfulModelResponse,
  modelResponseUsageFromResponse,
} from "@opengeni/runtime";
import { randomUUID } from "node:crypto";
import {
  recordModelResponseUsage,
  recordPromptCacheDiagnostics,
  recordSubscriptionAccountUse,
} from "../../../observability-metrics/model-usage";
import type { TurnActivityServices as ActivityServices } from "../../types";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import { modelMetricProductId, modelUsageSourceKey } from "./identity";
import {
  type UnreportedUsageCalibration,
  addStreamedOutputEstimate,
  estimateUnreportedModelCallUsage,
} from "./response-estimates";
import { unchargedModelUsageBilling } from "./settlement";

/**
 * Per-model usage and estimated provider cost for one authoritative response.
 * Call only after the durable usage event was accepted as current (the same
 * fence as the Insights fact). Best-effort: never throws.
 */
export function recordAuthoritativeModelUsageMetrics(input: {
  observability: ActivityServices["observability"];
  settings: Settings;
  provider: string;
  model: string;
  externallyBilled: boolean;
  billing: ModelUsageBillingRecord;
  usageSource?: InsightsUsageSource | undefined;
  /** Provider-run web searches this response billed, when the provider reports them. */
  webSearchRequests?: number | undefined;
}): void {
  try {
    const telemetry = input.billing.normalizedUsage.telemetry;
    recordModelResponseUsage(input.observability, {
      provider: input.provider,
      model: modelMetricProductId(input.settings, input.provider, input.model),
      payer: input.externallyBilled ? "external" : "deployment",
      tokens: telemetry,
      estimatedProviderCostMicros: input.billing.estimatedProviderCostMicros,
      pricingSource: input.billing.pricingSource,
      source: input.usageSource ?? "other",
      ...(input.webSearchRequests ? { webSearchRequests: input.webSearchRequests } : {}),
    });
  } catch {
    // Durable event + billing already committed; metrics are best-effort only.
  }
}

function isForeignKeyViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "23503" || causeCode === "23503";
}

/** Soft-fail Insights fact write — never throws into the billing/emit path. */
export async function recordAuthoritativeModelCallFact(input: {
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnAttemptId: string;
  sourceKey: string;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  billing: ModelUsageBillingRecord;
  /** The shared-core subscription connection that served the call, if any. */
  subscriptionConnectionId?: string | null;
  contextContributions?: readonly ModelContextContributionSummary[] | null;
  /** Content-free summary of the call's request, paired with its input tokens. */
  contextSummary?: ModelContextUsageSummary | null;
  timing?: ModelCallTiming | null;
  /** Prompt-cache observation; the fact write classifies a warm miss from it. */
  promptCache?: PromptCacheObservation | null;
  /** Processing residency of the route that served the call. */
  processingResidency: ModelCallProcessingResidencyV1;
  /** Set only for a provider response that ended failed or incomplete. */
  responseStatus?: ModelCallResponseStatus | null;
  /** The tokens are a local estimate: the provider billed the call but reported no usage. */
  usageEstimated?: boolean;
}): Promise<InsightsUsageSource> {
  try {
    const telemetry = input.billing.normalizedUsage.telemetry;
    const fact = (connectionId: string | null) => ({
      connectionId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      turnAttemptId: input.turnAttemptId,
      sourceKey: input.sourceKey,
      provider: input.billing.upstreamProvider ?? input.provider,
      providerApi: input.providerApi,
      model: input.model,
      billingPath: input.billing.billingPath,
      pricedCostMicros: input.billing.pricedCostMicros,
      estimatedProviderCostMicros: input.billing.estimatedProviderCostMicros,
      equivalentCreditCostMicros: input.billing.equivalentCreditCostMicros,
      pricingSource: input.billing.pricingSource,
      listByClassMicros: input.billing.listByClassMicros ?? null,
      listByClassApprox: input.billing.listByClassApprox ?? false,
      inputTokens: telemetry.inputTokens,
      outputTokens: telemetry.outputTokens,
      cachedTokens: telemetry.cachedTokens,
      cacheWriteTokens: telemetry.cacheWriteTokens,
      reasoningTokens: telemetry.reasoningTokens,
      totalTokens: input.billing.normalizedUsage.totalTokens,
      timing: input.timing ?? null,
      ...(input.contextContributions !== undefined
        ? { contextContributions: input.contextContributions }
        : {}),
      contextSummary: input.contextSummary ?? null,
      promptCache: input.promptCache ?? null,
      processingResidency: input.processingResidency,
      ...(input.responseStatus ? { responseStatus: input.responseStatus } : {}),
      ...(input.usageEstimated ? { usageEstimated: true } : {}),
    });
    let connectionId = input.subscriptionConnectionId ?? null;
    let recorded: Awaited<ReturnType<typeof recordModelCallFact>> | undefined;
    try {
      recorded = await recordModelCallFact(input.db, fact(connectionId));
    } catch (error) {
      // The served connection was deleted mid-turn: keep the usage fact and
      // drop only its attribution, never the whole fact.
      if (!connectionId || !isForeignKeyViolation(error)) throw error;
      connectionId = null;
      recorded = await recordModelCallFact(input.db, fact(connectionId));
    }
    recordPromptCacheDiagnostics(input.observability, {
      provider: input.billing.upstreamProvider ?? input.provider,
      model: input.model,
      diagnostics: recorded?.promptCacheDiagnostics ?? null,
      cachedTokens: telemetry.cachedTokens,
    });
    if (connectionId !== null)
      recordSubscriptionAccountUse(input.observability, {
        provider: input.billing.upstreamProvider ?? input.provider,
        model: input.model,
        change: recorded?.accountChange ?? null,
      });
    return classifyInsightsUsageSource(recorded?.turnSurface, recorded?.scheduledTaskId != null);
  } catch (error) {
    input.observability.warn("model call fact persist failed", {
      ...safeErrorDiagnostic(error),
    });
    return "other";
  }
}

/**
 * A provider response that ended failed, incomplete or interrupted. The
 * provider bills it, but the response gave the turn nothing, so it charges no
 * credits, counts toward no cap and writes no usage event: only the call's
 * Insights fact records it, marked with how it ended, so per-call records
 * reconcile with the provider's bill. A failed or incomplete response records
 * the usage it reported. An interrupted one records an estimate, marked as
 * estimated: what it had reported plus its streamed output, or, when it had
 * reported nothing, a local estimate (see estimateUnreportedModelCallUsage). The
 * fact is keyed by the provider's response id (a retry is a new response
 * with its own id) and its writer is idempotent per key, so a response is
 * never recorded twice. Soft-fails like every fact write. Returns whether
 * there was usage to record.
 */
export async function recordUnsuccessfulModelResponseUsage(input: {
  report: UnsuccessfulModelResponse;
  settings: Settings;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnAttemptId: string;
  dispatchId: string | null;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  latencyMode?: LatencyMode;
  externallyBilled: boolean;
  chargesOpenGeniCredits?: boolean;
  byok?: boolean;
  creditPolicyRevision?: number | undefined;
  subscriptionConnectionId?: string | null;
  processingResidency: ModelCallProcessingResidencyV1;
  /**
   * For an interrupted response that reported no usage: the run's calibration
   * and the local context estimate of the interrupted request.
   */
  unreportedUsage?: {
    calibration: UnreportedUsageCalibration;
    contextParts: readonly number[] | null | undefined;
  };
}): Promise<boolean> {
  const report = input.report;
  let usage: ModelCallUsageInput | null;
  let gatewayBilling: ModelResponseUsage["gatewayBilling"];
  let responseId: string | undefined;
  const reported = modelResponseUsageFromResponse(report.response);
  if (report.status === "interrupted" && !reported) {
    usage = input.unreportedUsage
      ? estimateUnreportedModelCallUsage({
          calibration: input.unreportedUsage.calibration,
          contextParts: input.unreportedUsage.contextParts,
          outputText: report.streamedText,
        })
      : null;
    responseId = report.responseId;
  } else {
    usage = reported?.usage ?? null;
    if (usage && report.status === "interrupted")
      usage = addStreamedOutputEstimate(usage, report.streamedText);
    gatewayBilling = reported?.gatewayBilling;
    responseId = report.status === "interrupted" ? report.responseId : reported?.responseId;
  }
  if (!usage) return false;
  const sourceKey = modelUsageSourceKey({
    responseId,
    dispatchId: input.dispatchId,
    positionalKey: `unsuccessful-response-${randomUUID()}`,
  });
  const billing = unchargedModelUsageBilling(input, {
    sourceKey,
    usage,
    ...(gatewayBilling ? { gatewayBilling } : {}),
  });
  await recordAuthoritativeModelCallFact({
    db: input.db,
    observability: input.observability,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    turnAttemptId: input.turnAttemptId,
    sourceKey,
    provider: input.provider,
    providerApi: input.providerApi,
    model: input.model,
    billing,
    subscriptionConnectionId: input.subscriptionConnectionId ?? null,
    processingResidency: input.processingResidency,
    responseStatus: report.status,
    ...(report.status === "interrupted" ? { usageEstimated: true } : {}),
  });
  return true;
}
