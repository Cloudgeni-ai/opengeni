import type { PromptCacheDiagnostics } from "@opengeni/contracts";
import { MODEL_CALL_ACCOUNT_CHANGE_REASONS, type ModelCallAccountChange } from "@opengeni/db";
import type { InsightsUsageSource } from "@opengeni/contracts/insights-usage";
import type { Observability } from "@opengeni/observability";
import { modelUsageTokenCountOrNull } from "@opengeni/runtime";
import type { CompanyBrainContributionReceipt } from "../model-context-contributions";

export type CreditMicrosKind = "usage" | "grant" | "topup" | "refund";

const modelCacheCounterTotals = new WeakMap<Observability, Map<string, number>>();

// A worker process reaching one trillion tokens in one provider/cache counter is
// already far outside an ordinary scrape lifetime. Refuse further increments
// before floating-point precision can degrade; a restart resets both the
// process-local Prometheus registry and this guard together.
const MAX_MODEL_CACHE_COUNTER_TOTAL = 1_000_000_000_000;

export function recordCreditMicros(
  observability: Observability | undefined,
  kind: CreditMicrosKind,
  amountMicros: number,
): void {
  if (!observability || amountMicros <= 0) {
    return;
  }
  observability.incrementCounter({
    name: "opengeni_credit_micros_total",
    help: "Total credit micros recorded by kind.",
    labels: { kind },
    amount: amountMicros,
  });
}

// ── Per-model usage and money ───────────────────────────────────────────────
// `model` is the deployment catalog product id (resolved by the caller), or
// `custom` for a workspace-owned model. The recorder bounds it again: a value
// outside a conservative id shape becomes `custom`, and after
// MAX_MODEL_METRIC_LABELS distinct values per process every new value becomes
// `other`, so a catalog change or a bug can never grow the series count without
// bound. Account, workspace, user and session ids are never labels here.

/** Who pays the upstream provider for the call. */
export type ModelUsagePayer = "deployment" | "external";

const MODEL_METRIC_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

const MAX_MODEL_METRIC_LABELS = 64;

const modelMetricLabels = new WeakMap<Observability, Set<string>>();

export function boundedModelMetricLabel(observability: Observability, model: string): string {
  if (model === "custom" || model === "other") return model;
  if (!MODEL_METRIC_LABEL_PATTERN.test(model)) return "custom";
  let seen = modelMetricLabels.get(observability);
  if (!seen) {
    seen = new Set<string>();
    modelMetricLabels.set(observability, seen);
  }
  if (seen.has(model)) return model;
  if (seen.size >= MAX_MODEL_METRIC_LABELS) return "other";
  seen.add(model);
  return model;
}

function nonnegativeSafeInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/**
 * One authoritative model response, by provider and catalog model. Recorded
 * behind the same durable usage-event fence as the provider-only cache metrics,
 * so a duplicate or late response is not counted twice.
 *   - `opengeni_model_responses_total{provider,model,priced}` — responses with
 *     reported usage; `priced="false"` means no provider cost estimate exists.
 *   - `opengeni_model_tokens_total{provider,model,type,source}` — `input` (all prompt
 *     tokens, including cached and cache-write), `cached_input` and
 *     `cache_write` (subsets of `input`), `output`, and `reasoning` (a subset
 *     of `output`).
 *   - `opengeni_model_provider_cost_micros_total{provider,model,payer,pricing_source,source}`
 *     — estimated upstream cost in USD micros: configured list price, or the
 *     gateway-reported cost. `payer="external"` is a customer-paid subscription
 *     or key, so that cost is a list-price equivalent Opengeni does not pay.
 */
