import {
  type ModelProviderApi,
  type ModelUsageInput,
  type Settings,
  builtinModelResidency,
} from "@opengeni/config";
import {
  type LatencyMode,
  type ModelCallProcessingResidencyV1,
  type ModelResidencyV1,
  type SessionEvent,
  modelCallProcessingResidency,
  parseModelCallProcessingResidency,
} from "@opengeni/contracts";
import {
  type ModelUsageBillingRecord,
  type ModelUsageSettlementCharges,
  type ModelUsageSettlementInput,
  planModelUsageSettlement,
  sessionUsageMeterAmountMicros,
  settleModelUsage,
} from "@opengeni/core";
import {
  type ModelCallTiming,
  type SessionEventMutation,
  type SessionEventProjection,
  isStoredVerbatimAsLosslessJsonString,
  listModelUsageOwedSinceSettled,
  listOwedModelUsageSettlements,
  markModelUsageSettled,
} from "@opengeni/db";
import {
  type ModelCallUsageInput,
  type ModelCallUsageNormalization,
  type ModelResponseUsage,
  normalizeModelCallUsage,
} from "@opengeni/runtime";
import {
  recordCreditMicros,
  recordModelCacheTokens,
  recordModelCreditsCharged,
} from "../../../observability-metrics/model-usage";
import type { TurnActivityServices as ActivityServices } from "../../types";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import {
  holdSessionUsageReceipt,
  releaseHeldSessionUsageReceiptMeteredByEvent,
} from "../session-usage-custody";
import type { ModelCallPurpose, TurnEventPublisher } from "./events";
import { modelMetricProductId } from "./identity";

/**
 * A provider call has already consumed tokens by the time its usage frame is
 * available. Losing the Codex credential lease at the renewal checkpoint must
 * stop the result from becoming authoritative, but it must not erase accounting
 * truth for the call that already happened. Meter first, then surface the lost
 * lease, then write attempt-owned token/context signals. A replaced attempt can
 * reject those signals without erasing the provider usage already incurred.
 */
export async function recordCompletedModelCallBeforeOwnershipFences(input: {
  renewLease: () => Promise<void>;
  recordUsage: () => Promise<void>;
  leaseLost: () => boolean;
  leaseLostMessage: string;
  recordAttemptSignals?: () => Promise<void>;
}): Promise<void> {
  await input.renewLease();
  await input.recordUsage();
  if (input.leaseLost()) {
    throw new Error(input.leaseLostMessage);
  }
  await input.recordAttemptSignals?.();
}

/**
 * Where the route that served a call processes data: the resolved configured
 * model's residency record, or the built-in provider's record for the legacy
 * unlisted-model fallback (no resolved model). It is never inferred from a
 * model or provider name. A route whose record cannot be read is unknown.
 */
export function servedRouteProcessingResidency(
  settings: Settings,
  route: { configured: { residency?: ModelResidencyV1 | undefined } } | null | undefined,
  builtinModelId: string,
): ModelCallProcessingResidencyV1 {
  try {
    return modelCallProcessingResidency(
      route ? route.configured.residency : builtinModelResidency(settings, builtinModelId),
    );
  } catch {
    return modelCallProcessingResidency(null);
  }
}

/** Only the claim fields are recorded, whatever the caller passed. */
function modelCallProcessingResidencyClaim(
  residency: ModelCallProcessingResidencyV1,
): ModelCallProcessingResidencyV1 {
  return parseModelCallProcessingResidency(residency) ?? modelCallProcessingResidency(null);
}

