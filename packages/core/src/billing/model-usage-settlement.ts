import {
  azureDeploymentPriceBps,
  calculateGatewayReportedCostBreakdown,
  calculateGatewayReportedProviderCostMicros,
  calculateModelListUsageCostSnapshot,
  calculateModelUsageCostBreakdown,
  canonicalizeConfiguredModelId,
  configuredModelListPricingSchedules,
  reviewedModelListPricing,
  servedModelPricingSchedules,
  resolveModelProvider,
  resolveModelProviderForTurn,
  OPENGENI_GATEWAY_PROVIDER_ID,
  OPPER_PROVIDER_ID,
  ORGANIZATION_OPPER_PROVIDER_ID,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  WORKSPACE_OPPER_PROVIDER_ID,
  hostedWebSearchCharge,
  paidHostedToolsChargeCredits,
  type Settings,
} from "@opengeni/config";
import { createHash } from "node:crypto";
import type {
  BillingOrigin,
  InternalModelCallPurpose,
  LatencyMode,
  StatelessModelUsage,
  TurnInitiator,
  TurnInitiatorContext,
} from "@opengeni/contracts";
import type { InsightsUsageClassMicros } from "@opengeni/contracts/insights-usage";
import { BYOK_PLATFORM_FEE_TYPE } from "@opengeni/contracts";
import {
  applyByokPlatformFeeDebit,
  applyCreditDebitAfterUse,
  isStoredVerbatimAsLosslessJsonString,
  recordUsageEvent,
  settleSessionUsageReceipt,
  toPostgresLosslessJson,
  type Database,
  type UsageEventProcessingResidency,
} from "@opengeni/db";
import type { ModelCallUsageNormalization, ModelResponseUsage } from "@opengeni/runtime";
import type { ModelUsageInput } from "@opengeni/config";
import {
  HOSTED_WEB_SEARCH_SOURCE_PREFIX,
  WEB_SEARCH_DEBIT_TYPE,
  settleHostedWebSearchUsage,
} from "../domain/web-search-billing";
import { keepingFirstCharge } from "./first-charge";
import {
  byokListEquivalent,
  byokPlatformFeeActive,
  byokPlatformFeeMicros,
  ownModelFunding,
} from "./byok-platform-fee";
import {
  recordSessionUsageLimitEvent,
  type SessionUsageLimitMetricsSink,
} from "../session-usage-limit-metrics";

/**
 * Price and settle one authoritative model response: the token-cap usage
 * event, the `model.cost` event, and (for Opengeni-credit models) the
 * idempotent credit debit. Agent turns and stateless single model calls both
 * settle here; `sourceId` is the durable identity every idempotency key
 * derives from, so a retried settlement never charges twice. The debit is the
 * response's full price, charged after use like every other Opengeni-funded
 * resource: it may take the balance below zero, and later grants and top-ups
 * net against that.
 */

export type ModelUsageBillingRecord = {
  billingPath: "opengeni_credits" | "external";
  /** Same quantity written to usage_events.model.cost when present; else 0. */
  pricedCostMicros: number;
  /** Hypothetical provider-rate USD micros; never an Opengeni charge. */
  estimatedProviderCostMicros: number | null;
  /** Hypothetical Opengeni credit price at the captured rate; never a debit. */
  equivalentCreditCostMicros: number | null;
  pricingSource: "configured_list_price" | "gateway_reported" | null;
  /** Forward-only provider list class snapshot; older facts/events stay unknown. */
  listByClassMicros?: InsightsUsageClassMicros | null;
  listByClassApprox?: boolean;
  normalizedUsage: ModelCallUsageNormalization;
  upstreamProvider?: string;
  /** Bring-your-own-key platform fee charged for this response (USD micros). */
  byokPlatformFeeMicros?: number;
};

// Exported for unit testing the external-billing bypass; not part of the activity surface.

