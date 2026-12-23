/**
 * Per-call prompt-cache diagnostics.
 *
 * A provider reads its prompt cache only for the longest byte-identical
 * request prefix it has seen recently. When a call reads much less than the
 * previous call in the same session, these diagnostics say which part of the
 * request changed (tools, system prompt or history), whether the provider
 * dropped signed thinking blocks, or whether time or the serving account
 * explain it. The worker records the observation; the usage fact stores it
 * with the warm-miss classification so production can alert per class.
 *
 * Fingerprints are truncated SHA-256 digests of the wire request. They never
 * contain request text.
 */

/** Hex digest prefix length kept for each fingerprint component. */
export const PROMPT_CACHE_DIGEST_HEX_LENGTH = 16;
const DIGEST = /^[0-9a-f]{16}$/;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const MAX_CHECKPOINTS = 48;
const MAX_DROP_REASONS = 8;

/**
 * Fingerprint of one provider request, as sent on the wire. `history` holds
 * chained digests of the first `n` history items at n = 1, 2, 4, 8, ... and at
 * the full item count, so two requests can be compared at every shared
 * checkpoint without storing per-item digests.
 */
export type PromptCacheRequestFingerprint = {
  v: 1;
  /** Tool definitions, cache markers removed. */
  tools: string;
  /** System prompt, excluding per-request billing metadata and cache markers. */
  system: string;
  /** Number of history units: message content blocks, or Responses input items. */
  items: number;
  history: Array<[number, string]>;
  /**
   * The latest compaction summary in the history (the summary text or the
   * provider's compaction item), when there is one. A summary that appears or
   * changes means the history was compacted since the other request.
   */
  summary?: string;
};

/** What the worker observed about one model call. */
export type PromptCacheObservation = {
  /** Signed thinking blocks the provider dropped before inference, by reason. */
  thinkingBlocksDropped?: Record<string, number>;
  request?: PromptCacheRequestFingerprint;
  /** The deployment revision of the worker that built the request. */
  release?: string;
};

export const PROMPT_CACHE_WARM_MISS_CLASSES = [
  /**
   * Long enough since the previous call that the cache may have expired, so
   * nothing the request changed can be blamed for the miss.
   */
  "idle_gap",
  /** The history was replaced (compaction or truncation); a miss is expected. */
  "context_replaced",
  /**
   * Another connection served the previous call. Its cache is out of reach
   * whatever the request holds, so the request's own changes are not blamed.
   */
  "account_changed",
  "tools_changed",
  "system_changed",
  /**
   * The tools or system prompt changed between two deployments: a release
   * that edits model-facing text costs each live session one cold prefix.
   * A call from a build that recorded no release counts as another
   * deployment. The same change within one deployment is tools_changed or
   * system_changed.
   */
  "release_changed",
  /** An item the previous request already sent changed. */
  "history_rewritten",
  /**
   * The prefix was identical but the provider dropped signed thinking it did
   * not drop for the previous call. Blocks dropped the same way on every call
   * leave the effective prompt unchanged and do not explain a miss.
   */
  "thinking_dropped",
  /**
   * A request fingerprint is missing on either call, so a changed prefix
   * cannot be ruled out. A share of these means the diagnostics are blind.
   */
  "unobserved",
  /**
   * Both requests were fingerprinted and the prefix was identical, but the
   * provider served no more than the session's first call read: the prefix
   * this session shares with other requests (tools, system prompt and any
   * common leading items). The request reached a cache that held the shared
   * prefix but not this session's own history, as when many sessions share
   * one cache-routing key and the provider spreads them over its cache.
   */
  "shared_prefix_only",
  /**
   * Both requests were fingerprinted, the prefix was identical and nothing
   * else explains the miss (provider eviction or routing).
   */
  "unexplained",
] as const;
export type PromptCacheWarmMissClass = (typeof PROMPT_CACHE_WARM_MISS_CLASSES)[number];

export type PromptCacheWarmMiss = {
  class: PromptCacheWarmMissClass;
  /** Tokens a warm cache should have served: the shorter of the two prompts. */
  expectedCachedTokens: number;
  previousSourceKey: string;
  gapMs: number;
  /** For history_rewritten: the first checkpoint whose items differ. */
  divergedWithinItems?: number;
  /** For shared_prefix_only: the cached tokens the session's first call read. */
  sharedPrefixTokens?: number;
};

