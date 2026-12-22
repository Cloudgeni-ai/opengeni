import type { LatencyMode } from "@opengeni/contracts";
import { canonicalizeConfiguredModelId, resolveModelProvider } from "../models/configured-models";
import { configuredRegistryProviders } from "../models/configured-registry";
import { claudeModelIsDefined } from "../models/live-definitions";
import { settingsForTurnExecutionPolicy } from "../models/turn-execution-policy";
import type { Settings } from "../settings/schema";
import { effectiveCreditMarginBps } from "../voice/input-pricing";
import { configuredModelListPricingSchedules } from "./list-prices";
import { selectModelPricing } from "./model-pricing";
import {
  type ModelPricing,
  type ModelPricingScheduleV1,
  parseModelPricingJson,
} from "./pricing-schemas";
import { reviewedModelListPricing } from "./reviewed-pricing";
import { servedModelPricingSchedules } from "./served-pricing";

export type ModelUsageInput = {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
  inputTokensDetails?: Record<string, number> | Array<Record<string, number>> | undefined;
  requestUsageEntries?: ModelUsageInput[] | undefined;
};

export type ModelUsageCostBreakdown = {
  /** Provider-rate cost basis for the exact usage, before Opengeni margin. */
  providerCostMicros: number;
  /** Opengeni credit price after configured margin and latency-mode multiplier. */
  creditCostMicros: number;
};

export type ModelListCostClassesMicros = {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};

export type ModelListUsageCostSnapshot = ModelUsageCostBreakdown & {
  /** Captured upstream list costs, summing to providerCostMicros, never debits. */
  listByClassMicros: ModelListCostClassesMicros | null;
  /** True only when a returned class split includes latency rounding allocation. */
  listByClassApprox: boolean;
};

export type ModelRecordedListCostAllocation = {
  /** Approximate attribution of a stored upstream total, never a new price. */
  listByClassMicros: ModelListCostClassesMicros | null;
  /** True for every eligible historical allocation, including known zero. */
  listByClassApprox: boolean;
};

export function calculateModelUsageCostMicros(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode },
): number {
  return calculateModelUsageCostBreakdown(settings, model, usage, options).creditCostMicros;
}

export function calculateModelUsageCostBreakdown(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode },
): ModelUsageCostBreakdown {
  const schedule = servedModelPricingSchedules(settings)[model];
  return calculateUsageCostBreakdown(settings, model, usage, schedule, options);
}

/** Provider-list/equivalent-credit comparison only; never debit authority. */
export function calculateModelListUsageCostBreakdown(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode },
): ModelUsageCostBreakdown {
  const schedule = configuredModelListPricingSchedules(settings)[model];
  return calculateUsageCostBreakdown(settings, model, usage, schedule, options);
}

/**
 * Forward-only list comparison snapshot for the model-call fact writer.
 * Callers must establish request price provenance (including geography/service
 * tier) and retain per-request counters. Unknown counters/TTL/modifiers yield
 * no class split, not invented zeros. Historical facts must not use this helper.
 * Native Claude details preserve cache_write_tokens_5m and cache_write_tokens_1h.
 */