export type ModelUsageSettlementInput = {
  accountId: string;
  workspaceId: string;
  /** Stateless caller provenance. Context labels never select a paying workspace. */
  initiator?: TurnInitiator;
  initiatorContext?: TurnInitiatorContext;
  /** Opt in only for the single-call APIs. Session facts remain separate. */
  statelessKind?: StatelessModelUsage["kind"];
  /** Opengeni's own call (see `recordInternalModelUsage`); absent for a caller's request. */
  statelessPurpose?: InternalModelCallPurpose;
  /** Product model id used for pricing and ledger attribution. */
  model: string;
  chargesOpenGeniCredits: boolean;
  countsTowardTokenCap: boolean;
  creditPolicyRevision?: number | undefined;
  gatewayBilling?: ModelResponseUsage["gatewayBilling"];
  /** External inference pricing, never debit authority. Null explicitly means unknown,
   * not permission to borrow a same-named conversational model's price. */
  externalProviderCost?: ExternalModelProviderCost | null;
  /**
   * Searches the provider ran with its own hosted search tool for this
   * response (`ModelResponseUsage.webSearchRequests`). On a credit-billed
   * turn response while billing is active they are charged as a separate
   * web-search debit, unless a Gateway reported the response cost.
   */
  hostedWebSearchRequests?: number | undefined;
  normalizedUsage: ModelCallUsageNormalization;
  /** Durable source identity (for a turn, `${turnId}:${sourceKey}`). */
  sourceId: string;
  sessionId?: string | null;
  /**
   * The session whose task usage limit this response counts against when it
   * differs from the usage attribution `sessionId` (an attempt-authenticated
   * single-model call keeps its existing usage attribution). Defaults to
   * `sessionId`.
   */
  usageLimitSessionId?: string | null;
  turnId?: string | null;
  turnAttemptId?: string | null;
  latencyMode?: LatencyMode;
  /**
   * Where the route that served the response processed it (its residency
   * claim, never evidence), recorded on the usage events. Callers without a
   * `model_call_facts` row (the standalone model-call API) pass it here.
   */
  processingResidency?: UsageEventProcessingResidency;
  /** Non-secret correlation fields added to the credit debit metadata. */
  debitMetadata?: Record<string, unknown>;
  /**
   * Funding origin of the call (`BillingOrigin`). Omitted resolves from the
   * debit's turn or the request's origin (API work spends credits only).
   */
  billingOrigin?: BillingOrigin;
  /**
   * Served by the person's own API key (provider, gateway or custom
   * endpoint). While credit billing is active it pays the platform fee from
   * paid credit. The person's own subscription pays no fee.
   */
  byok?: boolean;
  /** Best-effort metrics hook after a committed debit. */
  onCreditsDebited?: (result: { debitedMicros: number; grantDebitedMicros: number }) => void;
  /** Content-free per-task usage limit diagnostics (closed-set labels only). */
  usageLimitMetrics?: SessionUsageLimitMetricsSink | null;
  /**
   * Attempt-scoped custody for a receipt whose write failed. When present, a
   * failed receipt write is handed over (content-free, original identity) and
   * settlement continues, so the response is never lost or replayed; the
   * owner must write held receipts before its next model request. Without
   * custody the failure throws.
   */
  receiptCustody?: ((receipt: HeldSessionUsageReceipt, error: unknown) => void) | null;
  /**
   * The charges priced when the response's usage was recorded
   * (`planModelUsageSettlement`). A settlement finished later (by recovery)
   * charges exactly these instead of repricing.
   */
  recordedCharges?: ModelUsageSettlementCharges;
  /**
   * The task usage receipt the committed usage event already metered (its
   * database trigger records `<turnId>:<sourceKey>` in the event's own
   * transaction). When it matches the receipt this settlement would write,
   * the direct receipt write is skipped; any other value writes it.
   */
  receiptMeteredByEvent?: { amountMicros: number | null; pricingSource: string | null } | null;
};

/**
 * What one response's settlement charges, priced once from the deployment's
 * prices and rates. `completionKey` is the idempotency key of the last ledger
 * write the settlement makes (each write is awaited in order, so that row
 * proves every earlier one), or null when it writes no ledger row.
 */
export type ModelUsageSettlementCharges = {
  /** Credit path only: the response is priced and debited. */
  debits: boolean;
  /** `model.cost` and the credit debit (0 outside a debit). */
  creditCostMicros: number;
  /** External path only: the bring-your-own-key platform fee (0 when none). */
  byokPlatformFeeMicros: number;
  /** Credit path only: the hosted searches it charges, or null when none apply. */
  hostedWebSearch: {
    requests: number;
    providerMicros: number;
    creditMicros: number;
    marginBps: number;
  } | null;
  completionKey: string | null;
};

export type ExternalModelProviderCost = {
  costUsd: number;
  source: "provider-reported" | "estimate";
};

/** A content-free task usage receipt whose write is still owed. */
export type HeldSessionUsageReceipt = {
  sessionId: string;
  sourceId: string;
  turnId: string | null;
  amountMicros: number | null;
  pricingSource: "configured_list_price" | "gateway_reported" | null;
  model: string | null;
};

/**
 * The per-task meter amount: the canonical pre-margin estimate, but only when
 * the response actually reported usage. A response without token telemetry
 * (or with zero input and output tokens) and no provider-reported cost is an
 * unknown amount, never a known-free call. Billing and Insights keep their
 * own `estimatedProviderCostMicros` unchanged.
 */
export function sessionUsageMeterAmountMicros(input: {
  estimatedProviderCostMicros: number | null;
  gatewayReported: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
}): number | null {
  if (input.estimatedProviderCostMicros === null) return null;
  if (input.gatewayReported) return input.estimatedProviderCostMicros;
  return (input.inputTokens ?? 0) + (input.outputTokens ?? 0) > 0
    ? input.estimatedProviderCostMicros
    : null;
}

/** The receipt table's `source_id` byte bound. */
export const SESSION_USAGE_RECEIPT_SOURCE_ID_MAX_BYTES = 1100;

/**
 * The per-task receipt identity for a producer source. Every identity the
 * event trigger or the legacy import can produce (`<turnId>:<sourceKey>` with
 * a source key of at most 1024 bytes) fits the bound and is used unchanged,
 * so their deduplication is untouched. Only a longer identity, which those
 * paths skip, is replaced by a stable digest, so a long provider response id
 * is recorded once instead of failing the receipt write on every retry.
 *
 * A source key PostgreSQL cannot store as given (NUL, a lone UTF-16
 * surrogate, the lossless codec's own prefix) is stored by the event in its
 * lossless encoding, and the trigger meters that encoded key. The receipt uses
 * the same encoded key, so both writers share one identity instead of the
 * direct write being refused.
 */
