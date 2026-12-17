/**
 * The Gemini limits in the account's quota summary (`retrieveUserQuotaSummary`,
 * the read the CLI makes before each turn and for its `usage` command): a
 * five-hour and a weekly bucket, each with the share left and its reset. Other
 * groups (the plan's Claude and GPT models) are not Opengeni's.
 */
export type AntigravityQuotaWindow = {
  /** The shared usage-window ids: `five_hour` and `seven_day`. */
  id: "five_hour" | "seven_day";
  /**
   * Share used, 0–100; null when the bucket gives no share left. An unused
   * bucket reports a share of 1 and no reset.
   */
  usedPercent: number | null;
  /** Epoch milliseconds; null when the bucket gives no reset. */
  resetsAt: number | null;
};

const GEMINI_BUCKETS: Readonly<Record<string, AntigravityQuotaWindow["id"]>> = {
  "gemini-5h": "five_hour",
  "gemini-weekly": "seven_day",
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The Gemini windows of a quota summary, five-hour first; null when it has none. */
export function antigravityGeminiQuota(summary: unknown): AntigravityQuotaWindow[] | null {
  const groups = record(summary)?.groups;
  if (!Array.isArray(groups)) return null;
  const windows = new Map<AntigravityQuotaWindow["id"], AntigravityQuotaWindow>();
  for (const group of groups) {
    const buckets = record(group)?.buckets;
    if (!Array.isArray(buckets)) continue;
    for (const raw of buckets) {
      const bucket = record(raw);
      const id = typeof bucket?.bucketId === "string" ? GEMINI_BUCKETS[bucket.bucketId] : undefined;
      if (!bucket || !id || windows.has(id)) continue;
      const remaining = bucket.remainingFraction;
      const reset = typeof bucket.resetTime === "string" ? Date.parse(bucket.resetTime) : NaN;
      windows.set(id, {
        id,
        usedPercent:
          typeof remaining === "number" && Number.isFinite(remaining)
            ? // Hundredths of a percent: enough for a meter, without float noise.
              Math.min(100, Math.max(0, Math.round((1 - remaining) * 10_000) / 100))
            : null,
        resetsAt: Number.isFinite(reset) ? reset : null,
      });
    }
  }
  const ordered = (["five_hour", "seven_day"] as const).flatMap((id) => windows.get(id) ?? []);
  return ordered.length ? ordered : null;
}