export async function emitModelCallUsage(input: {
  observability: ActivityServices["observability"];
  publish: TurnEventPublisher | null;
  project?: SessionEventProjection;
  additionalEvents?: Parameters<TurnEventPublisher>[0];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  /** Why the worker made this call; durable event and log line only, never a metric label. */
  purpose: ModelCallPurpose;
  sourceKey: string;
  usage: ModelResponseUsage | { usage?: unknown | null } | null;
  normalizedUsage?: ModelCallUsageNormalization;
  /** Accepted billing authority persisted for Insights repair after a soft fact-write failure. */
  billingPath?: ModelUsageBillingRecord["billingPath"];
  /** Accepted comparisons are frozen with the event, not repriced during fact repair. */
  billingSnapshot?: Pick<
    ModelUsageBillingRecord,
    | "pricedCostMicros"
    | "estimatedProviderCostMicros"
    | "equivalentCreditCostMicros"
    | "pricingSource"
    | "listByClassMicros"
    | "listByClassApprox"
  >;
  /** Validated Gateway endpoint provider persisted for exact Insights repair. */
  upstreamProvider?: string;
  emittedSourceKeys?: Set<string>;
  /** Worker-measured call timing, stored with the event for Insights repair. */
  timing?: ModelCallTiming | null;
  /**
   * Processing residency of the route that served the call, stored with the
   * event so a fact rebuilt from it keeps the route's recorded region.
   */
  processingResidency: ModelCallProcessingResidencyV1;
  /**
   * What recovery needs to settle this response's ledger again when the
   * event commits before its billing writes (see `settleRecordedModelUsage`).
   */
  settlement?: RecordedModelUsageSettlementV1;
  /** Committed in the same transaction as the event, before `project`. */
  mutate?: SessionEventMutation<"event">;
}): Promise<boolean> {
  const usage =
    input.usage && typeof input.usage === "object" && "usage" in input.usage
      ? (input.usage as { usage?: unknown }).usage
      : null;
  if (!usage || typeof usage !== "object") {
    return false;
  }
  if (input.emittedSourceKeys?.has(input.sourceKey)) return false;
  const normalizedUsage =
    input.normalizedUsage ?? normalizeModelCallUsage(usage as ModelCallUsageInput);
  const telemetry = normalizedUsage.telemetry;
  const appended = await input.publish?.(
    [
      {
        type: "agent.model.usage",
        payload: {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          provider: input.provider,
          providerApi: input.providerApi,
          model: input.model,
          purpose: input.purpose,
          sourceKey: input.sourceKey,
          ...(input.billingPath ? { billingPath: input.billingPath } : {}),
          ...(input.upstreamProvider ? { upstreamProvider: input.upstreamProvider } : {}),
          ...(input.billingSnapshot
            ? {
                pricedCostMicros: input.billingSnapshot.pricedCostMicros,
                estimatedProviderCostMicros: input.billingSnapshot.estimatedProviderCostMicros,
                equivalentCreditCostMicros: input.billingSnapshot.equivalentCreditCostMicros,
                pricingSource: input.billingSnapshot.pricingSource,
                listByClassMicros: input.billingSnapshot.listByClassMicros ?? null,
                listByClassApprox: input.billingSnapshot.listByClassApprox ?? false,
              }
            : {}),
          ...(input.timing ? { timing: input.timing } : {}),
          processingResidency: modelCallProcessingResidencyClaim(input.processingResidency),
          ...telemetry,
          ...(input.settlement ? { settlement: input.settlement } : {}),
        },
      },
      ...(input.additionalEvents ?? []),
    ],
    true,
    input.mutate,
    input.project,
  );
  input.emittedSourceKeys?.add(input.sourceKey);
  const authoritative = isCanonicalModelUsage(appended?.events ?? [], input.sourceKey);
  if (!authoritative) return false;
  releaseReceiptMeteredByCommittedEvent(input, telemetry);
  try {
    input.observability.info("model call usage", {
      provider: input.provider,
      providerApi: input.providerApi,
      model: input.model,
      purpose: input.purpose,
      inputTokens: telemetry.inputTokens,
      outputTokens: telemetry.outputTokens,
      cachedTokens: telemetry.cachedTokens,
      cacheWriteTokens: telemetry.cacheWriteTokens,
      reasoningTokens: telemetry.reasoningTokens,
    });
    if (normalizedUsage.rejectedFields.length > 0) {
      input.observability.warn("model call usage fields rejected", {
        provider: input.provider,
        providerApi: input.providerApi,
        model: input.model,
        rejectedFields: normalizedUsage.rejectedFields.join(","),
      });
    }
  } catch {
    // Durable event + billing already committed; logging is best-effort only.
  }
  try {
    applyCodexCacheTelemetry(input.observability, input.provider, normalizedUsage);
  } catch {
    // Durable event + billing already committed; metrics are best-effort only.
  }
  return true;
}