export function recordModelResponseUsage(
  observability: Observability,
  input: {
    provider: string;
    model: string;
    payer: ModelUsagePayer;
    source?: InsightsUsageSource;
    tokens: {
      inputTokens: number | null;
      cachedTokens: number | null;
      cacheWriteTokens: number | null;
      outputTokens: number | null;
      reasoningTokens: number | null;
    };
    estimatedProviderCostMicros: number | null;
    pricingSource: "configured_list_price" | "gateway_reported" | null;
    webSearchRequests?: number;
  },
): void {
  const model = boundedModelMetricLabel(observability, input.model);
  const base = { provider: input.provider, model };
  const priced = input.pricingSource !== null && input.estimatedProviderCostMicros !== null;
  observability.incrementCounter({
    name: "opengeni_model_responses_total",
    help: "Authoritative model responses with reported usage, by provider, catalog model and whether a cost estimate exists.",
    labels: { ...base, priced: priced ? "true" : "false" },
  });
  const tokenTypes = [
    ["input", input.tokens.inputTokens],
    ["cached_input", input.tokens.cachedTokens],
    ["cache_write", input.tokens.cacheWriteTokens],
    ["output", input.tokens.outputTokens],
    ["reasoning", input.tokens.reasoningTokens],
  ] as const;
  for (const [type, value] of tokenTypes) {
    const amount = modelUsageTokenCountOrNull(value);
    if (amount === null || amount === 0) continue;
    incrementBoundedModelCacheCounter(observability, {
      name: "opengeni_model_tokens_total",
      help: "Tokens of authoritative model responses by provider, catalog model and token type (cached_input and cache_write are subsets of input; reasoning is a subset of output).",
      provider: input.provider,
      labels: { ...base, type, source: input.source ?? "other" },
      amount,
    });
  }
  const searches = nonnegativeSafeInteger(input.webSearchRequests ?? 0);
  if (searches > 0)
    observability.incrementCounter({
      name: "opengeni_model_web_search_requests_total",
      help: "Provider-run web searches billed with authoritative model responses, by provider, catalog model and payer.",
      labels: { ...base, payer: input.payer },
      amount: searches,
    });
  const cost = nonnegativeSafeInteger(input.estimatedProviderCostMicros);
  if (priced && input.pricingSource !== null && cost > 0) {
    observability.incrementCounter({
      name: "opengeni_model_provider_cost_micros_total",
      help: "Estimated upstream provider cost in USD micros by provider, catalog model, payer and pricing source.",
      labels: {
        ...base,
        payer: input.payer,
        pricing_source: input.pricingSource,
        source: input.source ?? "other",
      },
      amount: cost,
    });
  }
}

/**
 * Prompt-cache health of one recorded model call, for alerting:
 *   - `opengeni_model_prompt_cache_warm_misses_total{provider,model,class}`
 *     counts calls that read much less cache than the previous call of the
 *     same model in the session made warm, by cause. `context_replaced` is
 *     expected after compaction; `idle_gap` usually is; every other class
 *     means a request rewrote a prefix the provider had cached.
 *   - `opengeni_model_prompt_cache_missed_tokens_total{provider,model,class}`
 *     the tokens those misses failed to read.
 *   - `opengeni_model_thinking_blocks_dropped_total{provider,model,reason}`
 *     signed thinking blocks the provider dropped before inference.
 * Recorded after the fact write, which is fenced like the usage metrics.
 */
