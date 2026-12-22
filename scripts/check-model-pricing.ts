#!/usr/bin/env bun
/**
 * Compare hand-maintained debit/list comparison rates against llm-prices.com.
 *
 * Opengeni debit authority stays in `defaultModelPricing`
 * (`packages/config/src/billing/reviewed-pricing.ts`). llm-prices is an external ground-truth
 * canary for Standard short/long-context rates — never a generator or runtime
 * source. New comparison metadata stays separate in reviewedModelListPricing.
 * Fast multipliers, Fireworks, and marginBps are Opengeni-owned and
 * are not asserted here.
 *
 * Usage:
 *   bun run check:model-pricing              # fetch live JSON
 *   bun run check:model-pricing -- --fixture path/to/current-v1.json
 *   bun run check:model-pricing -- --help
 */

import { defaultModelPricing, reviewedModelListPricing, type ModelPricing } from "@opengeni/config";

// The canary may inspect comparison metadata, but never promotes it to debit
// authority or bypasses the runtime list resolver's provider-route validation.
const AUDIT_PRICING = { ...defaultModelPricing, ...reviewedModelListPricing };

const LLM_PRICES_URL = "https://www.llm-prices.com/current-v1.json";

type LlmPriceRow = {
  id: string;
  vendor: string;
  name: string;
  input: number;
  output: number;
  input_cached: number | null;
};

type LlmPricesDocument = {
  updated_at?: string;
  prices: LlmPriceRow[];
};

/** Product models we expect llm-prices to cover, with optional long-context twin. */
const AUDIT_MODELS: Array<{
  productId: keyof typeof defaultModelPricing;
  shortId: string;
  longId?: string;
  longMinimumInputTokens?: number;
}> = [
  {
    productId: "gpt-6.3-astra",
    shortId: "gpt-6.3-astra",
    longId: "gpt-6.3-astra-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-6.2-astra",
    shortId: "gpt-6.2-astra",
    longId: "gpt-6.2-astra-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-6.2-sol",
    shortId: "gpt-6.2-sol",
    longId: "gpt-6.2-sol-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-6.1-sol",
    shortId: "gpt-6.1-sol",
    longId: "gpt-6.1-sol-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-6.1-terra",
    shortId: "gpt-6.1-terra",
    longId: "gpt-6.1-terra-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-6-luna",
    shortId: "gpt-6-luna",
    longId: "gpt-6-luna-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-6-sol",
    shortId: "gpt-6-sol",
    longId: "gpt-6-sol-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-5.6-sol",
    shortId: "gpt-5.6-sol",
    longId: "gpt-5.6-sol-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-5.6-terra",
    shortId: "gpt-5.6-terra",
    longId: "gpt-5.6-terra-272k",
    longMinimumInputTokens: 272_001,
  },
  {
    productId: "gpt-5.6-luna",
    shortId: "gpt-5.6-luna",
    longId: "gpt-5.6-luna-272k",
    longMinimumInputTokens: 272_001,
  },
];

const NON_LLM_PRICES_MODELS = [
  {
    id: "accounts/fireworks/models/glm-5p2",
    reason: "Opengeni-only; not in llm-prices",
  },
  {
    id: "deepseek-v4-flash-0731",
    reason: "reviewed Gateway routes; exact-cost billing and conservative fallback are tested",
  },
  {
    id: "kimi-k3",
    reason: "reviewed Gateway routes; exact-cost billing and conservative fallback are tested",
  },
] as const;

function usdToMicros(usd: number): number {
  return Math.round(usd * 1_000_000);
}

function pricingLabel(pricing: ModelPricing): string {
  const cached = pricing.cachedInputMicrosPerMillionTokens;
  return [
    `in=${pricing.inputMicrosPerMillionTokens}`,
    cached === undefined ? "cache=—" : `cache=${cached}`,
    `out=${pricing.outputMicrosPerMillionTokens}`,
  ].join(" ");
}

function rowToPricing(row: LlmPriceRow): ModelPricing {
  return {
    inputMicrosPerMillionTokens: usdToMicros(row.input),
    ...(row.input_cached === null
      ? {}
      : { cachedInputMicrosPerMillionTokens: usdToMicros(row.input_cached) }),
    outputMicrosPerMillionTokens: usdToMicros(row.output),
  };
}