export function sessionUsageReceiptSourceId(sourceId: string, turnId?: string | null): string {
  const turnPrefix = turnId && sourceId.startsWith(`${turnId}:`) ? `${turnId}:` : "";
  const sourceKey = sourceId.slice(turnPrefix.length);
  const stored = isStoredVerbatimAsLosslessJsonString(sourceKey)
    ? sourceId
    : `${turnPrefix}${toPostgresLosslessJson(sourceKey) as string}`;
  if (Buffer.byteLength(stored, "utf8") <= SESSION_USAGE_RECEIPT_SOURCE_ID_MAX_BYTES) {
    return stored;
  }
  return `sha256:${createHash("sha256").update(stored, "utf8").digest("hex")}`;
}

/**
 * Charge the bring-your-own-key platform fee for one settled response: the
 * configured share of its list-price equivalent (the fallback rate when no
 * list price is known), debited once per source from paid credit.
 */
type ByokPricedInput = {
  listPriceMicros: number | null;
  reportedCostMicros: number | null;
  pricingSource: ModelUsageBillingRecord["pricingSource"];
  inputTokens: number | null;
  outputTokens: number | null;
};

async function chargeByokPlatformFee(
  settings: Settings,
  db: Database,
  input: ModelUsageSettlementInput,
  priced: ByokPricedInput,
  feeMicros: number,
): Promise<number> {
  if (feeMicros <= 0) return 0;
  const list = byokListEquivalent(priced);
  const settled = await keepingFirstCharge(() =>
    applyByokPlatformFeeDebit(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      amountMicros: feeMicros,
      sourceType: "model_response",
      sourceId: input.sourceId,
      idempotencyKey: `credit:${BYOK_PLATFORM_FEE_TYPE}:${input.sourceId}`,
      ...(input.billingOrigin ? { usageOrigin: input.billingOrigin } : {}),
      metadata: {
        ...input.debitMetadata,
        model: input.model,
        listEquivalentMicros: list.listMicros,
        listEquivalentSource: list.source,
        ...(priced.pricingSource ? { pricingSource: priced.pricingSource } : {}),
        feeBps: settings.byokPlatformFeeBps,
      },
    }),
  );
  return settled ? feeMicros : 0;
}

/**
 * The pure part of `settleModelUsage`: validation and pricing, no writes. It
 * throws exactly where settlement would before its first write, so a caller
 * can make the response's usage durable with this snapshot and settle the
 * ledger afterwards (settlement reprices identically and is idempotent per
 * `sourceId`). The record omits only the BYOK fee, which settlement reports.
 */
export function priceModelUsage(
  settings: Settings,
  input: ModelUsageSettlementInput,
): ModelUsageBillingRecord {
  return modelUsagePricing(settings, input).record;
}

/**
 * `priceModelUsage` plus the charges its settlement makes. Pure; throws where
 * settlement would. Record `charges` with the usage, and pass them back as
 * `recordedCharges` to settle the same amounts later.
 */
export function planModelUsageSettlement(
  settings: Settings,
  input: ModelUsageSettlementInput,
): { record: ModelUsageBillingRecord; charges: ModelUsageSettlementCharges } {
  const pricing = modelUsagePricing(settings, input);
  return { record: pricing.record, charges: settlementCharges(settings, input, pricing) };
}

type ModelUsagePricing = ReturnType<typeof modelUsagePricing>;

function byokPricedInput(
  settings: Settings,
  input: ModelUsageSettlementInput,
  pricing: ModelUsagePricing,
): ByokPricedInput {
  const {
    gatewayBilling,
    configuredListPricingModel,
    pricingBreakdown,
    hasCompleteCoreTokenTelemetry,
    sanitizedUsage,
    estimatedProviderCostMicros,
    pricingSource,
  } = pricing;
  return {
    // The list price, even on a gateway route, then a reported cost.
    listPriceMicros:
      hasCompleteCoreTokenTelemetry && configuredListPricingModel
        ? (calculateModelListUsageCostSnapshot(
            settings,
            configuredListPricingModel,
            sanitizedUsage,
            {
              latencyMode: input.latencyMode ?? "standard",
              priceContextKnown: false,
            },
          )?.providerCostMicros ?? null)
        : !gatewayBilling && hasCompleteCoreTokenTelemetry
          ? (pricingBreakdown?.providerCostMicros ?? null)
          : null,
    reportedCostMicros: gatewayBilling ? estimatedProviderCostMicros : null,
    pricingSource,
    inputTokens: sanitizedUsage.inputTokens ?? null,
    outputTokens: sanitizedUsage.outputTokens ?? null,
  };
}