export function recordPromptCacheDiagnostics(
  observability: Observability,
  input: {
    provider: string;
    model: string;
    diagnostics: PromptCacheDiagnostics | null;
    cachedTokens?: number | null;
  },
): void {
  const diagnostics = input.diagnostics;
  if (!diagnostics) return;
  try {
    const model = boundedModelMetricLabel(observability, input.model);
    const miss = diagnostics.warmMiss;
    if (miss) {
      const labels = { provider: input.provider, model, class: miss.class };
      observability.incrementCounter({
        name: "opengeni_model_prompt_cache_warm_misses_total",
        help: "Model calls that read much less prompt cache than the previous call of the same model in the session made warm, by provider, catalog model and cause.",
        labels,
      });
      const missed = nonnegativeSafeInteger(
        miss.expectedCachedTokens - nonnegativeSafeInteger(input.cachedTokens ?? 0),
      );
      if (missed > 0)
        observability.incrementCounter({
          name: "opengeni_model_prompt_cache_missed_tokens_total",
          help: "Prompt tokens a warm prompt cache should have served but did not, by provider, catalog model and cause.",
          labels,
          amount: missed,
        });
    }
    for (const [reason, count] of Object.entries(diagnostics.thinkingBlocksDropped ?? {})) {
      const amount = nonnegativeSafeInteger(count);
      if (amount > 0)
        observability.incrementCounter({
          name: "opengeni_model_thinking_blocks_dropped_total",
          help: "Signed thinking blocks the provider dropped from model requests before inference, by provider, catalog model and reason.",
          labels: { provider: input.provider, model, reason },
          amount,
        });
    }
  } catch {
    // The fact is already committed; metrics are best-effort only.
  }
}

const SUBSCRIPTION_ACCOUNT_CHANGES_METRIC = {
  name: "opengeni_subscription_account_changes_total",
  help: "Model calls served by another subscription account than the previous call of the same model in the chat, by provider, reason and whether that call's prompt cache was still warm.",
} as const;
const seededAccountChangeProviders = new WeakMap<Observability, Set<string>>();

/**
 * One recorded call of a subscription account. A change of account since the
 * previous call counts once, with its reason and whether the previous call's
 * prompt cache was still warm, and writes one log line. A provider's series
 * start at zero with its first call here, so a rare first change is an
 * increase and not a new series.
 */
export function recordSubscriptionAccountUse(
  observability: Observability,
  input: { provider: string; model: string; change: ModelCallAccountChange | null },
): void {
  try {
    const { provider, change } = input;
    let seeded = seededAccountChangeProviders.get(observability);
    if (!seeded) seededAccountChangeProviders.set(observability, (seeded = new Set()));
    if (!seeded.has(provider)) {
      seeded.add(provider);
      for (const reason of MODEL_CALL_ACCOUNT_CHANGE_REASONS)
        for (const cache of ["warm", "cold"])
          observability.incrementCounter({
            ...SUBSCRIPTION_ACCOUNT_CHANGES_METRIC,
            labels: { provider, reason, cache },
            amount: 0,
          });
    }
    if (!change) return;
    observability.incrementCounter({
      ...SUBSCRIPTION_ACCOUNT_CHANGES_METRIC,
      labels: { provider, reason: change.reason, cache: change.warm ? "warm" : "cold" },
    });
    observability.info("subscription account changed since previous model call", {
      provider,
      model: input.model,
      reason: change.reason,
      promptCacheWarm: change.warm,
      msSincePreviousCall: change.gapMs,
    });
  } catch {
    // The fact is already committed; telemetry is best-effort only.
  }
}

/**
 * Credits actually debited for one model response, recorded once when the
 * ledger row is inserted (an idempotent replay debits 0 and records nothing).
 * `funding="promotional"` is the part paid by scoped promotional grants
 * (verified-signup trial, scoped coupon offers); `funding="general"` is the
 * rest, paid from general credit: purchased credits plus any unscoped grant.
 */
export function recordModelCreditsCharged(
  observability: Observability | undefined,
  input: { provider: string; model: string; debitedMicros: number; grantDebitedMicros: number },
): void {
  if (!observability) return;
  const debited = nonnegativeSafeInteger(input.debitedMicros);
  if (debited === 0) return;
  const promotional = Math.min(debited, nonnegativeSafeInteger(input.grantDebitedMicros));
  const model = boundedModelMetricLabel(observability, input.model);
  for (const [funding, amount] of [
    ["promotional", promotional],
    ["general", debited - promotional],
  ] as const) {
    if (amount === 0) continue;
    observability.incrementCounter({
      name: "opengeni_model_credits_charged_micros_total",
      help: "Credit micros debited for model usage by provider, catalog model and funding (promotional grant or general credit).",
      labels: { provider: input.provider, model, funding },
      amount,
    });
  }
}