export function isCanonicalModelUsage(events: SessionEvent[], sourceKey: string): boolean {
  return events.some(
    (event) =>
      event.type === "agent.model.usage" &&
      event.turnAssociation === "current" &&
      event.payload !== null &&
      typeof event.payload === "object" &&
      (event.payload as Record<string, unknown>).sourceKey === sourceKey,
  );
}

const METERED_PRICING_SOURCES = new Set(["configured_list_price", "gateway_reported"]);

const MAX_METERED_SOURCE_KEY_BYTES = 1024;

/**
 * The committed `agent.model.usage` event metered this call's task usage in
 * its own transaction (the database trigger applies `<turnId>:<sourceKey>`
 * with the payload's amount; a failure would have rolled the event back).
 * Drop a held receipt for that identity when the event carried exactly its
 * amount, mirroring the trigger's acceptance rules conservatively: anything
 * the trigger might value differently keeps the hold for the direct write.
 * A source key the lossless codec stores encoded (NUL, a lone surrogate, the
 * codec prefix) reaches the trigger as a different string and identity, so it
 * never counts as metered here: the hold stays and fails closed.
 */
export function releaseReceiptMeteredByCommittedEvent(
  input: Parameters<typeof receiptMeteredByCommittedEvent>[0] & {
    sessionId: string;
    turnId: string;
  },
  telemetry: Parameters<typeof receiptMeteredByCommittedEvent>[1],
): void {
  const metered = receiptMeteredByCommittedEvent(input, telemetry);
  if (!metered) return;
  releaseHeldSessionUsageReceiptMeteredByEvent({
    sessionId: input.sessionId,
    sourceId: `${input.turnId}:${input.sourceKey}`,
    ...metered,
  });
}

/**
 * The receipt a committed, current `agent.model.usage` event metered through
 * its database trigger, or null when the trigger cannot have metered this
 * identity (see `releaseReceiptMeteredByCommittedEvent`).
 */
export function receiptMeteredByCommittedEvent(
  input: {
    sourceKey: string;
    billingSnapshot?: Pick<
      ModelUsageBillingRecord,
      "estimatedProviderCostMicros" | "pricingSource"
    >;
  },
  telemetry: { inputTokens?: number | null; outputTokens?: number | null },
): { amountMicros: number | null; pricingSource: string | null } | null {
  if (!isStoredVerbatimAsLosslessJsonString(input.sourceKey)) return null;
  const keyBytes = new TextEncoder().encode(input.sourceKey).byteLength;
  if (keyBytes < 1 || keyBytes > MAX_METERED_SOURCE_KEY_BYTES) return null;
  const estimated = input.billingSnapshot?.estimatedProviderCostMicros ?? null;
  const pricingSource = input.billingSnapshot?.pricingSource ?? null;
  const tokens = (value: number | null | undefined) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 1e15
      ? value
      : null;
  const eventAmount =
    estimated !== null &&
    Number.isSafeInteger(estimated) &&
    estimated >= 0 &&
    estimated < 1e16 &&
    pricingSource !== null &&
    METERED_PRICING_SOURCES.has(pricingSource)
      ? sessionUsageMeterAmountMicros({
          estimatedProviderCostMicros: estimated,
          gatewayReported: pricingSource === "gateway_reported",
          inputTokens: tokens(telemetry.inputTokens),
          outputTokens: tokens(telemetry.outputTokens),
        })
      : null;
  return { amountMicros: eventAmount, pricingSource: eventAmount === null ? null : pricingSource };
}

/**
 * Apply one authoritative, normalized model-call usage frame to the shared
 * prompt-cache metrics. The durable source-key fence in `emitModelCallUsage`
 * owns idempotency; this helper must never receive raw provider values.
 */
