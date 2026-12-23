import type { ModelProviderApi, Settings } from "@opengeni/config";
import type {
  ModelCallProcessingResidencyV1,
  ModelContextContributionSummary,
  PromptCacheRequestFingerprint,
} from "@opengeni/contracts";
import { type ModelResponseUsage, normalizeModelCallUsage } from "@opengeni/runtime";
import { modelCallAccountContext } from "../../../observability-metrics/model-usage";
import type { TurnActivityServices as ActivityServices } from "../../types";
import {
  type CompactionModelUsageEventState,
  type ModelCallPurpose,
  type TurnEventPublisher,
  promptCacheObservation,
} from "./events";
import { modelUsageSourceKey } from "./identity";
import { recordAuthoritativeModelCallFact, recordAuthoritativeModelUsageMetrics } from "./metrics";
import {
  emitModelCallUsage,
  recordCompletedModelCallBeforeOwnershipFences,
  recordModelUsageAndDebitCredits,
} from "./settlement";

export function createCompactionModelUsageEventState(
  claimedSourceKeys: Set<string> = new Set<string>(),
): CompactionModelUsageEventState {
  return { usageCount: 0, claimedSourceKeys };
}

export const createSessionTitleModelUsageEventState = createCompactionModelUsageEventState;

/**
 * Apply the same source-key authority ordering to the compaction summarizer's
 * usage callback. The summarizer can retry or mirror a terminal response just
 * like the main stream, so claim before lease renewal, billing, durable usage,
 * logging, or cache metrics. Durable source-key idempotency remains the
 * cross-process authority after a worker restart.
 */
export async function processCompactionModelUsageEvent(input: {
  usage: ModelResponseUsage;
  state: CompactionModelUsageEventState;
  sourceKind?: Exclude<ModelCallPurpose, "main">;
  dispatchId: string | null;
  settings: Settings;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  publish: TurnEventPublisher | null;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnAttemptId: string;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  externallyBilled: boolean;
  chargesOpenGeniCredits?: boolean;
  countsTowardTokenCap?: boolean;
  /** Served by the person's own API key (the turn's funding): pays the platform fee. */
  byok?: boolean;
  creditPolicyRevision?: number | undefined;
  servingCredentialId: string | null;
  priorSessionCredentialId: string | null;
  /** The shared-core subscription connection that served the call (billing attribution). */
  subscriptionConnectionId?: string | null;
  emittedSourceKeys: Set<string>;
  renewLease: () => Promise<void>;
  leaseLost: () => boolean;
  leaseLostMessage: string;
  contextContributions?: readonly ModelContextContributionSummary[] | null;
  /** Wire fingerprint of the compaction request this usage belongs to. */
  promptCacheRequest?: () => Promise<PromptCacheRequestFingerprint | null> | null;
  /** Processing residency of the route that served the call (see `servedRouteProcessingResidency`). */
  processingResidency: ModelCallProcessingResidencyV1;
}): Promise<
  | { status: "duplicate"; sourceKey: string }
  | { status: "processed"; sourceKey: string; authoritative: boolean }
> {
  const purpose = input.sourceKind ?? "compaction";
  const usageOrdinal = input.state.usageCount + 1;
  const sourceKey = modelUsageSourceKey({
    responseId: input.usage.responseId,
    dispatchId: input.dispatchId,
    positionalKey: `${purpose}-${usageOrdinal}`,
  });
  if (input.state.claimedSourceKeys.has(sourceKey)) {
    return { status: "duplicate", sourceKey };
  }
  input.state.claimedSourceKeys.add(sourceKey);
  input.state.usageCount = usageOrdinal;
  const promptCacheRequest = input.promptCacheRequest?.() ?? null;

  const accountContext = modelCallAccountContext({
    servingCredentialId: input.servingCredentialId,
    priorSessionCredentialId: input.priorSessionCredentialId,
    isFirstCallOfTurn: usageOrdinal === 1,
  });
  const normalizedUsage = normalizeModelCallUsage(input.usage.usage);
  let authoritative = false;
  await recordCompletedModelCallBeforeOwnershipFences({
    renewLease: input.renewLease,
    leaseLost: input.leaseLost,
    leaseLostMessage: input.leaseLostMessage,
    recordUsage: async () => {
      const billing = await recordModelUsageAndDebitCredits(input.settings, input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        turnAttemptId: input.turnAttemptId,
        model: input.model,
        creditPolicyRevision: input.creditPolicyRevision,
        externallyBilled: input.externallyBilled,
        ...(input.byok !== undefined ? { byok: input.byok } : {}),
        ...(input.chargesOpenGeniCredits !== undefined
          ? { chargesOpenGeniCredits: input.chargesOpenGeniCredits }
          : {}),
        ...(input.countsTowardTokenCap !== undefined
          ? { countsTowardTokenCap: input.countsTowardTokenCap }
          : {}),
        usage: input.usage.usage,
        normalizedUsage,
        gatewayBilling: input.usage.gatewayBilling,
        webSearchRequests: input.usage.webSearchRequests,
        sourceKey,
        observability: input.observability,
        metricProvider: input.provider,
      });
      authoritative = await emitModelCallUsage({
        observability: input.observability,
        publish: input.publish,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        provider: input.provider,
        providerApi: input.providerApi,
        model: input.model,
        purpose,
        sourceKey,
        usage: input.usage,
        normalizedUsage,
        ...(billing ? { billingPath: billing.billingPath } : {}),
        ...(billing ? { billingSnapshot: billing } : {}),
        ...(billing?.upstreamProvider ? { upstreamProvider: billing.upstreamProvider } : {}),
        servingAccountHash: accountContext.servingAccountHash,
        accountChangedFromPrevCall: accountContext.accountChangedFromPrevCall,
        emittedSourceKeys: input.emittedSourceKeys,
        processingResidency: input.processingResidency,
      });
      if (authoritative && billing) {
        const usageSource = await recordAuthoritativeModelCallFact({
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
          ...(input.contextContributions !== undefined
            ? { contextContributions: input.contextContributions }
            : {}),
          promptCache: await promptCacheObservation(
            input.usage,
            promptCacheRequest,
            input.settings.deploymentRevision,
          ),
          processingResidency: input.processingResidency,
        });
        recordAuthoritativeModelUsageMetrics({
          observability: input.observability,
          settings: input.settings,
          provider: input.provider,
          model: input.model,
          externallyBilled: input.externallyBilled,
          billing,
          usageSource,
        });
      }
    },
  });
  return { status: "processed", sourceKey, authoritative };
}

export async function processSessionTitleModelUsageEvent(
  input: Omit<Parameters<typeof processCompactionModelUsageEvent>[0], "sourceKind">,
): ReturnType<typeof processCompactionModelUsageEvent> {
  return await processCompactionModelUsageEvent({
    ...input,
    sourceKind: "session-title",
  });
}
