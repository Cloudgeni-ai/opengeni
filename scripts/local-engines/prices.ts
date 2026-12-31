// Comparison only. A bare composer-2.5 selector may use a different variant;
// don't infer the rate from a default or from an absent billing receipt.
// https://cursor.com/docs/models (2026-12-31), dollars per million converted to micros.
export function comparisonPrice(engine: string, model: string, verifiedVariant?: string) {
  if (engine === "claude" && model.startsWith("claude-")) return { listPricingModelId: model };
  if (engine === "cursor" && model === "composer-2.5" && verifiedVariant) {
    if (verifiedVariant === "composer-2.5-fast")
      return {
        listPricing: {
          inputMicrosPerMillionTokens: 3_000_000,
          cachedInputMicrosPerMillionTokens: 500_000,
          outputMicrosPerMillionTokens: 15_000_000,
        },
      };
    if (verifiedVariant === "composer-2.5")
      return {
        listPricing: {
          inputMicrosPerMillionTokens: 500_000,
          cachedInputMicrosPerMillionTokens: 200_000,
          outputMicrosPerMillionTokens: 2_500_000,
        },
      };
  }
  return {};
}