/** Mirrors the write order of `settleModelUsage` exactly; see its branches. */
function settlementCharges(
  settings: Settings,
  input: ModelUsageSettlementInput,
  pricing: ModelUsagePricing,
): ModelUsageSettlementCharges {
  const { sourceId } = input;
  const { chargesOpenGeniCredits, countsTowardTokenCap, totalTokens, gatewayBilling } = pricing;
  if (!chargesOpenGeniCredits) {
    const byok =
      byokPlatformFeeActive(settings, input.accountId) &&
      (input.byok ??
        ownModelFunding(resolveModelProviderForTurn(settings, input.model)?.model) === "api_key");
    const feeMicros = byok
      ? Math.max(
          0,
          byokPlatformFeeMicros(
            byokListEquivalent(byokPricedInput(settings, input, pricing)).listMicros,
            settings.byokPlatformFeeBps,
          ),
        )
      : 0;
    return {
      debits: false,
      creditCostMicros: 0,
      byokPlatformFeeMicros: feeMicros,
      hostedWebSearch: null,
      completionKey:
        feeMicros > 0
          ? `credit:${BYOK_PLATFORM_FEE_TYPE}:${sourceId}`
          : `usage:model.cost:${sourceId}`,
    };
  }
  const shouldDebit = pricing.shouldDebit;
  const requests = input.hostedWebSearchRequests ?? 0;
  const hostedWebSearch =
    shouldDebit &&
    !gatewayBilling &&
    requests > 0 &&
    input.turnId &&
    input.sessionId &&
    paidHostedToolsChargeCredits(settings, {
      accountId: input.accountId,
      chargesOpenGeniCredits: true,
    })
      ? { requests, ...hostedWebSearchCharge(settings, requests) }
      : null;
  const hostedSourceId = `${HOSTED_WEB_SEARCH_SOURCE_PREFIX}:${sourceId}`;
  const hostedKey = hostedWebSearch
    ? hostedWebSearch.creditMicros > 0
      ? `credit:${WEB_SEARCH_DEBIT_TYPE}:${hostedSourceId}`
      : `usage:web_search.search_requests:${hostedSourceId}`
    : null;
  const debits = shouldDebit && (totalTokens > 0 || gatewayBilling !== undefined);
  const creditCostMicros = debits ? (pricing.pricingBreakdown?.creditCostMicros ?? 0) : 0;
  const tokensKey =
    countsTowardTokenCap && totalTokens > 0 ? `usage:model.tokens:${sourceId}` : null;
  return {
    debits,
    creditCostMicros,
    byokPlatformFeeMicros: 0,
    hostedWebSearch,
    completionKey:
      hostedKey ??
      (debits
        ? creditCostMicros > 0
          ? `credit:model_usage_debit:${sourceId}`
          : `usage:model.cost:${sourceId}`
        : input.statelessKind
          ? `usage:model.cost:${sourceId}`
          : tokensKey),
  };
}

type CostSource = Pick<
  ModelUsageSettlementInput,
  | "accountId"
  | "workspaceId"
  | "sourceId"
  | "model"
  | "statelessKind"
  | "statelessPurpose"
  | "initiator"
  | "initiatorContext"
  | "sessionId"
  | "turnId"
  | "turnAttemptId"
  | "processingResidency"
>;

function usageAttribution(input: CostSource) {
  return {
    ...(input.initiator
      ? { initiator: input.initiator, initiatorContext: input.initiatorContext ?? {} }
      : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.turnAttemptId ? { turnAttemptId: input.turnAttemptId } : {}),
    ...(input.processingResidency ? { processingResidency: input.processingResidency } : {}),
  };
}

// One idempotency key and one immutable source for both reporting and the
// model charge. Never put provider cost in quantity or repeat the snapshot
// on model.tokens, which measures only deployment-funded cap consumption.
async function recordModelCost(
  db: Database,
  input: CostSource,
  quantity: number,
  pricing: ModelUsageBillingRecord | null,
) {
  const context = usageAttribution(input);
  if (input.statelessKind && input.initiator) {
    const usage = pricing?.normalizedUsage;
    const statelessUsage: Omit<StatelessModelUsage, "model"> = {
      kind: input.statelessKind,
      inputTokens: usage?.telemetry.inputTokens ?? null,
      outputTokens: usage?.telemetry.outputTokens ?? null,
      cachedTokens: usage?.telemetry.cachedTokens ?? null,
      cacheWriteTokens: usage?.telemetry.cacheWriteTokens ?? null,
      reasoningTokens: usage?.telemetry.reasoningTokens ?? null,
      totalTokens: usage?.totalTokens ?? null,
      providerCostMicros: pricing?.estimatedProviderCostMicros ?? null,
      costSource: !pricing?.pricingSource
        ? null
        : pricing.pricingSource === "gateway_reported"
          ? "provider-reported"
          : "estimate",
      ...(input.statelessPurpose ? { purpose: input.statelessPurpose } : {}),
    };
    context.initiatorContext = { ...context.initiatorContext, model: input.model, statelessUsage };
  }
  await recordUsageEvent(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    eventType: "model.cost",
    quantity,
    unit: "usd_micros",
    sourceResourceType: "model_response",
    sourceResourceId: input.sourceId,
    ...context,
    idempotencyKey: `usage:model.cost:${input.sourceId}`,
    keepFirstAttempt: true,
  });
}

/** Reporting only: no usage frame to settle and no evidence of provider cost. */
export async function recordUnreportedModelCall(
  db: Database,
  input: CostSource & Required<Pick<CostSource, "statelessKind" | "initiator">>,
): Promise<void> {
  await recordModelCost(db, input, 0, null);
}

/**
 * Reporting only, for a model call Opengeni makes on its own (embedding
 * Knowledge, ranking tools): one priced `model.cost` marker with the usage
 * snapshot, and nothing else. No credit debit, token-cap event, platform fee
 * or task usage receipt: whatever those calls are charged stays where it is.
 * Without a usage report the call is still counted, with unknown tokens.
 */