export function calculateModelListUsageCostSnapshot(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  options?: { latencyMode?: LatencyMode; priceContextKnown?: boolean },
): ModelListUsageCostSnapshot {
  const schedule = configuredModelListPricingSchedules(settings)[model];
  const fallback = calculateUsageCostBreakdown(settings, model, usage, schedule, options);
  const unknown = {
    ...fallback,
    listByClassMicros: null,
    listByClassApprox: false,
  };
  if (!schedule || !options?.priceContextKnown) return unknown;
  const entries = usage.requestUsageEntries?.length ? usage.requestUsageEntries : [usage];
  const classes: ModelListCostClassesMicros = {
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  };
  const rawCostByPricing = new Map<ModelPricing, number>();
  const native = nativeClaudeListWriteContext(settings, model);
  for (const entry of entries) {
    if (!knownTokenCounter(entry.inputTokens) || !knownTokenCounter(entry.outputTokens))
      return unknown;
    const cached = knownDetailTokenCounter(entry, [
      "cached_tokens",
      "cachedInputTokens",
      "cached_input_tokens",
    ]);
    const writes = knownDetailTokenCounter(entry, ["cache_write_tokens", "cacheWriteTokens"], true);
    if (cached === undefined || writes === undefined || cached + writes > entry.inputTokens)
      return unknown;
    const pricing = selectModelPricing(schedule, entry.inputTokens);
    if (cached > 0 && pricing.cachedInputMicrosPerMillionTokens === undefined) return unknown;
    if (writes > 0 && pricing.cacheWriteMicrosPerMillionTokens === undefined) return unknown;
    const costs: ModelListCostClassesMicros = {
      uncachedInput: Math.ceil(
        ((entry.inputTokens - cached - writes) * pricing.inputMicrosPerMillionTokens) / 1_000_000,
      ),
      cacheRead: Math.ceil((cached * (pricing.cachedInputMicrosPerMillionTokens ?? 0)) / 1_000_000),
      cacheWrite: Math.ceil((writes * (pricing.cacheWriteMicrosPerMillionTokens ?? 0)) / 1_000_000),
      output: Math.ceil((entry.outputTokens * pricing.outputMicrosPerMillionTokens) / 1_000_000),
    };
    if (native && writes > 0) {
      const fiveMinute = knownDetailTokenCounter(entry, ["cache_write_tokens_5m"]);
      const oneHour = knownDetailTokenCounter(entry, ["cache_write_tokens_1h"]);
      if (fiveMinute === undefined || oneHour === undefined || fiveMinute + oneHour !== writes)
        return unknown;
      if (native.publishedRates) {
        costs.cacheWrite =
          Math.ceil((fiveMinute * native.publishedRates.fiveMinute) / 1_000_000) +
          Math.ceil((oneHour * native.publishedRates.oneHour) / 1_000_000);
      } else if (
        !(
          (native.declaredTtl === "5m" && oneHour === 0) ||
          (native.declaredTtl === "1h" && fiveMinute === 0)
        )
      ) {
        // A single explicit override cannot establish two different TTL prices.
        return unknown;
      }
    }
    const raw = sumListCostClasses(costs);
    rawCostByPricing.set(pricing, (rawCostByPricing.get(pricing) ?? 0) + raw);
    for (const key of MODEL_LIST_COST_CLASS_KEYS) classes[key] += costs[key];
  }
  let providerCostMicros = sumListCostClasses(classes);
  let creditCostMicros = 0;
  for (const [pricing, raw] of rawCostByPricing) {
    const marginBps = effectiveCreditMarginBps(settings, pricing.marginBps);
    creditCostMicros += Math.ceil((raw * (10_000 + marginBps)) / 10_000);
  }
  let listByClassApprox = false;
  const latencyMode = options.latencyMode ?? "standard";
  if (latencyMode !== "standard") {
    const catalogSettings = settingsForTurnExecutionPolicy(settings, model);
    const resolved = resolveModelProvider(
      catalogSettings,
      canonicalizeConfiguredModelId(catalogSettings, model),
    );
    const multiplier = resolved?.model.capabilities.latencyModes.find(
      (mode) => mode.id === latencyMode && mode.runnable,
    )?.billingMultiplierBps;
    if (multiplier === undefined || multiplier <= 0) return unknown;
    providerCostMicros = Math.ceil((providerCostMicros * multiplier) / 10_000);
    creditCostMicros = Math.ceil((creditCostMicros * multiplier) / 10_000);
    const scaled = allocateLatencyListCostClasses(classes, multiplier, providerCostMicros);
    if (!scaled) return unknown;
    Object.assign(classes, scaled.classes);
    listByClassApprox = scaled.approximate;
  }
  if (![providerCostMicros, creditCostMicros, ...Object.values(classes)].every(knownTokenCounter))
    return unknown;
  return {
    providerCostMicros,
    creditCostMicros,
    listByClassMicros: classes,
    listByClassApprox,
  };
}

