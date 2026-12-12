import type { CodexUsagePayload } from "@opengeni/codex";
import type { CodexRateLimitResetCreditsAccountResult } from "@opengeni/db";

/** Provider reads for one overview account. */
export type CodexOverviewSources = {
  usage(connectionId: string): Promise<CodexUsagePayload>;
  details(connectionId: string): Promise<CodexRateLimitResetCreditsAccountResult>;
};

/** One account's live usage and reset detail, each settled on its own. */
export type CodexOverviewLive = {
  usage: PromiseSettledResult<CodexUsagePayload>;
  details: PromiseSettledResult<CodexRateLimitResetCreditsAccountResult>;
};

const inFlight = new WeakMap<object, Map<string, Promise<CodexOverviewLive>>>();

/**
 * One account's live provider reads. Usage and reset detail run side by side
 * and settle independently; nothing is shared or queued across accounts, so a
 * slow account never delays another.
 */
export async function readCodexOverviewLive(
  sources: CodexOverviewSources,
  connectionId: string,
): Promise<CodexOverviewLive> {
  const [usage, details] = await Promise.allSettled([
    sources.usage(connectionId),
    sources.details(connectionId),
  ]);
  return { usage, details };
}

/**
 * Joins a live read of the same account for the same caller that is already
 * running in this API instance instead of starting another (a page prefetch
 * and its detail, or several tabs). The key names the caller's authority
 * scope, subject and account: a result only ever reaches a caller whose own
 * scope produced it. Nothing is kept after the read settles, so a later
 * request (an explicit refresh, a reload after a redemption) always reads
 * the provider again.
 */
export function joinCodexOverviewRead(
  owner: object,
  key: string,
  read: () => Promise<CodexOverviewLive>,
): Promise<CodexOverviewLive> {
  let reads = inFlight.get(owner);
  if (!reads) {
    reads = new Map();
    inFlight.set(owner, reads);
  }
  const scope = reads;
  const running = scope.get(key);
  if (running) return running;
  const started = read().finally(() => {
    if (scope.get(key) === started) scope.delete(key);
  });
  scope.set(key, started);
  return started;
}
