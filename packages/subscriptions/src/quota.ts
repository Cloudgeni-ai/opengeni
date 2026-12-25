import type {
  ModelId,
  QuotaBlockClaim,
  QuotaProviderDetail,
  SubscriptionConnection,
  SubscriptionQuota,
} from "./types";

/**
 * What the shared quota model says about a connection's capacity now
 * (design 2.2). `unknown` is never treated as available or exhausted
 * (SUB-ELIG-06): it participates in ordinary rotation without a ranking penalty (D-14).
 */
export type QuotaCapacity =
  | { kind: "available" }
  | { kind: "unknown" }
  /** `resetsAt` is null when the provider did not say when it resets. */
  | { kind: "exhausted"; resetsAt: number | null };

const UNKNOWN: QuotaCapacity = Object.freeze({ kind: "unknown" });
const AVAILABLE: QuotaCapacity = Object.freeze({ kind: "available" });

/**
 * Capacity of a quota observation at `now`.
 *
 * - An exhaustion deadline (`exhaustedUntil`) in the future is authoritative.
 * - A quota exhaustion whose deadline has passed is an observed reset, so it
 *   counts as known capacity; a passed rate-limit deadline says nothing about
 *   quota.
 * - A window reported exhausted stays exhausted until its reset; an exhausted
 *   window whose reset has passed counts as reset (known capacity).
 * - With nothing exhausted, any window with a known status is known capacity.
 * - No observation, only windows of unknown status, or an observation older
 *   than `staleAfterMs` (or undated, when a bound is given), is unknown.
 */
export function quotaCapacity(
  quota: SubscriptionQuota | null,
  now: number,
  staleAfterMs?: number,
): QuotaCapacity {
  if (!quota) return UNKNOWN;
  // A stale or undated observation no longer says the account has capacity
  // (SUB-ELIG-06); observed exhaustion still stands until its reset.
  const stale =
    staleAfterMs !== undefined &&
    (quota.observedAt === null || now - quota.observedAt > staleAfterMs);
  let exhausted = false;
  let resetsAt: number | null = null;
  let resetUnknown = false;
  const extend = (at: number | null) => {
    exhausted = true;
    if (at === null) resetUnknown = true;
    else resetsAt = resetsAt === null ? at : Math.max(resetsAt, at);
  };
  let known = false;
  if (quota.exhaustedUntil !== null) {
    if (quota.exhaustedUntil > now) extend(quota.exhaustedUntil);
    else if (quota.exhaustedKind === "quota" && !stale) known = true;
  }
  for (const window of quota.windows) {
    if (window.status === "exhausted") {
      if (window.resetsAt === null || window.resetsAt > now) extend(window.resetsAt);
      else if (!stale) known = true;
    } else if (window.status !== "unknown" && !stale) {
      known = true;
    }
  }
  if (exhausted) return { kind: "exhausted", resetsAt: resetUnknown ? null : resetsAt };
  return known ? AVAILABLE : UNKNOWN;
}

/** End of a model-specific cooldown that is still running, else null. */
export function modelCooldownUntil(
  quota: SubscriptionQuota | null,
  modelId: ModelId,
  now: number,
): number | null {
  const until = quota?.modelCooldowns[modelId];
  return until !== undefined && until > now ? until : null;
}

/** One stored block a usage reading may end: a model cooldown, or (model null) the exhaustion deadline. */
export type SubscriptionQuotaBlock = {
  modelId: ModelId | null;
  until: number;
  /** Its claim, only while it still explains this exact deadline. */
  claim: QuotaBlockClaim | null;
};

/**
 * The claim of a stored block (a model's cooldown, or with `modelId` null
 * the exhaustion deadline), only while it is tied to the block's current
 * deadline; null otherwise (fail closed).
 */
export function quotaBlockClaim(
  quota: Pick<
    SubscriptionQuota,
    "modelCooldowns" | "modelCooldownClaims" | "exhaustedUntil" | "exhaustedClaim"
  >,
  modelId: ModelId | null,
): QuotaBlockClaim | null {
  const until = modelId === null ? quota.exhaustedUntil : quota.modelCooldowns[modelId];
  const claim = modelId === null ? quota.exhaustedClaim : quota.modelCooldownClaims?.[modelId];
  return until !== null &&
    until !== undefined &&
    claim !== null &&
    claim !== undefined &&
    claim.until === until &&
    claim.windowIds.length > 0
    ? claim
    : null;
}

