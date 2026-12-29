import type { Settings } from "../settings/schema";
import { effectiveCreditMarginBps } from "../voice/input-pricing";
import { selectModelPricing } from "./model-pricing";
import { configuredModelPricingSchedules } from "./pricing-schedules";
import { type ModelUsageCostBreakdown, positiveInt } from "./usage-costs";

/**
 * Convert AI Gateway's exact USD inference cost to Opengeni credit micros and
 * apply the configured model margin. Decimal arithmetic is integer-only so a
 * sub-micro provider charge cannot be lost to floating-point rounding.
 */
export function calculateGatewayReportedCostMicros(
  settings: Settings,
  model: string,
  inferenceCostUsd: string,
  options?: { inputTokens?: number },
): number {
  return calculateGatewayReportedCostBreakdown(settings, model, inferenceCostUsd, options)
    .creditCostMicros;
}

type GatewayReportedCostDecimal = {
  providerNumerator: bigint;
  decimalScale: bigint;
  providerCostMicros: number;
};

function parseGatewayReportedCostDecimal(inferenceCostUsd: string): GatewayReportedCostDecimal {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,18}))?$/.exec(inferenceCostUsd);
  if (!match) {
    throw new Error("Invalid AI Gateway inference cost");
  }
  const fraction = match[2] ?? "";
  const decimalDigits = BigInt(`${match[1]}${fraction}`);
  const decimalScale = 10n ** BigInt(fraction.length);
  const providerNumerator = decimalDigits * 1_000_000n;
  const providerCostMicros = (providerNumerator + decimalScale - 1n) / decimalScale;
  if (providerCostMicros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("AI Gateway inference cost exceeds the supported billing range");
  }
  return {
    providerNumerator,
    decimalScale,
    providerCostMicros: Number(providerCostMicros),
  };
}

/** Exact provider-reported Gateway cost without requiring an Opengeni price schedule. */
export function calculateGatewayReportedProviderCostMicros(inferenceCostUsd: string): number {
  return parseGatewayReportedCostDecimal(inferenceCostUsd).providerCostMicros;
}

export function calculateGatewayReportedCostBreakdown(
  settings: Settings,
  model: string,
  inferenceCostUsd: string,
  options?: { inputTokens?: number },
): ModelUsageCostBreakdown {
  const schedule = configuredModelPricingSchedules(settings)[model];
  if (!schedule) {
    throw new Error(`Missing model pricing for ${model}`);
  }
  const pricing = selectModelPricing(schedule, positiveInt(options?.inputTokens));
  const { providerNumerator, decimalScale, providerCostMicros } =
    parseGatewayReportedCostDecimal(inferenceCostUsd);
  const marginBps = BigInt(10_000 + effectiveCreditMarginBps(settings, pricing.marginBps));
  const numerator = providerNumerator * marginBps;
  const denominator = decimalScale * 10_000n;
  const creditMicros = (numerator + denominator - 1n) / denominator;
  if (creditMicros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("AI Gateway inference cost exceeds the supported billing range");
  }
  return {
    providerCostMicros,
    creditCostMicros: Number(creditMicros),
  };
}