function comparePricing(label: string, ours: ModelPricing, theirs: ModelPricing): string[] {
  const errors: string[] = [];
  if (ours.inputMicrosPerMillionTokens !== theirs.inputMicrosPerMillionTokens) {
    errors.push(
      `${label} input: Opengeni ${ours.inputMicrosPerMillionTokens} vs llm-prices ${theirs.inputMicrosPerMillionTokens}`,
    );
  }
  if (ours.outputMicrosPerMillionTokens !== theirs.outputMicrosPerMillionTokens) {
    errors.push(
      `${label} output: Opengeni ${ours.outputMicrosPerMillionTokens} vs llm-prices ${theirs.outputMicrosPerMillionTokens}`,
    );
  }
  const ourCache = ours.cachedInputMicrosPerMillionTokens;
  const theirCache = theirs.cachedInputMicrosPerMillionTokens;
  if (theirCache !== undefined && ourCache !== theirCache) {
    errors.push(`${label} cached: Opengeni ${ourCache ?? "—"} vs llm-prices ${theirCache}`);
  }
  return errors;
}

export function auditModelPricingAgainstLlmPrices(doc: LlmPricesDocument): {
  ok: boolean;
  lines: string[];
  errors: string[];
} {
  const byId = new Map(doc.prices.map((row) => [row.id, row]));
  const lines: string[] = [];
  const errors: string[] = [];

  if (doc.updated_at) {
    lines.push(`llm-prices updated_at: ${doc.updated_at}`);
  }

  for (const entry of AUDIT_MODELS) {
    const schedule = AUDIT_PRICING[entry.productId];
    if (!schedule) {
      errors.push(`missing Opengeni schedule for ${entry.productId}`);
      continue;
    }

    const shortRow = byId.get(entry.shortId);
    if (!shortRow) {
      errors.push(`llm-prices missing short-context row ${entry.shortId}`);
    } else {
      const mismatches = comparePricing(entry.productId, schedule.default, rowToPricing(shortRow));
      if (mismatches.length === 0) {
        lines.push(`ok  ${entry.productId}  ${pricingLabel(schedule.default)}`);
      } else {
        errors.push(...mismatches);
      }
    }

    if (entry.longId && entry.longMinimumInputTokens !== undefined) {
      const longRow = byId.get(entry.longId);
      const tier = (schedule.inputTokenTiers ?? []).find(
        (candidate) => candidate.minimumInputTokens === entry.longMinimumInputTokens,
      );
      if (!longRow) {
        errors.push(`llm-prices missing long-context row ${entry.longId}`);
      } else if (!tier) {
        errors.push(
          `Opengeni missing long-context tier ${entry.longMinimumInputTokens} for ${entry.productId}`,
        );
      } else {
        const mismatches = comparePricing(
          `${entry.productId}>${entry.longMinimumInputTokens}`,
          tier.pricing,
          rowToPricing(longRow),
        );
        if (mismatches.length === 0) {
          lines.push(
            `ok  ${entry.productId} long@${entry.longMinimumInputTokens}  ${pricingLabel(tier.pricing)}`,
          );
        } else {
          errors.push(...mismatches);
        }
      }
    }
  }

  for (const entry of NON_LLM_PRICES_MODELS) {
    lines.push(`skip ${entry.id} (${entry.reason})`);
  }

  lines.push("note Fast/priority multipliers and marginBps are Opengeni-owned — not audited here");

  return { ok: errors.length === 0, lines, errors };
}

async function loadDocument(argv: string[]): Promise<LlmPricesDocument> {
  const fixtureIdx = argv.indexOf("--fixture");
  if (fixtureIdx >= 0) {
    const path = argv[fixtureIdx + 1];
    if (!path) {
      throw new Error("--fixture requires a path");
    }
    return (await Bun.file(path).json()) as LlmPricesDocument;
  }
  const response = await fetch(LLM_PRICES_URL);
  if (!response.ok) {
    throw new Error(`failed to fetch ${LLM_PRICES_URL}: HTTP ${response.status}`);
  }
  return (await response.json()) as LlmPricesDocument;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Compare Opengeni defaultModelPricing to llm-prices.com

Usage:
  bun run check:model-pricing
  bun run check:model-pricing -- --fixture <path>

Authority: packages/config/src/billing/reviewed-pricing.ts defaultModelPricing
Ground truth canary: ${LLM_PRICES_URL}
Docs: docs/model-providers.md § Price audit`);
    return;
  }

  const doc = await loadDocument(argv);
  const result = auditModelPricingAgainstLlmPrices(doc);
  for (const line of result.lines) {
    console.log(line);
  }
  if (!result.ok) {
    console.error("\nDrift vs llm-prices (update defaultModelPricing after verifying OpenAI):");
    for (const error of result.errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }
  console.log("\nAll audited Opengeni list prices match llm-prices.");
}

if (import.meta.main) {
  await main();
}