/**
 * Approximate class attribution of a previously recorded upstream list total.
 * Current reviewed rates are weights only: this never recomputes that total,
 * credits, or charges. Missing class counters/rates remain unknown. Historical
 * cache writes use the schedule's single TTL rate, not an exact TTL assertion.
 * Reasoning is already included in outputTokens and is never added again.
 */
export function allocateRecordedModelListCostByClass(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  recordedProviderCostMicros: number | null | undefined,
): ModelRecordedListCostAllocation {
  const unknown: ModelRecordedListCostAllocation = {
    listByClassMicros: null,
    listByClassApprox: false,
  };
  if (!knownTokenCounter(recordedProviderCostMicros)) return unknown;
  const schedule = configuredModelListPricingSchedules(settings)[model];
  if (!schedule) return unknown;
  const weights = {
    uncachedInput: 0n,
    cacheRead: 0n,
    cacheWrite: 0n,
    output: 0n,
  };
  const entries = usage.requestUsageEntries?.length ? usage.requestUsageEntries : [usage];
  for (const entry of entries) {
    if (!knownTokenCounter(entry.inputTokens) || !knownTokenCounter(entry.outputTokens))
      return unknown;
    const cached = knownDetailTokenCounter(entry, [
      "cached_tokens",
      "cachedInputTokens",
      "cached_input_tokens",
    ]);
    const writes = knownDetailTokenCounter(entry, ["cache_write_tokens", "cacheWriteTokens"], true);
    if (cached === undefined || writes === undefined || cached + writes > entry.inputTokens)
      return unknown;
    const pricing = selectModelPricing(schedule, entry.inputTokens);
    const counters = {
      uncachedInput: entry.inputTokens - cached - writes,
      cacheRead: cached,
      cacheWrite: writes,
      output: entry.outputTokens,
    };
    const rates = {
      uncachedInput: pricing.inputMicrosPerMillionTokens,
      cacheRead: pricing.cachedInputMicrosPerMillionTokens,
      cacheWrite: pricing.cacheWriteMicrosPerMillionTokens,
      output: pricing.outputMicrosPerMillionTokens,
    };
    for (const key of MODEL_LIST_COST_CLASS_KEYS) {
      if (counters[key] === 0) continue;
      const rate = rates[key];
      if (!knownTokenCounter(rate)) return unknown;
      // Do not round or convert weights to Number: both can distort ratios.
      weights[key] += BigInt(counters[key]) * BigInt(rate);
    }
  }
  const classes = allocateRecordedListCostWeights(weights, recordedProviderCostMicros);
  return classes ? { listByClassMicros: classes, listByClassApprox: true } : unknown;
}

const MODEL_LIST_COST_CLASS_KEYS = ["uncachedInput", "cacheRead", "cacheWrite", "output"] as const;

function sumListCostClasses(costs: ModelListCostClassesMicros): number {
  return MODEL_LIST_COST_CLASS_KEYS.reduce((total, key) => total + costs[key], 0);
}

/** Integer-only largest remainder, preserving the supplied historical total. */
function allocateRecordedListCostWeights(
  weights: Record<(typeof MODEL_LIST_COST_CLASS_KEYS)[number], bigint>,
  target: number,
): ModelListCostClassesMicros | undefined {
  const denominator = MODEL_LIST_COST_CLASS_KEYS.reduce((total, key) => total + weights[key], 0n);
  if (denominator === 0n) {
    return target === 0 ? { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } : undefined;
  }
  const rows = MODEL_LIST_COST_CLASS_KEYS.map((key, index) => {
    const numerator = BigInt(target) * weights[key];
    return {
      key,
      index,
      value: numerator / denominator,
      remainder: numerator % denominator,
    };
  });
  const remaining = BigInt(target) - rows.reduce((total, row) => total + row.value, 0n);
  const ranked = [...rows].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (let index = 0; index < Number(remaining); index++) ranked[index]!.value += 1n;
  return Object.fromEntries(
    rows.map((row) => [row.key, Number(row.value)]),
  ) as ModelListCostClassesMicros;
}

function knownTokenCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function knownDetailTokenCounter(
  entry: ModelUsageInput,
  keys: readonly string[],
  firstOnly = false,
): number | undefined {
  const details = Array.isArray(entry.inputTokensDetails)
    ? entry.inputTokensDetails
    : entry.inputTokensDetails
      ? [entry.inputTokensDetails]
      : [];
  if (details.length === 0) return undefined;
  let total = 0;
  for (const detail of details) {
    const present = keys.filter((key) => detail[key] !== undefined);
    if (present.length === 0) return undefined;
    for (const key of firstOnly ? present.slice(0, 1) : present) {
      if (!knownTokenCounter(detail[key])) return undefined;
      total += detail[key]!;
    }
  }
  return knownTokenCounter(total) ? total : undefined;
}

function nativeClaudeListWriteContext(
  settings: Settings,
  modelId: string,
):
  | {
      declaredTtl: "off" | "5m" | "1h" | undefined;
      publishedRates?: { fiveMinute: number; oneHour: number };
    }
  | undefined {
  for (const provider of configuredRegistryProviders(settings)) {
    const model = provider.models.find((candidate) => candidate.id === modelId);
    if (!model || provider.api !== "anthropic-messages") continue;
    const result = { declaredTtl: provider.anthropic?.cacheTtl };
    const upstream = model.upstreamModelId ?? model.id;
    const overrides = parseModelPricingJson(settings.modelPricingJson);
    const official =
      provider.kind === "anthropic-workspace" ||
      provider.kind === "anthropic-organization" ||
      provider.kind === "claude-subscription-workspace" ||
      provider.kind === "claude-subscription-organization" ||
      provider.kind === "claude-subscription" ||
      (provider.kind === "api-key" &&
        provider.baseUrl.replace(/\/$/u, "") === "https://api.anthropic.com/v1");
    const published = reviewedModelListPricing[upstream]?.default;
    if (
      !official ||
      !claudeModelIsDefined(settings, upstream) ||
      !published?.cacheWriteMicrosPerMillionTokens ||
      model.pricing ||
      overrides[modelId] !== undefined ||
      overrides[upstream] !== undefined
    )
      return result;
    return {
      ...result,
      publishedRates: {
        fiveMinute: published.cacheWriteMicrosPerMillionTokens,
        oneHour: published.inputMicrosPerMillionTokens * 2,
      },
    };
  }
  return undefined;
}

/** Deterministic largest-remainder allocation; disclose any fractional scaling. */
function allocateLatencyListCostClasses(
  classes: ModelListCostClassesMicros,
  multiplier: number,
  target: number,
): { classes: ModelListCostClassesMicros; approximate: boolean } | undefined {
  if (
    !knownTokenCounter(multiplier) ||
    !knownTokenCounter(target) ||
    !Object.values(classes).every(knownTokenCounter)
  )
    return undefined;
  const rows = MODEL_LIST_COST_CLASS_KEYS.map((key, index) => {
    const numerator = BigInt(classes[key]) * BigInt(multiplier);
    return {
      key,
      index,
      value: Number(numerator / 10_000n),
      remainder: numerator % 10_000n,
    };
  });
  const remaining = target - rows.reduce((total, row) => total + row.value, 0);
  if (remaining < 0 || remaining > rows.length) return undefined;
  const ranked = [...rows].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (let index = 0; index < remaining; index++) ranked[index]!.value += 1;
  return {
    classes: Object.fromEntries(
      rows.map((row) => [row.key, row.value]),
    ) as ModelListCostClassesMicros,
    approximate: rows.some((row) => row.remainder !== 0n),
  };
}