export function applyCodexCacheTelemetry(
  observability: ActivityServices["observability"],
  provider: string,
  normalizedUsage: ModelCallUsageNormalization,
): void {
  const { telemetry } = normalizedUsage;
  recordModelCacheTokens(observability, provider, {
    cachedTokens: telemetry.cachedTokens,
    cacheWriteTokens: telemetry.cacheWriteTokens,
    promptTokens: telemetry.inputTokens,
    // A Responses terminal event without a usage object reaches here as the
    // SDK's all-zero usage with empty details; it reported nothing. Malformed
    // counts were reported, so they stay a missing cache field.
    usageReported: !(
      normalizedUsage.rejectedFields.length === 0 &&
      telemetry.cachedTokens === null &&
      !telemetry.inputTokens &&
      !telemetry.outputTokens
    ),
  });
}

/** A response's own items, committed with its usage in one append. */
export type ResponseItemsCommit = {
  events: Parameters<TurnEventPublisher>[0];
  mutate?: SessionEventMutation<"event">;
  /** The append carrying the items committed. */
  committed: () => void;
};

/**
 * The billing inputs of one response, stored on its `agent.model.usage`
 * event. The event commits before the response's ledger writes, so recovery
 * can settle them later from durable truth alone (settleRecordedModelUsage).
 */
export type RecordedModelUsageSettlementV1 = {
  version: 1;
  chargesOpenGeniCredits: boolean;
  countsTowardTokenCap: boolean;
  byok?: boolean;
  creditPolicyRevision?: number;
  latencyMode?: LatencyMode;
  gatewayBilling?: ModelResponseUsage["gatewayBilling"];
  webSearchRequests?: number;
  normalizedUsage: ModelCallUsageNormalization;
  /** The charges priced at record time, and the key of their last ledger write. */
  charges: ModelUsageSettlementCharges;
};

type RecordedModelUsageInput = Parameters<typeof recordModelUsageAndDebitCredits>[2];

function modelUsageSettlementInput(
  settings: Settings,
  input: RecordedModelUsageInput & { usage: NonNullable<RecordedModelUsageInput["usage"]> },
): ModelUsageSettlementInput {
  return {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    model: input.model,
    chargesOpenGeniCredits: input.chargesOpenGeniCredits ?? !input.externallyBilled,
    countsTowardTokenCap: input.countsTowardTokenCap ?? !input.externallyBilled,
    ...(input.byok !== undefined ? { byok: input.byok } : {}),
    creditPolicyRevision: input.creditPolicyRevision,
    ...(input.gatewayBilling ? { gatewayBilling: input.gatewayBilling } : {}),
    ...(input.webSearchRequests ? { hostedWebSearchRequests: input.webSearchRequests } : {}),
    normalizedUsage: input.normalizedUsage ?? normalizeModelCallUsage(input.usage),
    sourceId: `${input.turnId}:${input.sourceKey}`,
    sessionId: input.sessionId,
    turnId: input.turnId,
    turnAttemptId: input.turnAttemptId,
    usageLimitMetrics: input.observability ?? null,
    // A failed task-usage receipt write never loses or replays the response:
    // custody writes it before the next model request or turn completion.
    receiptCustody: input.atomicReceiptPersistence
      ? null
      : (receipt) =>
          holdSessionUsageReceipt(
            { accountId: input.accountId, workspaceId: input.workspaceId },
            receipt,
          ),
    ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
    ...(input.recordedCharges ? { recordedCharges: input.recordedCharges } : {}),
    ...(input.receiptMeteredByEvent !== undefined
      ? { receiptMeteredByEvent: input.receiptMeteredByEvent }
      : {}),
    debitMetadata: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      sourceKey: input.sourceKey,
    },
    onCreditsDebited: (result) => {
      recordCreditMicros(input.observability, "usage", result.debitedMicros);
      recordModelCreditsCharged(input.observability, {
        provider: input.metricProvider ?? "unknown",
        model: modelMetricProductId(settings, input.metricProvider, input.model),
        debitedMicros: result.debitedMicros,
        grantDebitedMicros: result.grantDebitedMicros,
      });
    },
  };
}