export type PromptCacheDiagnostics = PromptCacheObservation & {
  warmMiss?: PromptCacheWarmMiss;
};

/** One recorded call, as the classifier needs it. */
export type PromptCacheCallSample = {
  sourceKey: string;
  /** Whole prompt including cached tokens. */
  inputTokens: number | null;
  cachedTokens: number | null;
  connectionId: string | null;
  occurredAt: Date;
  observation: PromptCacheObservation | null;
};

/** What the session's earlier calls of the same model say about its cache. */
export type PromptCacheSessionBaseline = {
  /**
   * Cached tokens the session's first call of this model read. Nothing of
   * the session had been sent before it, so whatever it read was written by
   * other requests: the prefix the session shares with them.
   */
  firstCallCachedTokens: number | null;
};

/**
 * Calls further apart than this may have lost the cache to its TTL: the
 * 5-minute lifetime Opengeni requests by default and OpenAI's in-memory
 * retention. A deployment that opts Claude into the 1-hour TTL reports a
 * prefix change after a longer pause as idle_gap, never as a false defect.
 */
export const PROMPT_CACHE_IDLE_GAP_MS = 5 * 60_000;
/** A prompt this much smaller (in tokens or items) than the previous one had its history replaced. */
const CONTEXT_REPLACED_RATIO = 0.6;

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseFingerprint(value: unknown): PromptCacheRequestFingerprint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (typeof record.tools !== "string" || !DIGEST.test(record.tools)) return null;
  if (typeof record.system !== "string" || !DIGEST.test(record.system)) return null;
  if (!nonNegativeInteger(record.items)) return null;
  if (!Array.isArray(record.history) || record.history.length > MAX_CHECKPOINTS) return null;
  const history: Array<[number, string]> = [];
  let previous = 0;
  for (const entry of record.history) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [count, digest] = entry as [unknown, unknown];
    if (!nonNegativeInteger(count) || count <= previous || count > record.items) return null;
    if (typeof digest !== "string" || !DIGEST.test(digest)) return null;
    history.push([count, digest]);
    previous = count;
  }
  return {
    v: 1,
    tools: record.tools,
    system: record.system,
    items: record.items,
    history,
    ...(typeof record.summary === "string" && DIGEST.test(record.summary)
      ? { summary: record.summary }
      : {}),
  };
}

function parseDropCounts(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_DROP_REASONS) return null;
  const counts: Record<string, number> = {};
  for (const [reason, count] of entries) {
    if (!REASON.test(reason) || !nonNegativeInteger(count) || count === 0) return null;
    counts[reason] = count;
  }
  return counts;
}

/** Validate an observation from an untrusted boundary; invalid parts are dropped. */
export function parsePromptCacheObservation(value: unknown): PromptCacheObservation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const request = record.request === undefined ? null : parseFingerprint(record.request);
  const dropped =
    record.thinkingBlocksDropped === undefined
      ? null
      : parseDropCounts(record.thinkingBlocksDropped);
  if (!request && !dropped) return null;
  const release =
    request && typeof record.release === "string" && RELEASE.test(record.release)
      ? record.release
      : null;
  return {
    ...(dropped ? { thinkingBlocksDropped: dropped } : {}),
    ...(request ? { request } : {}),
    ...(release ? { release } : {}),
  };
}

/** Total signed thinking blocks the provider dropped for this call. */
export function promptCacheThinkingBlocksDropped(observation: PromptCacheObservation | null) {
  return Object.values(observation?.thinkingBlocksDropped ?? {}).reduce((a, b) => a + b, 0);
}

/**
 * Signed thinking blocks the provider dropped for the current call beyond what
 * it dropped for the previous one, summed over reasons. A long conversation can
 * drop the same old blocks on every call; that steady drop changes nothing
 * between the two requests, so only the increase can explain a cache miss.
 */
export function promptCacheThinkingBlocksNewlyDropped(
  previous: PromptCacheObservation | null,
  current: PromptCacheObservation | null,
) {
  const before = previous?.thinkingBlocksDropped ?? {};
  let added = 0;
  for (const [reason, count] of Object.entries(current?.thinkingBlocksDropped ?? {}))
    added += Math.max(0, count - (before[reason] ?? 0));
  return added;
}

/**
 * The first history checkpoint, up to the shorter request, whose digests
 * differ; null when every shared checkpoint matches.
 */