/** The quota document a store writes: claims only while they explain a block. */
export type StoredQuotaDocument = Pick<
  SubscriptionQuota,
  | "windows"
  | "modelCooldowns"
  | "modelCooldownCauses"
  | "modelCooldownClaims"
  | "exhaustedUntil"
  | "exhaustedKind"
  | "exhaustedClaim"
  | "source"
  | "constrainedUntil"
  | "providerDetails"
>;

/** The stored document of one quota (a claim that no longer explains its block is dropped). */
export function storedQuotaDocument(quota: SubscriptionQuota): StoredQuotaDocument {
  const modelCooldownClaims: Record<string, QuotaBlockClaim> = {};
  for (const modelId of Object.keys(quota.modelCooldowns)) {
    const claim = quotaBlockClaim(quota, modelId);
    if (claim) modelCooldownClaims[modelId] = claim;
  }
  const exhaustedClaim = quotaBlockClaim(quota, null);
  const modelCooldownCauses = Object.fromEntries(
    Object.entries(quota.modelCooldownCauses ?? {}).filter(
      ([modelId, evidence]) => evidence.until === quota.modelCooldowns[modelId],
    ),
  );
  return {
    windows: quota.windows,
    modelCooldowns: quota.modelCooldowns,
    ...(Object.keys(modelCooldownCauses).length > 0 ? { modelCooldownCauses } : {}),
    ...(Object.keys(modelCooldownClaims).length > 0 ? { modelCooldownClaims } : {}),
    exhaustedUntil: quota.exhaustedUntil,
    exhaustedKind: quota.exhaustedKind,
    ...(exhaustedClaim ? { exhaustedClaim } : {}),
    source: quota.source,
    ...(quota.constrainedUntil != null ? { constrainedUntil: quota.constrainedUntil } : {}),
    ...(quota.providerDetails && Object.keys(quota.providerDetails).length > 0
      ? { providerDetails: quota.providerDetails }
      : {}),
  };
}

/**
 * Provider detail parts merged one by one: the newer of each part wins, and
 * a part only one side carries is kept (a model response's headers never
 * erase the reset grants a usage read stored).
 */
