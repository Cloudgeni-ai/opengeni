// Comparison only. The Cursor engine always asks for the standard variant.
// https://cursor.com/docs/models (2026-12-31), dollars per million converted to micros.
export function comparisonPrice(engine: string, model: string) {
  if (engine === "claude" && model.startsWith("claude-")) return { listPricingModelId: model };
  if (engine === "cursor" && model === "composer-2.5")
    return {
      listPricing: {
        inputMicrosPerMillionTokens: 500_000,
        cachedInputMicrosPerMillionTokens: 200_000,
        outputMicrosPerMillionTokens: 2_500_000,
      },
    };
  return {};
}