/**
 * The billing record `recordModelUsageAndDebitCredits` would return and the
 * charges it would make, without writing.
 */
export function planRecordedModelUsage(
  settings: Settings,
  input: RecordedModelUsageInput,
): { record: ModelUsageBillingRecord; charges: ModelUsageSettlementCharges } | null {
  if (!input.usage) return null;
  return planModelUsageSettlement(
    settings,
    modelUsageSettlementInput(settings, { ...input, usage: input.usage }),
  );
}

/** The recovery record stored with a response's usage event. */
export function recordedModelUsageSettlement(
  input: RecordedModelUsageInput,
  charges: ModelUsageSettlementCharges,
): RecordedModelUsageSettlementV1 {
  const settlement: RecordedModelUsageSettlementV1 = {
    version: 1,
    chargesOpenGeniCredits: input.chargesOpenGeniCredits ?? !input.externallyBilled,
    countsTowardTokenCap: input.countsTowardTokenCap ?? !input.externallyBilled,
    normalizedUsage: input.normalizedUsage ?? normalizeModelCallUsage(input.usage!),
    charges,
  };
  if (input.byok !== undefined) settlement.byok = input.byok;
  if (input.creditPolicyRevision !== undefined)
    settlement.creditPolicyRevision = input.creditPolicyRevision;
  if (input.latencyMode) settlement.latencyMode = input.latencyMode;
  if (input.gatewayBilling) settlement.gatewayBilling = input.gatewayBilling;
  if (input.webSearchRequests) settlement.webSearchRequests = input.webSearchRequests;
  return settlement;
}

function isRecordedCharges(value: unknown): value is ModelUsageSettlementCharges {
  if (!value || typeof value !== "object") return false;
  const charges = value as Partial<ModelUsageSettlementCharges>;
  const amount = (micros: unknown) => Number.isSafeInteger(micros) && (micros as number) >= 0;
  const hosted = charges.hostedWebSearch;
  return (
    typeof charges.debits === "boolean" &&
    amount(charges.creditCostMicros) &&
    amount(charges.byokPlatformFeeMicros) &&
    (charges.completionKey === null || typeof charges.completionKey === "string") &&
    (hosted === null ||
      (!!hosted &&
        typeof hosted === "object" &&
        amount(hosted.requests) &&
        amount(hosted.providerMicros) &&
        amount(hosted.creditMicros) &&
        Number.isSafeInteger(hosted.marginBps)))
  );
}

function parseRecordedModelUsageSettlement(payload: unknown): {
  model: string;
  sourceKey: string;
  settlement: RecordedModelUsageSettlementV1;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const { model, sourceKey, settlement } = payload as {
    model?: unknown;
    sourceKey?: unknown;
    settlement?: unknown;
  };
  if (typeof model !== "string" || typeof sourceKey !== "string") return null;
  if (!settlement || typeof settlement !== "object") return null;
  const recorded = settlement as Partial<RecordedModelUsageSettlementV1>;
  if (
    recorded.version !== 1 ||
    typeof recorded.chargesOpenGeniCredits !== "boolean" ||
    typeof recorded.countsTowardTokenCap !== "boolean" ||
    !recorded.normalizedUsage ||
    typeof recorded.normalizedUsage !== "object" ||
    !isRecordedCharges(recorded.charges)
  ) {
    return null;
  }
  return { model, sourceKey, settlement: recorded as RecordedModelUsageSettlementV1 };
}

/**
 * Finish the ledger writes of every recorded model response of a session (or
 * of one turn, one attempt, or a recent window) that are still owed. A
 * response's usage commits (as its `agent.model.usage` event, or as the
 * `turn.event.rejected_late` audit row of a fenced attempt) before its ledger
 * writes, so a worker that dies or fails in between leaves them owed. Only
 * owed responses are listed (one query), and each is settled with the
 * charges recorded with it. Every write is idempotent per source
 * (`<turnId>:<sourceKey>`), so none is charged twice.
 */
