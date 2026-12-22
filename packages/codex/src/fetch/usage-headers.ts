import type { CodexReportedUsage, CodexUsageHeaderSnapshot } from "../request-context";
import { CODEX_FIVE_HOUR_WINDOW_SECONDS, CODEX_WEEKLY_WINDOW_SECONDS } from "../usage-normalize";

/** Parse an integer header value; null when absent or not a finite integer. */
function parseIntHeader(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const n = Number.parseInt(value.trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve a window reset instant from the response headers: prefer the absolute
 * `*-reset-at` (epoch SECONDS → ms, mirroring codex-token-resolver's usage parse),
 * else the relative `*-reset-after-seconds` from now. Absent timing is unknown,
 * not already cleared; the ranker keeps an exhausted window capped under a
 * bounded cooldown until live refresh.
 */
function resolveResetAt(
  headers: Headers,
  atKey: string,
  afterKey: string,
  nowMs: number,
): Date | null {
  const at = parseIntHeader(headers.get(atKey));
  if (at !== null) {
    return new Date(at * 1000);
  }
  const after = parseIntHeader(headers.get(afterKey));
  if (after !== null) {
    return new Date(nowMs + after * 1000);
  }
  return null;
}

/**
 * Only cache response-header usage when BOTH windows have an explicit, known
 * duration. The provider's primary/secondary slots are not stable 5h/weekly
 * labels: a weekly-only account can place its weekly quota in primary. Most
 * responses omit duration headers, in which case the authoritative /wham/usage
 * poll supplies the labeled windows instead. Never clobber a good cache with
 * percentages whose time windows cannot be identified.
 */
export function parseCodexUsageHeaders(headers: Headers): CodexUsageHeaderSnapshot | null {
  const duration = (slot: "primary" | "secondary"): number | null => {
    const raw = headers.get(`x-codex-${slot}-limit-window-seconds`);
    if (raw === null || !/^\d+$/.test(raw.trim())) return null;
    return Number(raw.trim());
  };
  const primarySeconds = duration("primary");
  const secondarySeconds = duration("secondary");
  if (
    !(
      (primarySeconds === CODEX_FIVE_HOUR_WINDOW_SECONDS &&
        secondarySeconds === CODEX_WEEKLY_WINDOW_SECONDS) ||
      (primarySeconds === CODEX_WEEKLY_WINDOW_SECONDS &&
        secondarySeconds === CODEX_FIVE_HOUR_WINDOW_SECONDS)
    )
  ) {
    return null;
  }
  const first = parseIntHeader(headers.get("x-codex-primary-used-percent"));
  const second = parseIntHeader(headers.get("x-codex-secondary-used-percent"));
  if (first === null || second === null) return null; // never write a partial snapshot
  const nowMs = Date.now();
  const primaryResetAt = resolveResetAt(
    headers,
    "x-codex-primary-reset-at",
    "x-codex-primary-reset-after-seconds",
    nowMs,
  );
  const secondaryResetAt = resolveResetAt(
    headers,
    "x-codex-secondary-reset-at",
    "x-codex-secondary-reset-after-seconds",
    nowMs,
  );
  const firstIsFiveHour = primarySeconds === CODEX_FIVE_HOUR_WINDOW_SECONDS;
  return {
    primaryUsedPercent: firstIsFiveHour ? first : second,
    primaryResetAt: firstIsFiveHour ? primaryResetAt : secondaryResetAt,
    secondaryUsedPercent: firstIsFiveHour ? second : first,
    secondaryResetAt: firstIsFiveHour ? secondaryResetAt : primaryResetAt,
    checkedAt: new Date(nowMs),
  };
}

/**
 * Every usage window the response headers report, whether or not a duration
 * identifies it. Unlike `parseCodexUsageHeaders`, which caches only fully
 * identified windows, this serves request-boundary credit admission, which needs
 * only whether a reported window is used up. A weekly-only account reports one
 * identified window, so it never yields a `CodexUsageHeaderSnapshot`.
 */
export function parseCodexReportedUsage(headers: Headers): CodexReportedUsage | null {
  const nowMs = Date.now();
  const windows: CodexReportedUsage["windows"] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const usedPercent = parseIntHeader(headers.get(`x-codex-${slot}-used-percent`));
    if (usedPercent === null) continue;
    windows.push({
      usedPercent,
      resetAt: resolveResetAt(
        headers,
        `x-codex-${slot}-reset-at`,
        `x-codex-${slot}-reset-after-seconds`,
        nowMs,
      ),
    });
  }
  return windows.length ? { windows, checkedAt: new Date(nowMs) } : null;
}