export function mergeQuotaProviderDetails(
  current: SubscriptionQuota["providerDetails"],
  incoming: SubscriptionQuota["providerDetails"],
): Record<string, QuotaProviderDetail> | undefined {
  const merged: Record<string, QuotaProviderDetail> = { ...current };
  for (const [key, part] of Object.entries(incoming ?? {})) {
    const previous = merged[key];
    if (!previous || previous.observedAt <= part.observedAt) merged[key] = part;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * The claim of a block merged from several observations at `until`: every
 * source whose own block has that exact deadline must carry a claim tied to
 * it (their window ids are joined); otherwise none (an unexplained limit
 * with the same deadline keeps the block).
 */
function mergedClaim(
  until: number,
  sources: readonly { until: number | null | undefined; claim: QuotaBlockClaim | null }[],
): QuotaBlockClaim | null {
  const deciding = sources.filter((source) => source.until === until);
  if (deciding.length === 0 || deciding.some((source) => source.claim === null)) return null;
  const claims = deciding.map((source) => source.claim!);
  return {
    until,
    observedAt: Math.max(...claims.map((claim) => claim.observedAt)),
    windowIds: [...new Set(claims.flatMap((claim) => claim.windowIds))],
  };
}

/**
 * A quota observation applies only to the credential generation it was made
 * with, so a refusal seen before a refresh cannot quarantine the renewed
 * credential (design 2.2).
 */
export function quotaObservationApplies(
  connection: Pick<SubscriptionConnection, "refreshGeneration">,
  observation: Pick<SubscriptionQuota, "observedRefreshGeneration">,
): boolean {
  return observation.observedRefreshGeneration === connection.refreshGeneration;
}

/**
 * The stored quota once the provider has confirmed, at `resetAt`, that it
 * reset the connection's rate limits (a redeemed reset credit). Every window
 * reading and the stored exhaustion deadline were observed before the reset,
 * so none of them describes the account any more: each window keeps its id
 * with unknown usage and reset until a later reading reports it, and the
 * deadline and its claim are dropped. A stale window that still said
 * "exhausted until next week" would otherwise keep every waiter parked until
 * that date. Model cooldowns are not rate-limit windows and stand. The
 * observation time moves to `resetAt`, so a usage reading fetched before the
 * reset can no longer replace this state with pre-reset windows. Returns the
 * same object when nothing it records is invalidated.
 */
export function quotaAfterRateLimitReset(
  quota: SubscriptionQuota,
  resetAt: number,
): SubscriptionQuota {
  const invalidates =
    quota.exhaustedUntil !== null ||
    quota.exhaustedKind !== null ||
    quota.windows.some(
      (window) =>
        window.status !== "unknown" || window.usedPercent !== null || window.resetsAt !== null,
    );
  if (!invalidates) return quota;
  const next: SubscriptionQuota = {
    ...quota,
    windows: quota.windows.map((window) => ({
      id: window.id,
      usedPercent: null,
      resetsAt: null,
      status: "unknown" as const,
    })),
    exhaustedUntil: null,
    exhaustedKind: null,
    observedAt: Math.max(quota.observedAt ?? resetAt, resetAt),
  };
  delete next.exhaustedClaim;
  return next;
}

/** The provider detail that says when the provider last cleared some of the limits. */
const LIMITS_CLEARED_DETAIL = "limitsCleared";

/** Limits the provider confirmed as cleared, and when. */
export type QuotaLimitsCleared = {
  windowIds: readonly string[];
  /** Everything observed before this instant describes the limits before they were cleared. */
  at: number;
};

/**
 * The stored quota once the provider has confirmed that it cleared some of
 * the connection's limits (a limit reset grant names the windows it clears).
 * What was observed before that about those windows no longer holds:
 *
 * - each cleared window keeps its id with unknown usage and reset until a
 *   later reading reports it;
 * - the exhaustion deadline and each model cooldown end when their claim
 *   (`QuotaBlockClaim`) names only cleared windows and was observed before
 *   `at`. A block without a claim, one that also names another window, and a
 *   later refusal stand.
 *
 * `at` is kept with the quota (`quotaLimitsClearedAt`), so a usage reading
 * requested before it cannot bring the old state back.
 */
export function quotaAfterLimitsCleared(
  quota: SubscriptionQuota,
  cleared: QuotaLimitsCleared,
): SubscriptionQuota {
  const windowIds = new Set(cleared.windowIds);
  const ended = (modelId: ModelId | null): boolean => {
    const claim = quotaBlockClaim(quota, modelId);
    return (
      claim !== null &&
      claim.observedAt < cleared.at &&
      claim.windowIds.every((id) => windowIds.has(id))
    );
  };
  // Windows carry no time of their own: a quota observed after the reset
  // keeps what it says about them.
  const observedBefore = quota.observedAt === null || quota.observedAt <= cleared.at;
  return {
    ...quota,
    windows: quota.windows.map((window) =>
      observedBefore && windowIds.has(window.id)
        ? { id: window.id, usedPercent: null, resetsAt: null, status: "unknown" as const }
        : window,
    ),
    modelCooldowns: Object.fromEntries(
      Object.entries(quota.modelCooldowns).filter(([modelId]) => !ended(modelId)),
    ),
    ...(ended(null) ? { exhaustedUntil: null, exhaustedKind: null, exhaustedClaim: null } : {}),
    observedAt: Math.max(quota.observedAt ?? cleared.at, cleared.at),
    providerDetails: {
      ...quota.providerDetails,
      [LIMITS_CLEARED_DETAIL]: {
        observedAt: Math.max(quotaLimitsClearedAt(quota) ?? cleared.at, cleared.at),
        value: [...windowIds].sort(),
      },
    },
  };
}

/** When the provider last confirmed that it cleared limits of this quota, else null. */
export function quotaLimitsClearedAt(quota: SubscriptionQuota | null): number | null {
  return quota?.providerDetails?.[LIMITS_CLEARED_DETAIL]?.observedAt ?? null;
}

/**
 * Apply an observation to the stored quota (design 2.2). It applies only to
 * the current credential generation, never replaces a newer or dated reading
 * with an older or undated one, and never shortens a running exhaustion
 * deadline or model cooldown: a later usage reading without them does not
 * clear them. A stored exhausted window with a known reset that an
 * observation does not report at all stays until that reset (one that
 * reports the window again replaces it), unless the observation is a
 * usage-endpoint reading of an adapter that declares its usage readings
 * complete (`options.usageReadingsComplete`, from the adapter's
 * `usageReadingsComplete`): such a reading replaces the stored windows, so
 * it can show an early reset (also of a refusal's fallback window).
 * Response headers and refusals, and the usage readings of every other
 * adapter, report only some windows (fail closed: absent means partial).
 * So a window that only refusals report (a policy hold the caller records
 * itself, for example) ends at its reset or with a complete usage reading,
 * never with a header reading. A caller's own refusal must be tagged
 * `refusal`, not `usage_endpoint`, or a complete adapter's reading would
 * erase the stored windows.
 * A running quota exhaustion (`exhaustedKind: "quota"`) lasts at least until
 * every window still exhausted beside it resets (`quotaExhaustionHeldByWindows`):
 * the provider refused while those limits were spent, so it serves the
 * account again (extra credits included) only once the last of them resets,
 * not when a refusal's own fallback deadline guessed.
 * Clearing a cooldown early is an explicit, revision-fenced store operation,
 * not an observation. Revision numbers are assigned by the store.
 */
export function applyQuotaObservation(
  connection: Pick<SubscriptionConnection, "refreshGeneration" | "quota">,
  observation: SubscriptionQuota,
  options: {
    /** The observing adapter declares its usage-endpoint readings complete. */
    usageReadingsComplete?: boolean;
  } = {},
): SubscriptionQuota | null {
  if (!quotaObservationApplies(connection, observation)) return connection.quota;
  const current = connection.quota;
  if (!current || current.observedRefreshGeneration !== connection.refreshGeneration) {
    return observation;
  }
  if (
    current.observedAt !== null &&
    (observation.observedAt === null || observation.observedAt < current.observedAt)
  ) {
    return current;
  }
  // Keep only what still runs after this observation was made: later values
  // win, and deadlines and cooldowns that ended before it are dropped.
  const observedAt = observation.observedAt ?? -Infinity;
  const modelCooldowns: Record<string, number> = {};
  for (const source of [current.modelCooldowns, observation.modelCooldowns]) {
    for (const [modelId, until] of Object.entries(source)) {
      if (until <= observedAt) continue;
      modelCooldowns[modelId] = Math.max(modelCooldowns[modelId] ?? until, until);
    }
  }
  const keepCurrentDeadline =
    current.exhaustedUntil !== null &&
    current.exhaustedUntil > observedAt &&
    (observation.exhaustedUntil === null || observation.exhaustedUntil < current.exhaustedUntil);
  const mergedUntil = keepCurrentDeadline ? current.exhaustedUntil : observation.exhaustedUntil;
  const exhaustedKind = keepCurrentDeadline ? current.exhaustedKind : observation.exhaustedKind;
  // A block keeps its evidence only where every observation that set its
  // merged deadline explained it (`QuotaBlockClaim`).
  const sources = [current, observation];
  const modelCooldownClaims: Record<string, QuotaBlockClaim> = {};
  const modelCooldownCauses: NonNullable<SubscriptionQuota["modelCooldownCauses"]> =
    Object.fromEntries(
      Object.entries(modelCooldowns).flatMap(([modelId, until]) => {
        const winning = sources.filter((source) => source.modelCooldowns[modelId] === until);
        const evidence = winning[0]?.modelCooldownCauses?.[modelId];
        return evidence?.until === until &&
          winning.every((source) => {
            const other = source.modelCooldownCauses?.[modelId];
            return other?.until === until && other.cause === evidence.cause;
          })
          ? [[modelId, evidence] as const]
          : [];
      }),
    );
  for (const [modelId, until] of Object.entries(modelCooldowns)) {
    const claim = mergedClaim(
      until,
      sources.map((source) => ({
        until: source.modelCooldowns[modelId],
        claim: quotaBlockClaim(source, modelId),
      })),
    );
    if (claim) modelCooldownClaims[modelId] = claim;
  }
  const mergedExhaustedClaim =
    mergedUntil === null
      ? null
      : mergedClaim(
          mergedUntil,
          sources.map((source) => ({
            until: source.exhaustedUntil,
            claim: quotaBlockClaim(source, null),
          })),
        );
  const reported = new Set(observation.windows.map((window) => window.id));
  const omittedExhausted =
    observation.source === "usage_endpoint" && options.usageReadingsComplete === true
      ? []
      : current.windows.filter(
          (window) =>
            !reported.has(window.id) &&
            window.status === "exhausted" &&
            window.resetsAt !== null &&
            window.resetsAt > observedAt,
        );
  const windows = omittedExhausted.length
    ? [...observation.windows, ...omittedExhausted]
    : observation.windows;
  const held = quotaExhaustionHeldByWindows(
    { exhaustedUntil: mergedUntil, exhaustedKind, exhaustedClaim: mergedExhaustedClaim, windows },
    observedAt,
  );
  const exhaustedUntil = held.exhaustedUntil;
  const exhaustedClaim = held.exhaustedClaim;
  const merged: SubscriptionQuota = {
    ...observation,
    windows,
    modelCooldowns,
    exhaustedUntil,
    exhaustedKind,
  };
  delete merged.modelCooldownClaims;
  delete merged.modelCooldownCauses;
  delete merged.exhaustedClaim;
  if (Object.keys(modelCooldownClaims).length > 0) merged.modelCooldownClaims = modelCooldownClaims;
  if (Object.keys(modelCooldownCauses).length > 0) merged.modelCooldownCauses = modelCooldownCauses;
  if (exhaustedClaim) merged.exhaustedClaim = exhaustedClaim;
  const providerDetails = mergeQuotaProviderDetails(
    current.providerDetails,
    observation.providerDetails,
  );
  delete merged.providerDetails;
  if (providerDetails) merged.providerDetails = providerDetails;
  return merged;
}

/**
 * The deadline of a quota exhaustion still running at `at`, held until every
 * window exhausted beside it with a known later reset has reset. A refusal
 * that came without a reset gets an adapter's fallback deadline (a few
 * hours), and a refusal while the included windows are already spent is the
 * provider refusing the account's extra credits too; either way the account
 * serves again only once the last spent window resets. Its claim then names
 * those windows as well, so a usage reading that shows them below the limit
 * can still end the block early; an unexplained block stays unexplained
 * (fail closed). A rate limit, a deadline that ended, and an exhausted window
 * with no known reset (which keeps the account exhausted by itself) change
 * nothing.
 */
export function quotaExhaustionHeldByWindows(
  quota: Pick<SubscriptionQuota, "exhaustedUntil" | "exhaustedKind" | "windows"> & {
    exhaustedClaim: QuotaBlockClaim | null;
  },
  at: number,
): { exhaustedUntil: number | null; exhaustedClaim: QuotaBlockClaim | null } {
  const { exhaustedUntil, exhaustedClaim } = quota;
  if (quota.exhaustedKind !== "quota" || exhaustedUntil === null || exhaustedUntil <= at) {
    return { exhaustedUntil, exhaustedClaim };
  }
  const holding = quota.windows.filter(
    (window) =>
      window.status === "exhausted" && window.resetsAt !== null && window.resetsAt > exhaustedUntil,
  );
  if (holding.length === 0) return { exhaustedUntil, exhaustedClaim };
  const until = Math.max(...holding.map((window) => window.resetsAt!));
  return {
    exhaustedUntil: until,
    exhaustedClaim: exhaustedClaim
      ? {
          until,
          observedAt: exhaustedClaim.observedAt,
          windowIds: [
            ...new Set([...exhaustedClaim.windowIds, ...holding.map((window) => window.id)]),
          ],
        }
      : null,
  };
}