export async function recordInternalModelUsage(
  settings: Settings,
  db: Database,
  input: Required<
    Pick<CostSource, "accountId" | "workspaceId" | "sourceId" | "model" | "statelessPurpose">
  > &
    Pick<CostSource, "processingResidency"> & {
      statelessKind: "embedding";
      normalizedUsage: ModelCallUsageNormalization | null;
    },
): Promise<void> {
  const source: CostSource = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sourceId: input.sourceId,
    model: input.model,
    statelessKind: input.statelessKind,
    statelessPurpose: input.statelessPurpose,
    // Opengeni itself is the writer; the purpose says what the call was for.
    initiator: { kind: "service", subjectId: `opengeni:${input.statelessPurpose}` },
    initiatorContext: {},
    ...(input.processingResidency ? { processingResidency: input.processingResidency } : {}),
  };
  if (!input.normalizedUsage) {
    await recordModelCost(db, source, 0, null);
    return;
  }
  // An operator's served price wins; otherwise the reviewed list rate of the
  // embedding model at the deployment type its route records, when known.
  const listEstimate =
    servedModelPricingSchedules(settings)[input.model] === undefined
      ? internalEmbeddingListCostUsd(
          input.model,
          input.normalizedUsage.telemetry.inputTokens,
          input.processingResidency,
        )
      : null;
  const pricing = modelUsagePricing(settings, {
    ...source,
    chargesOpenGeniCredits: false,
    countsTowardTokenCap: false,
    byok: false,
    normalizedUsage: input.normalizedUsage,
    ...(listEstimate !== null
      ? { externalProviderCost: { costUsd: listEstimate, source: "estimate" as const } }
      : {}),
  });
  await recordModelCost(db, source, 0, pricing.record);
}

/**
 * An embedding bills input tokens only. Priced only where the rate is known:
 * OpenAI's own host, or an Azure deployment type with a reviewed price.
 */
function internalEmbeddingListCostUsd(
  model: string,
  inputTokens: number | null,
  residency: CostSource["processingResidency"],
): number | null {
  const schedule = reviewedModelListPricing[model];
  if (!schedule || inputTokens === null || !residency) return null;
  const bps =
    residency.deploymentType === "provider_default"
      ? 10_000
      : residency.deploymentType === "azure_global" ||
          residency.deploymentType === "azure_data_zone"
        ? azureDeploymentPriceBps(model, {
            deploymentType: residency.deploymentType,
            geography:
              residency.geography === "eu" || residency.geography === "us"
                ? residency.geography
                : "unknown",
          })
        : null;
  if (bps === null) return null;
  const micros = Math.round(
    (inputTokens * schedule.default.inputMicrosPerMillionTokens * bps) / 10_000 / 1_000_000,
  );
  return micros / 1_000_000;
}