// Context tokens per response span a wide range; buckets retain context-pressure
// diagnostics while compaction alerting follows the durable model-aware start.
const MODEL_INPUT_TOKENS_BUCKETS = [
  1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 150_000, 200_000, 300_000, 500_000, 1_000_000,
];

/** Observed input (context) tokens per model response for context-pressure
 *  dashboards and provider diagnostics. */
export function recordModelInputTokens(
  observability: Observability,
  provider: string,
  inputTokens: number,
): void {
  const normalizedInputTokens = modelUsageTokenCountOrNull(inputTokens);
  if (normalizedInputTokens === null || normalizedInputTokens === 0) {
    return;
  }
  observability.observeHistogram({
    name: "opengeni_model_input_tokens",
    help: "Observed input (context) tokens per model response, by provider.",
    buckets: MODEL_INPUT_TOKENS_BUCKETS,
    labels: { provider },
    value: normalizedInputTokens,
  });
}

const MODEL_CONTEXT_CONTRIBUTION_TOKEN_BUCKETS = [1, 8, 32, 128, 512, 2_048, 8_192];

/**
 * Metadata-only Company Brain exposure telemetry. Labels are closed enums and
 * never include tenant ids, record ids, titles, descriptions, or content.
 */
export function recordCompanyBrainContributions(
  observability: Observability,
  receipt: CompanyBrainContributionReceipt,
): void {
  for (const contribution of receipt.contributions) {
    const labels = {
      category: contribution.category,
      source: contribution.source,
      inclusion_reason: contribution.inclusionReason,
      authority_scope: contribution.authorityScope,
      session_role: receipt.sessionRole,
      memory_prompt_mode: receipt.memoryPromptMode,
    };
    observability.incrementCounter({
      name: "opengeni_model_context_contributions_total",
      help: "Agent Knowledge contributions exposed to a model, by bounded reason and authority.",
      labels,
    });
    observability.observeHistogram({
      name: "opengeni_model_context_contribution_estimated_tokens",
      help: "Estimated tokens per model-visible Agent Knowledge contribution.",
      buckets: MODEL_CONTEXT_CONTRIBUTION_TOKEN_BUCKETS,
      labels,
      value: contribution.estimatedTokens,
    });
  }
}

// ── Prompt-cache efficiency ─────────────────────────────────────────────────
// Per model-call prompt-cache signal, provider-labelled only (bounded
// cardinality — never a session id or account). `cached_tokens` is the slice of
// the prompt the provider served from its prompt cache; the ratio cached/prompt
// is the efficiency of that call. The account-switch hypothesis (a codex account
// rotation cold-starts the provider's per-account prompt cache) is tested from
// the per-call STRUCTURED LOG below — the account id is unbounded, so it is
// hashed into a log field and NEVER a Prometheus label.

// The hit ratio lives in [0, 1]; bucket tighter around the alerting threshold so
// a p50 near 40% resolves. The default duration buckets (to 3600) would collapse
// every ratio into the first bucket.
export const MODEL_CACHE_HIT_RATIO_BUCKETS = [
  0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99, 1,
];

/**
 * Prompt-cache efficiency of one model response, by provider. Reads from the SAME
 * usage frame that feeds input-token accounting, so the two are always consistent:
 *   - `opengeni_model_cached_tokens_total{provider}` — cumulative prompt tokens the
 *     provider served from cache. Advanced only when >0, so a provider that never
 *     reports cached tokens contributes nothing rather than phantom zero-increments.
 *   - `opengeni_model_cache_write_tokens_total{provider}` — cumulative tokens a
 *     reporting provider wrote into its prompt cache. Absent telemetry contributes
 *     nothing; in particular, Codex subscription usage does not currently expose it.
 *   - `opengeni_model_cache_hit_ratio{provider}` — cached/prompt for the call,
 *     observed only when prompt tokens are known (>0) AND cached tokens are reported.
 *     A reported cached-token zero records a real 0%; absent/null telemetry remains
 *     unknown and must not fabricate a low-cache signal.
 *   - `opengeni_model_cache_read_telemetry_total{provider,status}` — one bounded
 *     availability observation per authoritative call: `reported`, `missing` (the
 *     call reported token usage but left out the cached-token field) or
 *     `no_usage` (the call reported no token usage at all, for example a
 *     terminal response without a usage object, which the SDK turns into zeros).
 *     A call without any usage says nothing about the provider's cache fields.
 * Invalid, fractional, unsafe, or over-contract token telemetry is rejected. A call
 * with no prompt tokens has no ratio (skipped).
 */