export async function settleRecordedModelUsage(
  settings: Settings,
  db: ActivityServices["db"],
  input: {
    workspaceId: string;
    sessionId: string;
    turnId?: string;
    attemptId?: string;
    /** The sweep when a session has no more work: only responses recorded
     * since then, and after what an earlier sweep found settled. */
    since?: Date;
    /** Skip this attempt's own responses (it settles them itself). */
    excludeAttemptId?: string;
    observability?: ActivityServices["observability"];
  },
): Promise<number> {
  const { workspaceId, sessionId, since } = input;
  const { owed: events, through } = since
    ? await listModelUsageOwedSinceSettled(db, workspaceId, { sessionId, since })
    : {
        owed: await listOwedModelUsageSettlements(db, workspaceId, {
          sessionId,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        }),
        through: null,
      };
  let settled = 0;
  let complete = true;
  const sources = new Set<string>();
  for (const event of events) {
    const recorded = parseRecordedModelUsageSettlement(event.payload);
    if (!recorded || !event.turnId || !event.turnAttemptId) {
      complete = false;
      continue;
    }
    if (event.turnAttemptId === input.excludeAttemptId) {
      complete = false;
      continue;
    }
    // A fenced attempt may have recorded the same response more than once.
    const sourceId = `${event.turnId}:${recorded.sourceKey}`;
    if (sources.has(sourceId)) continue;
    sources.add(sourceId);
    const { settlement } = recorded;
    await recordModelUsageAndDebitCredits(settings, db, {
      accountId: event.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: event.turnId,
      turnAttemptId: event.turnAttemptId,
      model: recorded.model,
      externallyBilled: !settlement.chargesOpenGeniCredits,
      chargesOpenGeniCredits: settlement.chargesOpenGeniCredits,
      countsTowardTokenCap: settlement.countsTowardTokenCap,
      ...(settlement.byok !== undefined ? { byok: settlement.byok } : {}),
      creditPolicyRevision: settlement.creditPolicyRevision,
      ...(settlement.gatewayBilling ? { gatewayBilling: settlement.gatewayBilling } : {}),
      ...(settlement.webSearchRequests ? { webSearchRequests: settlement.webSearchRequests } : {}),
      // Pricing reads only the normalized usage; the raw form is not retained.
      usage: {},
      normalizedUsage: settlement.normalizedUsage,
      sourceKey: recorded.sourceKey,
      ...(settlement.latencyMode ? { latencyMode: settlement.latencyMode } : {}),
      ...(input.observability ? { observability: input.observability } : {}),
      recordedCharges: settlement.charges,
      // A current usage event metered its receipt when it committed; a fenced
      // attempt's audit row did not, so its receipt is written here.
      ...(event.rejected ? {} : { receiptMeteredByEvent: meteredByUsageEvent(event, recorded) }),
      // The receipt write is idempotent per source; a failure here leaves the
      // response owed for the next recovery instead of held in custody.
      atomicReceiptPersistence: true,
    });
    settled += 1;
  }
  // A response skipped above stays in the window for a later sweep.
  if (through !== null && complete) {
    await markModelUsageSettled(db, workspaceId, { sessionId, through });
  }
  return settled;
}

function meteredByUsageEvent(
  event: { payload: unknown },
  recorded: { sourceKey: string; settlement: RecordedModelUsageSettlementV1 },
): { amountMicros: number | null; pricingSource: string | null } | null {
  const payload = event.payload as Record<string, unknown>;
  const estimated = payload.estimatedProviderCostMicros;
  const pricingSource = payload.pricingSource;
  return receiptMeteredByCommittedEvent(
    {
      sourceKey: recorded.sourceKey,
      billingSnapshot: {
        estimatedProviderCostMicros: typeof estimated === "number" ? estimated : null,
        pricingSource: (typeof pricingSource === "string"
          ? pricingSource
          : null) as ModelUsageBillingRecord["pricingSource"],
      },
    },
    {
      inputTokens: typeof payload.inputTokens === "number" ? payload.inputTokens : null,
      outputTokens: typeof payload.outputTokens === "number" ? payload.outputTokens : null,
    },
  );
}