function modelUsagePricing(settings: Settings, input: ModelUsageSettlementInput) {
  const normalizedUsage = input.normalizedUsage;
  const usageContext = usageAttribution(input);
  const sanitizedUsage = sanitizedModelUsageInput(normalizedUsage);
  const inputTokens = sanitizedUsage.inputTokens ?? 0;
  const outputTokens = sanitizedUsage.outputTokens ?? 0;
  const totalTokens = sanitizedUsage.totalTokens ?? 0;
  const { chargesOpenGeniCredits, countsTowardTokenCap } = input;
  const externalPricing = input.externalProviderCost !== undefined;
  if (externalPricing && (chargesOpenGeniCredits || input.gatewayBilling)) {
    throw new Error("Invalid externally funded model cost");
  }
  const resolvedGatewayModel = input.gatewayBilling
    ? resolveModelProvider(settings, input.model)
    : undefined;
  const gatewayProviderId = resolvedGatewayModel?.provider.id;
  // Opper reports the exact USD cost of every response (`usage.opper.cost`);
  // the Chat adapter surfaces it with `finalProvider: "opper"`.
  const opperReported =
    (gatewayProviderId === OPPER_PROVIDER_ID ||
      gatewayProviderId === WORKSPACE_OPPER_PROVIDER_ID ||
      gatewayProviderId === ORGANIZATION_OPPER_PROVIDER_ID) &&
    input.gatewayBilling?.finalProvider === "opper";
  const gatewayBilling =
    gatewayProviderId === OPENGENI_GATEWAY_PROVIDER_ID ||
    gatewayProviderId === WORKSPACE_GATEWAY_PROVIDER_ID ||
    opperReported
      ? input.gatewayBilling
      : undefined;
  const allowedProviders = resolvedGatewayModel?.model.requestPolicy?.gateway.only;
  // Scoped Opper rails settle externally; record the exact provider cost only.
  const unpinnedWorkspaceGatewayModel =
    (gatewayProviderId === WORKSPACE_GATEWAY_PROVIDER_ID && allowedProviders === undefined) ||
    (opperReported && gatewayProviderId !== OPPER_PROVIDER_ID);
  if (gatewayBilling && !opperReported) {
    if (
      !unpinnedWorkspaceGatewayModel &&
      (!allowedProviders ||
        !(allowedProviders as readonly string[]).includes(gatewayBilling.finalProvider))
    ) {
      throw new Error(
        `AI Gateway reported unapproved provider ${gatewayBilling.finalProvider} for ${input.model}`,
      );
    }
    if (unpinnedWorkspaceGatewayModel && chargesOpenGeniCredits) {
      throw new Error(
        `Workspace Gateway custom model ${input.model} cannot charge credits without pinned pricing`,
      );
    }
  }
  const pricingSchedules = servedModelPricingSchedules(settings);
  const configuredPricingModel = externalPricing
    ? null
    : pricingSchedules[input.model]
      ? input.model
      : input.model.startsWith("codex/") && pricingSchedules[input.model.slice("codex/".length)]
        ? input.model.slice("codex/".length)
        : null;
  const pricingBreakdown = gatewayBilling
    ? unpinnedWorkspaceGatewayModel
      ? {
          providerCostMicros: calculateGatewayReportedProviderCostMicros(
            gatewayBilling.inferenceCostUsd,
          ),
          creditCostMicros: 0,
        }
      : calculateGatewayReportedCostBreakdown(
          settings,
          configuredPricingModel ?? input.model,
          gatewayBilling.inferenceCostUsd,
          { inputTokens },
        )
    : configuredPricingModel
      ? calculateModelUsageCostBreakdown(settings, configuredPricingModel, sanitizedUsage, {
          latencyMode: input.latencyMode ?? "standard",
        })
      : null;
  const hasCompleteCoreTokenTelemetry =
    normalizedUsage.telemetry.inputTokens !== null &&
    normalizedUsage.telemetry.outputTokens !== null;
  // Comparison rates are deliberately separate from debit authority. The
  // current usage frame does not establish geography/service-tier provenance,
  // so forward class splits stay unknown even when a total estimate is priced.
  const listPricingSchedules = configuredModelListPricingSchedules(settings);
  const configuredListPricingModel = externalPricing
    ? null
    : listPricingSchedules[input.model]
      ? input.model
      : input.model.startsWith("codex/") && listPricingSchedules[input.model.slice("codex/".length)]
        ? input.model.slice("codex/".length)
        : null;
  // The single-user local harness declares a standard comparison, not
  // payment authority. Never change hosted or BYOK fee pricing here.
  const trialProvider =
    settings.environment === "local" &&
    settings.productAccessMode === "local" &&
    settings.billingMode === "disabled" &&
    !chargesOpenGeniCredits &&
    configuredListPricingModel?.startsWith("local-engines/")
      ? resolveModelProvider(settings, configuredListPricingModel)?.provider
      : undefined;
  const localComparison =
    trialProvider?.id === "local-engines" &&
    trialProvider.api === "chat" &&
    !trialProvider.builtin &&
    trialProvider.kind === "api-key" &&
    /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(trialProvider.baseUrl ?? "");
  const listSnapshot =
    !gatewayBilling && hasCompleteCoreTokenTelemetry && configuredListPricingModel
      ? calculateModelListUsageCostSnapshot(settings, configuredListPricingModel, sanitizedUsage, {
          latencyMode: input.latencyMode ?? "standard",
          priceContextKnown: localComparison,
        })
      : null;
  const listClasses = {
    listByClassMicros: listSnapshot?.listByClassMicros ?? null,
    listByClassApprox:
      (localComparison && !!listSnapshot?.listByClassMicros) ||
      (listSnapshot?.listByClassApprox ?? false),
  };
  const externalCost = input.externalProviderCost;
  if (
    externalCost &&
    (chargesOpenGeniCredits ||
      !Number.isFinite(externalCost.costUsd) ||
      externalCost.costUsd < 0 ||
      !Number.isSafeInteger(Math.round(externalCost.costUsd * 1_000_000)))
  ) {
    throw new Error("Invalid externally funded model cost");
  }
  const externalCostMicros = externalCost ? Math.round(externalCost.costUsd * 1_000_000) : null;
  const estimatedProviderCostMicros =
    externalCostMicros ??
    (gatewayBilling
      ? (pricingBreakdown?.providerCostMicros ?? null)
      : hasCompleteCoreTokenTelemetry
        ? (listSnapshot?.providerCostMicros ?? pricingBreakdown?.providerCostMicros ?? null)
        : null);
  // The credit price a debit would use, else the reviewed list price's
  // equivalent-credit comparison: a model priced only by a reviewed list rate
  // (for example a newer Codex catalog model) still reports what it would
  // have cost, without that rate ever becoming debit authority.
  const equivalentCreditCostMicros =
    pricingBreakdown && !unpinnedWorkspaceGatewayModel
      ? gatewayBilling || hasCompleteCoreTokenTelemetry
        ? pricingBreakdown.creditCostMicros
        : null
      : !gatewayBilling && listSnapshot && estimatedProviderCostMicros !== null
        ? listSnapshot.creditCostMicros
        : null;
  const pricingSource =
    gatewayBilling || externalCost?.source === "provider-reported"
      ? ("gateway_reported" as const)
      : estimatedProviderCostMicros !== null
        ? ("configured_list_price" as const)
        : null;
  const shouldDebit = settings.billingMode === "stripe" || settings.usageLimitsMode === "managed";
  const debits =
    chargesOpenGeniCredits && shouldDebit && (totalTokens > 0 || gatewayBilling !== undefined);
  if (debits && !pricingBreakdown && !input.recordedCharges) {
    throw new Error(`Missing model pricing for ${input.model}`);
  }
  const record: ModelUsageBillingRecord = {
    billingPath: chargesOpenGeniCredits ? "opengeni_credits" : "external",
    pricedCostMicros: debits
      ? (input.recordedCharges?.creditCostMicros ?? pricingBreakdown!.creditCostMicros)
      : 0,
    estimatedProviderCostMicros,
    equivalentCreditCostMicros,
    pricingSource,
    ...listClasses,
    normalizedUsage,
    ...(gatewayBilling ? { upstreamProvider: gatewayBilling.finalProvider } : {}),
  };
  return {
    record,
    usageContext,
    sanitizedUsage,
    inputTokens,
    outputTokens,
    totalTokens,
    chargesOpenGeniCredits,
    countsTowardTokenCap,
    gatewayBilling,
    configuredListPricingModel,
    pricingBreakdown,
    hasCompleteCoreTokenTelemetry,
    listClasses,
    externalCost,
    externalCostMicros,
    estimatedProviderCostMicros,
    equivalentCreditCostMicros,
    pricingSource,
    shouldDebit,
  };
}