function calculateUsageCostBreakdown(
  settings: Settings,
  model: string,
  usage: ModelUsageInput,
  schedule: ModelPricingScheduleV1 | undefined,
  options?: { latencyMode?: LatencyMode },
): ModelUsageCostBreakdown {
  if (!schedule) {
    throw new Error(`Missing model pricing for ${model}`);
  }
  const entries =
    usage.requestUsageEntries && usage.requestUsageEntries.length > 0
      ? usage.requestUsageEntries
      : [usage];
  const rawCostByPricing = new Map<ModelPricing, number>();
  for (const entry of entries) {
    const pricing = selectModelPricing(schedule, positiveInt(entry.inputTokens));
    rawCostByPricing.set(
      pricing,
      (rawCostByPricing.get(pricing) ?? 0) + calculateEntryCostMicros(pricing, entry),
    );
  }
  let providerCostMicros = 0;
  let creditCostMicros = 0;
  for (const [pricing, rawCost] of rawCostByPricing) {
    const marginBps = effectiveCreditMarginBps(settings, pricing.marginBps);
    providerCostMicros += rawCost;
    creditCostMicros += Math.ceil((rawCost * (10_000 + marginBps)) / 10_000);
  }
  const latencyMode = options?.latencyMode ?? "standard";
  if (latencyMode !== "standard") {
    const catalogSettings = settingsForTurnExecutionPolicy(settings, model);
    const resolved = resolveModelProvider(
      catalogSettings,
      canonicalizeConfiguredModelId(catalogSettings, model),
    );
    const multiplierBps = resolved?.model.capabilities.latencyModes.find(
      (mode) => mode.id === latencyMode && mode.runnable,
    )?.billingMultiplierBps;
    if (multiplierBps && multiplierBps > 0) {
      providerCostMicros = Math.ceil((providerCostMicros * multiplierBps) / 10_000);
      creditCostMicros = Math.ceil((creditCostMicros * multiplierBps) / 10_000);
    }
  }
  return { providerCostMicros, creditCostMicros };
}

function calculateEntryCostMicros(pricing: ModelPricing, entry: ModelUsageInput): number {
  const inputTokens = positiveInt(entry.inputTokens);
  const outputTokens = positiveInt(entry.outputTokens);
  const cachedTokens = Math.min(inputTokens, cachedInputTokens(entry));
  const cacheWriteTokens = Math.min(
    Math.max(0, inputTokens - cachedTokens),
    cacheWriteInputTokens(entry),
  );
  const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens - cacheWriteTokens);
  const cachedInputRate =
    pricing.cachedInputMicrosPerMillionTokens ?? pricing.inputMicrosPerMillionTokens;
  const cacheWriteRate =
    pricing.cacheWriteMicrosPerMillionTokens ?? pricing.inputMicrosPerMillionTokens;
  return (
    Math.ceil((uncachedInputTokens * pricing.inputMicrosPerMillionTokens) / 1_000_000) +
    Math.ceil((cachedTokens * cachedInputRate) / 1_000_000) +
    Math.ceil((cacheWriteTokens * cacheWriteRate) / 1_000_000) +
    Math.ceil((outputTokens * pricing.outputMicrosPerMillionTokens) / 1_000_000)
  );
}

function cachedInputTokens(entry: ModelUsageInput): number {
  const details = Array.isArray(entry.inputTokensDetails)
    ? entry.inputTokensDetails
    : entry.inputTokensDetails
      ? [entry.inputTokensDetails]
      : [];
  let total = 0;
  for (const detail of details) {
    total +=
      positiveInt(detail.cached_tokens) +
      positiveInt(detail.cachedInputTokens) +
      positiveInt(detail.cached_input_tokens);
  }
  return total;
}

function cacheWriteInputTokens(entry: ModelUsageInput): number {
  const details = Array.isArray(entry.inputTokensDetails)
    ? entry.inputTokensDetails
    : entry.inputTokensDetails
      ? [entry.inputTokensDetails]
      : [];
  let total = 0;
  for (const detail of details) {
    total += positiveInt(detail.cache_write_tokens ?? detail.cacheWriteTokens);
  }
  return total;
}

export function positiveInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