export function firstDivergentHistoryCheckpoint(
  previous: PromptCacheRequestFingerprint,
  current: PromptCacheRequestFingerprint,
): number | null {
  const shared = Math.min(previous.items, current.items);
  const currentDigests = new Map(current.history);
  for (const [count, digest] of previous.history) {
    if (count > shared) break;
    const other = currentDigests.get(count);
    if (other !== undefined && other !== digest) return count;
  }
  return null;
}

/**
 * Classify a call that read much less prompt cache than the previous call of
 * the same model in the same session made warm. Returns null when there is no
 * baseline or the call read what a warm cache should serve.
 *
 * Time is checked first: past the cache lifetime the prefix would have expired
 * anyway, so nothing the request changed cost the miss. The serving account
 * comes before the request's own changes for the same reason: another account
 * never holds the previous call's cache, and moving to it can itself change the
 * request (it cannot read what the previous account signed). Then causes the
 * request proves (tools, system, history) win over effects (newly dropped
 * thinking).
 *
 * An otherwise unexplained miss that read part of the prompt, but no more
 * than the session's first call read, stopped at the prefix the session
 * shares with other requests: shared_prefix_only.
 */
export function classifyPromptCacheWarmMiss(
  previous: PromptCacheCallSample | null,
  current: PromptCacheCallSample,
  baseline: PromptCacheSessionBaseline | null = null,
): PromptCacheWarmMiss | null {
  if (!previous || previous.inputTokens === null || current.inputTokens === null) return null;
  const expected = Math.min(previous.inputTokens, current.inputTokens);
  const tolerance = Math.max(2048, Math.ceil(expected * 0.05));
  if ((current.cachedTokens ?? 0) + tolerance >= expected) return null;
  const base = {
    expectedCachedTokens: expected,
    previousSourceKey: previous.sourceKey,
    gapMs: Math.max(0, current.occurredAt.getTime() - previous.occurredAt.getTime()),
  };
  if (base.gapMs > PROMPT_CACHE_IDLE_GAP_MS) return { class: "idle_gap", ...base };
  const before = previous.observation?.request;
  const after = current.observation?.request;
  // Compaction keeps the tools, the system prompt and a summary, so a large
  // fixed prefix can keep the prompt above the token ratio; the request's item
  // count still falls sharply, and its first item changes: a compacted history
  // starts anew, while every in-place change keeps the first item. The previous
  // call may also be the compaction request itself, which is shorter than the
  // history built from it. A system change that compaction brings with it (on
  // Claude, leading system items of the new history join the system prompt)
  // costs nothing beyond the history it replaced. A compaction that keeps the
  // first items (context the session restores ahead of the summary) and much
  // of their length still shows as a summary that appeared or changed.
  if (
    current.inputTokens < previous.inputTokens * CONTEXT_REPLACED_RATIO ||
    (before &&
      after &&
      (after.items < before.items * CONTEXT_REPLACED_RATIO ||
        firstDivergentHistoryCheckpoint(before, after) === 1 ||
        (after.summary !== undefined && after.summary !== before.summary)))
  )
    return { class: "context_replaced", ...base };
  if (
    previous.connectionId !== null &&
    current.connectionId !== null &&
    previous.connectionId !== current.connectionId
  )
    return { class: "account_changed", ...base };
  if (before && after) {
    // Every build that fingerprints a request also records its release, so a
    // release on only one side means the other call came from an older build:
    // a deployment boundary. Neither side recording one proves nothing.
    const released = previous.observation?.release !== current.observation?.release;
    if (before.tools !== after.tools)
      return { class: released ? "release_changed" : "tools_changed", ...base };
    if (before.system !== after.system)
      return { class: released ? "release_changed" : "system_changed", ...base };
    const diverged = firstDivergentHistoryCheckpoint(before, after);
    if (diverged !== null)
      return { class: "history_rewritten", ...base, divergedWithinItems: diverged };
  }
  if (promptCacheThinkingBlocksNewlyDropped(previous.observation, current.observation) > 0)
    return { class: "thinking_dropped", ...base };
  if (!before || !after) return { class: "unobserved", ...base };
  const cached = current.cachedTokens ?? 0;
  const shared = baseline?.firstCallCachedTokens ?? 0;
  if (cached > 0 && shared > 0 && cached <= shared)
    return { class: "shared_prefix_only", ...base, sharedPrefixTokens: shared };
  return { class: "unexplained", ...base };
}