export async function settleModelUsage(
  settings: Settings,
  db: Database,
  input: ModelUsageSettlementInput,
): Promise<ModelUsageBillingRecord> {
  const normalizedUsage = input.normalizedUsage;
  const pricing = modelUsagePricing(settings, input);
  const {
    usageContext,
    inputTokens,
    outputTokens,
    totalTokens,
    chargesOpenGeniCredits,
    countsTowardTokenCap,
    gatewayBilling,
    pricingBreakdown,
    listClasses,
    externalCost,
    externalCostMicros,
    estimatedProviderCostMicros,
    equivalentCreditCostMicros,
    pricingSource,
  } = pricing;
  // Recovery settles the amounts priced when the usage was recorded.
  const charges = input.recordedCharges ?? settlementCharges(settings, input, pricing);
  // Per-task usage limit meter. Synchronous and awaited before any
  // credit/usage write: the canonical pre-margin estimate is recorded once
  // per source identity against the session's task root, for every funding
  // path. A failed write is handed to the caller's custody (which must write
  // it before any further model request) or, without custody, throws; the
  // provider call is never replayed.
  const usageLimitSessionId = input.usageLimitSessionId ?? input.sessionId;
  if (usageLimitSessionId) {
    const meterAmountMicros = sessionUsageMeterAmountMicros({
      estimatedProviderCostMicros,
      gatewayReported: pricingSource === "gateway_reported" || externalCostMicros !== null,
      inputTokens: normalizedUsage.telemetry.inputTokens,
      outputTokens: normalizedUsage.telemetry.outputTokens,
    });
    const held: HeldSessionUsageReceipt = {
      sessionId: usageLimitSessionId,
      sourceId: sessionUsageReceiptSourceId(input.sourceId, input.turnId),
      turnId: input.turnId ?? null,
      amountMicros: meterAmountMicros,
      pricingSource: meterAmountMicros === null ? null : pricingSource,
      model: input.model,
    };
    let receipt: Awaited<ReturnType<typeof settleSessionUsageReceipt>> | null = null;
    const metered = input.receiptMeteredByEvent;
    const meteredByEvent =
      metered !== undefined &&
      metered !== null &&
      metered.amountMicros === held.amountMicros &&
      (held.amountMicros === null || metered.pricingSource === held.pricingSource);
    try {
      if (!meteredByEvent) {
        receipt = await settleSessionUsageReceipt(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          ...held,
        });
      }
    } catch (error) {
      if (!input.receiptCustody) {
        recordSessionUsageLimitEvent(input.usageLimitMetrics, "settlement", "accounting_failure");
        throw error;
      }
      input.receiptCustody(held, error);
      recordSessionUsageLimitEvent(input.usageLimitMetrics, "settlement", "held");
    }
    if (receipt) {
      recordSessionUsageLimitEvent(
        input.usageLimitMetrics,
        "settlement",
        receipt.outcome === "conflict"
          ? "source_conflict"
          : meterAmountMicros === null && receipt.outcome === "recorded"
            ? "unpriced"
            : receipt.outcome,
      );
    }
  }
  // Provider settlement and workspace-facing cost are separate. Externally
  // metered subscription/workspace turns remain exempt from the Opengeni token
  // cap, while a deployment-funded free model still records model.tokens. Every
  // non-credit path records a zero-cost marker and never consults pricing for a
  // debit.
  if (countsTowardTokenCap && totalTokens > 0) {
    await recordUsageEvent(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      eventType: "model.tokens",
      quantity: totalTokens,
      unit: "tokens",
      sourceResourceType: "model_response",
      sourceResourceId: input.sourceId,
      ...usageContext,
      idempotencyKey: `usage:model.tokens:${input.sourceId}`,
      keepFirstAttempt: true,
    });
  }
  if (!chargesOpenGeniCredits) {
    if (externalCostMicros !== null) {
      const eventType =
        externalCost?.source === "estimate"
          ? "model.estimated_provider_cost"
          : "model.provider_cost";
      await recordUsageEvent(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        eventType,
        quantity: externalCostMicros,
        unit: "usd_micros",
        sourceResourceType: "model_response",
        sourceResourceId: input.sourceId,
        ...usageContext,
        idempotencyKey: `usage:${eventType}:${input.sourceId}`,
        keepFirstAttempt: true,
      });
    }
    await recordModelCost(db, input, 0, pricing.record);
    // The fee is planned in `settlementCharges`: explicit from the caller,
    // else the served route (the person's own API key, never their own
    // subscription or a deployment-funded free model).
    const byokFee = await chargeByokPlatformFee(
      settings,
      db,
      input,
      byokPricedInput(settings, input, pricing),
      charges.byokPlatformFeeMicros,
    );
    return {
      billingPath: "external",
      pricedCostMicros: 0,
      ...(byokFee > 0 ? { byokPlatformFeeMicros: byokFee } : {}),
      estimatedProviderCostMicros,
      equivalentCreditCostMicros,
      pricingSource,
      ...listClasses,
      normalizedUsage,
      ...(gatewayBilling ? { upstreamProvider: gatewayBilling.finalProvider } : {}),
    };
  }
  // Hosted provider searches are not in the token price. A Gateway-reported
  // cost is the provider's whole bill for the response, search included, so
  // it is never charged again. The searches run on the provider's search
  // backend, so the model route's residency claim is not recorded on them.
  const settleHostedWebSearch = async () => {
    const hosted = charges.hostedWebSearch;
    if (!hosted || !input.turnId || !input.sessionId) return;
    await settleHostedWebSearchUsage(db, settings, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      turnAttemptId: input.turnAttemptId ?? null,
      sourceId: input.sourceId,
      model: input.model,
      requests: hosted.requests,
      charge: {
        providerMicros: hosted.providerMicros,
        creditMicros: hosted.creditMicros,
        marginBps: hosted.marginBps,
      },
      ...(input.billingOrigin ? { billingOrigin: input.billingOrigin } : {}),
    });
  };
  if (!charges.debits) {
    if (input.statelessKind) await recordModelCost(db, input, 0, pricing.record);
    // Only a debiting deployment plans hosted searches.
    await settleHostedWebSearch();
    return {
      billingPath: "opengeni_credits",
      pricedCostMicros: 0,
      estimatedProviderCostMicros,
      equivalentCreditCostMicros,
      pricingSource,
      ...listClasses,
      normalizedUsage,
      ...(gatewayBilling ? { upstreamProvider: gatewayBilling.finalProvider } : {}),
    };
  }
  if (!input.recordedCharges && !pricingBreakdown) {
    throw new Error(`Missing model pricing for ${input.model}`);
  }
  const costMicros = charges.creditCostMicros;
  let pricedCostMicros = costMicros;
  await recordModelCost(db, input, costMicros, pricing.record);
  if (costMicros > 0) {
    const result = await keepingFirstCharge(() =>
      applyCreditDebitAfterUse(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        type: "model_usage_debit",
        amountMicros: costMicros,
        // Grants scoped to this model pay first where they cover it.
        usage: canonicalizeConfiguredModelId(settings, input.model),
        creditPolicyRevision: input.creditPolicyRevision,
        sourceType: "model_response",
        sourceId: input.sourceId,
        idempotencyKey: `credit:model_usage_debit:${input.sourceId}`,
        ...(input.billingOrigin ? { usageOrigin: input.billingOrigin } : {}),
        metadata: {
          model: input.model,
          ...input.debitMetadata,
          latencyMode: input.latencyMode ?? "standard",
          inputTokens,
          outputTokens,
          totalTokens,
          // Additive: the prompt-cache slice of this call's input tokens, so the
          // per-call debit record carries cache efficiency alongside the token
          // counts. 0 when the provider did not report cached tokens.
          cachedTokens: normalizedUsage.telemetry.cachedTokens ?? 0,
          ...(gatewayBilling ? { gatewayProvider: gatewayBilling.finalProvider } : {}),
          ...(input.creditPolicyRevision !== undefined
            ? { creditPolicyRevision: input.creditPolicyRevision }
            : {}),
        },
      }),
    );
    // An earlier charge under this response id stands; this one charged nothing.
    if (result === null) pricedCostMicros = 0;
    try {
      if (result) input.onCreditsDebited?.(result);
    } catch {
      // The debit is committed; metrics are best-effort only.
    }
  }
  await settleHostedWebSearch();
  return {
    billingPath: "opengeni_credits",
    pricedCostMicros,
    estimatedProviderCostMicros,
    equivalentCreditCostMicros,
    pricingSource,
    ...listClasses,
    normalizedUsage,
    ...(gatewayBilling ? { upstreamProvider: gatewayBilling.finalProvider } : {}),
  };
}