export function recordModelCacheTokens(
  observability: Observability,
  provider: string,
  input: {
    cachedTokens: number | null | undefined;
    cacheWriteTokens?: number | null | undefined;
    promptTokens: number | null | undefined;
    /**
     * False when the call reported no token usage at all (no counts, nothing
     * rejected). Counted as `no_usage`, never as a missing cache field.
     */
    usageReported?: boolean;
  },
): void {
  const cached = modelUsageTokenCountOrNull(input.cachedTokens);
  const cacheWrite = modelUsageTokenCountOrNull(input.cacheWriteTokens);
  const prompt = modelUsageTokenCountOrNull(input.promptTokens);
  const noUsage = cached === null && input.usageReported === false;
  incrementBoundedModelCacheCounter(observability, {
    name: "opengeni_model_cache_read_telemetry_total",
    help: "Authoritative model calls with reported, missing or no-usage cache-read telemetry, by provider.",
    provider,
    labels: {
      provider,
      status: noUsage ? "no_usage" : cached === null ? "missing" : "reported",
    },
    amount: 1,
  });
  if (cached !== null && cached > 0) {
    incrementBoundedModelCacheCounter(observability, {
      name: "opengeni_model_cached_tokens_total",
      help: "Total prompt tokens served from the provider's prompt cache, by provider.",
      provider,
      labels: { provider },
      amount: cached,
    });
  }
  if (cacheWrite !== null && cacheWrite > 0) {
    incrementBoundedModelCacheCounter(observability, {
      name: "opengeni_model_cache_write_tokens_total",
      help: "Total prompt tokens written to the provider's prompt cache, by provider.",
      provider,
      labels: { provider },
      amount: cacheWrite,
    });
  }
  if (cached !== null && prompt !== null && prompt > 0) {
    observability.observeHistogram({
      name: "opengeni_model_cache_hit_ratio",
      help: "Per-call prompt-cache hit ratio (cached/prompt tokens) by provider.",
      buckets: MODEL_CACHE_HIT_RATIO_BUCKETS,
      labels: { provider },
      // Clamp to [0, 1]: a provider that (rarely) reports cached >= prompt must
      // not skew the histogram past 1.0.
      value: Math.min(1, cached / prompt),
    });
  }
}

function incrementBoundedModelCacheCounter(
  observability: Observability,
  input: {
    name: string;
    help: string;
    provider: string;
    labels: Record<string, string>;
    amount: number;
  },
): void {
  const totals = modelCacheCounterTotals.get(observability) ?? new Map<string, number>();
  if (!modelCacheCounterTotals.has(observability)) {
    modelCacheCounterTotals.set(observability, totals);
  }
  const labelKey = Object.entries(input.labels)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
  const key = `${input.name}:${labelKey}`;
  const current = totals.get(key) ?? 0;
  if (input.amount > MAX_MODEL_CACHE_COUNTER_TOTAL - current) {
    observability.warn("model cache metric cumulative limit reached", {
      provider: input.provider,
      metric: input.name,
    });
    return;
  }
  observability.incrementCounter({
    name: input.name,
    help: input.help,
    labels: input.labels,
    amount: input.amount,
  });
  totals.set(key, current + input.amount);
}