// Exported for unit testing the external-billing bypass; not part of the activity surface.
export async function recordModelUsageAndDebitCredits(
  settings: Settings,
  db: ActivityServices["db"],
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    turnAttemptId: string;
    model: string;
    externallyBilled: boolean;
    chargesOpenGeniCredits?: boolean;
    countsTowardTokenCap?: boolean;
    /** Served by the person's own API key; omitted resolves from the model. */
    byok?: boolean;
    creditPolicyRevision?: number | undefined;
    gatewayBilling?: ModelResponseUsage["gatewayBilling"];
    /** Hosted provider searches the response reported; charged on credit-billed turns. */
    webSearchRequests?: number | undefined;
    usage?: ModelUsageInput | ModelCallUsageInput | null;
    normalizedUsage?: ModelCallUsageNormalization;
    sourceKey: string;
    latencyMode?: LatencyMode;
    observability?: ActivityServices["observability"];
    /** Configured provider id for metric labels; never billing authority. */
    metricProvider?: string;
    /** The caller retains the response durably and retries the whole transaction. */
    atomicReceiptPersistence?: boolean;
    /** The charges recorded with the response's usage; settled instead of repriced. */
    recordedCharges?: ModelUsageSettlementCharges;
    /** The task usage receipt the committed usage event's trigger already metered. */
    receiptMeteredByEvent?: { amountMicros: number | null; pricingSource: string | null } | null;
  },
): Promise<ModelUsageBillingRecord | null> {
  if (!input.usage) {
    return null;
  }
  return await settleModelUsage(
    settings,
    db,
    modelUsageSettlementInput(settings, { ...input, usage: input.usage }),
  );
}

/**
 * Billing record of a call the provider billed but the turn does not charge
 * (an unsuccessful or interrupted response): priced like a completed
 * response for the provider-cost estimate, with nothing charged. An unpriced
 * model still records its tokens.
 */
export function unchargedModelUsageBilling(
  input: {
    settings: Settings;
    observability: ActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    turnAttemptId: string;
    model: string;
    latencyMode?: LatencyMode;
    externallyBilled: boolean;
    chargesOpenGeniCredits?: boolean;
    byok?: boolean;
    creditPolicyRevision?: number | undefined;
  },
  call: {
    sourceKey: string;
    usage: ModelCallUsageInput;
    gatewayBilling?: ModelResponseUsage["gatewayBilling"];
  },
): ModelUsageBillingRecord {
  const normalizedUsage = normalizeModelCallUsage(call.usage);
  const chargesOpenGeniCredits = input.chargesOpenGeniCredits ?? !input.externallyBilled;
  let billing: ModelUsageBillingRecord = {
    billingPath: chargesOpenGeniCredits ? "opengeni_credits" : "external",
    pricedCostMicros: 0,
    estimatedProviderCostMicros: null,
    equivalentCreditCostMicros: null,
    pricingSource: null,
    normalizedUsage,
  };
  try {
    const plan = planRecordedModelUsage(input.settings, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      turnAttemptId: input.turnAttemptId,
      model: input.model,
      externallyBilled: input.externallyBilled,
      chargesOpenGeniCredits,
      countsTowardTokenCap: false,
      ...(input.byok !== undefined ? { byok: input.byok } : {}),
      creditPolicyRevision: input.creditPolicyRevision,
      ...(call.gatewayBilling ? { gatewayBilling: call.gatewayBilling } : {}),
      usage: call.usage,
      normalizedUsage,
      sourceKey: call.sourceKey,
      ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
      atomicReceiptPersistence: true,
    });
    if (plan) {
      const { byokPlatformFeeMicros: _fee, ...record } = plan.record;
      billing = { ...record, pricedCostMicros: 0 };
    }
  } catch (error) {
    input.observability.warn("unsuccessful model response could not be priced", {
      ...safeErrorDiagnostic(error),
    });
  }
  return billing;
}

export function startOfUtcMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