/** Bounded, validated token counts for pricing; raw provider values never price. */
export function sanitizedModelUsageInput(normalized: ModelCallUsageNormalization): ModelUsageInput {
  return {
    ...(normalized.telemetry.inputTokens !== null
      ? { inputTokens: normalized.telemetry.inputTokens }
      : {}),
    ...(normalized.telemetry.outputTokens !== null
      ? { outputTokens: normalized.telemetry.outputTokens }
      : {}),
    ...(normalized.totalTokens !== null ? { totalTokens: normalized.totalTokens } : {}),
    ...(normalized.telemetry.cachedTokens !== null ||
    normalized.telemetry.cacheWriteTokens !== null ||
    normalized.cacheWriteTokensByTtl !== undefined
      ? {
          inputTokensDetails: {
            ...(normalized.telemetry.cachedTokens === null
              ? {}
              : { cached_tokens: normalized.telemetry.cachedTokens }),
            ...(normalized.telemetry.cacheWriteTokens === null
              ? {}
              : { cache_write_tokens: normalized.telemetry.cacheWriteTokens }),
            ...(normalized.cacheWriteTokensByTtl?.fiveMinute == null
              ? {}
              : { cache_write_tokens_5m: normalized.cacheWriteTokensByTtl.fiveMinute }),
            ...(normalized.cacheWriteTokensByTtl?.oneHour == null
              ? {}
              : { cache_write_tokens_1h: normalized.cacheWriteTokensByTtl.oneHour }),
          },
        }
      : {}),
    ...(normalized.requestUsageEntries
      ? { requestUsageEntries: normalized.requestUsageEntries }
      : {}),
  };
}
