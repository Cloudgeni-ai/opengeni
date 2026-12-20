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
 * reset of the bucket it hit. Only buckets at or near their limit with a reset
 * still ahead can explain it. A bucket the reading already showed spent did;
 * when several were spent, the account serves again only once the last of
 * them resets. Otherwise the reading predates the requests that used the rest
 * and cannot tell which near-limit bucket ran out, so the earliest reset ends
 * the wait: waking too early costs one refused request, whose turn reads the
 * summary again, while waking too late can hold the account until a weekly
 * reset days away that no later reading shortens. Null when no bucket was
 * near its limit: the refusal is then not explained by these limits, and the
 * shared fallback hold applies.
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
  const spent = near.filter((window) => window.usedPercent >= 100);
  return spent.length
    ? Math.max(...spent.map((window) => window.resetsAt))
    : Math.min(...near.map((window) => window.resetsAt));
}

/** Google's `google.rpc.ErrorInfo` reason for a spent usage limit. */
const QUOTA_EXHAUSTED_REASON = "QUOTA_EXHAUSTED";

/**
 * Whether a 429 body leaves the refusal to the account's usage limits. Google
 * answers several conditions with 429 and names them in `ErrorInfo.reason`:
 * a spent limit (`QUOTA_EXHAUSTED`), but also a busy model
 * (`MODEL_CAPACITY_EXHAUSTED`) and per-minute pacing (`RATE_LIMIT_EXCEEDED`),
 * which a quota summary cannot explain however full a bucket is. False when
 * the body names any other reason or says no capacity is available; true for
 * `QUOTA_EXHAUSTED` and for a body that names no reason (empty, unreadable or
 * truncated), where the summary stays the only evidence.
 */
export function antigravityRefusalMayBeQuota(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return true;
  }
  const reasons: string[] = [];
  let capacity = false;
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    const error = record(record(item)?.error);
    if (!error) continue;
    if (typeof error.message === "string" && /\bno capacity available\b/i.test(error.message))
      capacity = true;
    for (const detail of Array.isArray(error.details) ? error.details : []) {
      const info = record(detail);
      if (
        typeof info?.["@type"] === "string" &&
        info["@type"].endsWith("google.rpc.ErrorInfo") &&
        typeof info.reason === "string" &&
        info.reason
      )
        reasons.push(info.reason);
    }
  }
  if (capacity) return false;
  return reasons.every((reason) => reason === QUOTA_EXHAUSTED_REASON);
}
