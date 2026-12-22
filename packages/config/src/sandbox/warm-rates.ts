import { errorMessage } from "@opengeni/contracts/values";

// --- sandbox warm-rate table (P2.1) ---
// Per-backend usd_micros/sec, parsed from sandboxWarmRateMicrosPerSecondJson the
// same way model pricing is. An empty {} (the default) means no warm-cost is
// debited — warm-seconds are still metered for audit, just at rate 0.
export function parseSandboxWarmRateJson(raw: string): Record<string, number> {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(
      `OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON must be valid JSON: ${message}`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON must be a JSON object keyed by backend name",
    );
  }
  const out: Record<string, number> = {};
  for (const [backend, value] of Object.entries(parsed)) {
    if (!backend.trim()) {
      throw new Error(
        "OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON contains an empty backend name",
      );
    }
    const rate = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(rate) || rate < 0) {
      throw new Error(
        `OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON rate for ${backend} must be a non-negative number`,
      );
    }
    out[backend] = rate;
  }
  return out;
}
