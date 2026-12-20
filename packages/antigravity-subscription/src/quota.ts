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

/** Share used from which a Gemini bucket counts as near its limit. */
export const ANTIGRAVITY_QUOTA_NEAR_LIMIT_PERCENT = 90;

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

/**
 * When a usage-limit refusal that names no retry time can end, from the Gemini
 * windows of the quota summary the same turn read before its requests: the
 * reset of the bucket it most likely hit. That is the most used bucket at or
 * near its limit with a reset still ahead, the later reset when several are
 * equally used (two spent buckets serve again only once both reset). Null when
 * no bucket was near its limit: the refusal is then not explained by these
 * limits, and the shared fallback hold applies.
 */
export function antigravityQuotaRefusalReset(
  windows: readonly AntigravityQuotaWindow[] | null,
  now: number,
): number | null {
  const near = (windows ?? []).filter(
    (window): window is AntigravityQuotaWindow & { usedPercent: number; resetsAt: number } =>
      window.usedPercent !== null &&
      window.usedPercent >= ANTIGRAVITY_QUOTA_NEAR_LIMIT_PERCENT &&
      window.resetsAt !== null &&
      window.resetsAt > now,
  );
  if (!near.length) return null;
  const most = Math.max(...near.map((window) => window.usedPercent));
  return Math.max(
    ...near.filter((window) => window.usedPercent === most).map((window) => window.resetsAt),
  );
}
