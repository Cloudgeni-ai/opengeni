import {
  ClaudeSubscriptionCredential,
  claudeServiceStateInGrace,
  type ClaudeUsageObservation,
} from "@opengeni/config";
import type { z } from "zod";
import type {
  QuotaBlockClaim,
  QuotaProviderDetail,
  SubscriptionQuota,
} from "@opengeni/subscriptions";
import { claudeSubscriptionModelIdForms } from "@opengeni/contracts/claude-subscription-model-ids";

/** A 429 without a retry time rests as long as the legacy backpressure delay. */
export const SUBSCRIPTION_CORE_CLAUDE_RATE_LIMIT_FALLBACK_MS = 60 * 1000;

/** A limit without a known reset is checked again after a minute, as the legacy capacity check does. */
export const SUBSCRIPTION_CORE_CLAUDE_UNKNOWN_RESET_MS = 60 * 1000;

/** The decoded Claude credential (the legacy secret object, unchanged). */
export type SubscriptionCoreClaudeCredential = z.infer<typeof ClaudeSubscriptionCredential>;

/**
 * The product model ids a Claude upstream model id is served as: the
 * canonical `claude/` id and both legacy forms, so a cooldown or allowlist
 * written under them holds for whichever form a reader names.
 */
export function subscriptionCoreClaudeProductModelIds(upstreamModelId: string): string[] {
  return claudeSubscriptionModelIdForms(`claude/${upstreamModelId}`);
}

export const ACCOUNT_WINDOWS = new Set(["five_hour", "seven_day"]);

/**
 * The weekly limit of the models Claude includes beyond the plan's weekly
 * limit (`seven_day_overage_included`, header prefix `7d_oi`) is the Fable
 * limit: its percentage equals the Fable entry of the usage endpoint's
 * scoped limits (`seven_day_fable`), and Fable reset grants clear it.
 */
export const FAMILY_WINDOWS: Record<string, RegExp> = {
  seven_day_opus: /^claude-opus-/,
  seven_day_sonnet: /^claude-sonnet-/,
  seven_day_fable: /^claude-fable-/,
  seven_day_overage_included: /^claude-fable-/,
};

/** Window ids that name the same limit (see `FAMILY_WINDOWS`). */
export const SUBSCRIPTION_CORE_CLAUDE_WINDOW_ALIASES: Readonly<Record<string, string>> = {
  seven_day_overage_included: "seven_day_fable",
  seven_day_fable: "seven_day_overage_included",
};

export const allowed = (status: string | null | undefined) =>
  status === "allowed" || status === "allowed_warning";

/**
 * The limits a stored Claude block may claim: the plan windows the usage
 * endpoint reports. Any other representative claim (a newer limit this
 * build does not know), or none, leaves the block unclaimed (fail closed).
 */
export const SUBSCRIPTION_CORE_CLAUDE_CLAIMABLE_WINDOW_IDS: ReadonlySet<string> = new Set([
  ...ACCOUNT_WINDOWS,
  ...Object.keys(FAMILY_WINDOWS),
]);

/** Accumulates the claims of one decoded block: null once any part is unclaimed. */
export function addClaim(current: Set<string> | null | undefined, claim: string | null) {
  if (
    current === null ||
    claim === null ||
    !SUBSCRIPTION_CORE_CLAUDE_CLAIMABLE_WINDOW_IDS.has(claim)
  )
    return null;
  return new Set([...(current ?? []), claim]);
}

/**
 * One Claude usage observation (response headers or the usage endpoint)
 * in the shared quota model, with the legacy capacity rules
 * (`claudeSubscriptionCapacity`, applied to the one response observed):
 *
 * - Paid overage the response allowed covers every plan limit it reports:
 *   a full account window is a `warning`, and no family or request limit
 *   blocks. Overage is the Claude account's own setting, so it covers every
 *   model of the account.
 * - A rejected request whose overage was refused with a known reset before
 *   its own plan reset is checked again at the overage reset (while its plan
 *   limit still runs): the blocks that response reports for the models it
 *   concerns (its own model; without one, the family its limit names, else
 *   every model) end no later than it.
 * - The account windows (five hours, seven days) decide the connection's
 *   capacity: `rejected`, or full without a status, is `exhausted` until its
 *   reset (a minute when the reset is unknown).
 * - A model-family window (Opus, Sonnet, Fable) limits only that family: when full
 *   or rejected it becomes a cooldown of each listed model of the family, and
 *   the window itself is reported with `unknown` status so it never decides
 *   the account's capacity. The paid overage windows never block.
 * - A rejected request, and each rejected request restriction the
 *   observation carries (unless a later allowance of the same model lifts
 *   it), limits the model it was made for (a cooldown of that model's
 *   product ids); without a model, the family its limit names, else the
 *   whole connection (`exhaustedUntil`, kind `quota`).
 * - The model a response was allowed for dispatches whatever else that
 *   response reports, until the allowance's reset (a limit outlasting it
 *   limits that model too, from now).
 * - When some models are judged apart (an allowed model, or a recheck that
 *   concerns only some models), an account limit cools the listed models
 *   one by one instead of exhausting the connection, and the window is a
 *   `warning`.
 * - Each block carries the plan windows it came from (`QuotaBlockClaim`):
 *   the full window itself, or the representative claim a refusal named.
 *   A block any part of which names no claim, or a limit this build does
 *   not recognize, carries none and never ends before its own reset.
 * - Reduced service past a limit is neither exhaustion nor plain capacity:
 *   a response served in the grace zone (grace utilization above zero, not
 *   rejected) or in the slow tier (`slow-status: active`) blocks nothing,
 *   reports its full windows as `warning`, and marks the connection
 *   constrained (`constrainedUntil`) until the latest full window resets.
 *   A refusal because the slow tier's slots are busy (`slot_busy`) rests
 *   the connection as a rate limit for the slow tier's retry-after (else
 *   the rate-limit fallback) and is constrained until the plan reset.
 * - Everything else the observation reported (reset grants, the limit
 *   list, extra usage, service state) is kept as provider details, each
 *   part stamped with the observation time.
 *
 * `upstreamModelIds` must list every Claude model the connection can serve
 * (the organization's catalog when decoded), so a family limit reaches each
 * of them; the response's own model is always included.
 */
export function decodeSubscriptionCoreClaudeQuota(input: {
  observation: ClaudeUsageObservation;
  refreshGeneration: number;
  upstreamModelIds: readonly string[];
}): Omit<SubscriptionQuota, "revision"> {
  const { observation } = input;
  const observedAt = Date.parse(observation.observedAt);
  const request = observation.requestStatus ?? null;
  const rejected = request?.status === "rejected";
  const own = request?.upstreamModelId ?? null;
  const overageReset = request?.overageResetsAt ? Date.parse(request.overageResetsAt) : null;
  const paidOverage =
    rejected && allowed(request.overageStatus) && (overageReset ?? Infinity) > observedAt;
  // Reduced service: served past the limit (grace zone, slow tier), or
  // refused only because the slow tier's slots are busy for now.
  const service = observation.details?.serviceState ?? null;
  const slowStatus = service?.slow?.status ?? null;
  const reduced =
    !paidOverage && ((claudeServiceStateInGrace(service) && !rejected) || slowStatus === "active");
  const slotBusy = !paidOverage && rejected && slowStatus === "slot_busy";
  const overageCovers = paidOverage || reduced || slotBusy;
  const base = (reset: string | null, at: string) =>
    reset === null ? Date.parse(at) + SUBSCRIPTION_CORE_CLAUDE_UNKNOWN_RESET_MS : Date.parse(reset);
  // Only while the request's own plan limit still runs, and only when the
  // overage resets first: a later overage reset never ends another limit.
  const planReset = rejected ? base(request.resetsAt, request.observedAt) : -Infinity;
  const recheck =
    rejected &&
    request.overageStatus === "rejected" &&
    planReset > observedAt &&
    overageReset !== null &&
    overageReset < planReset
      ? overageReset
      : null;
  const recheckFamily =
    own === null && request?.representativeClaim
      ? FAMILY_WINDOWS[request.representativeClaim]
      : undefined;
  /** The latest a block of this model (null: the connection) may run. */
  const capOf = (model: string | null) =>
    recheck === null
      ? Infinity
      : own !== null
        ? model === own
          ? recheck
          : Infinity
        : recheckFamily
          ? model !== null && recheckFamily.test(model)
            ? recheck
            : Infinity
          : recheck;
  // The model this response was allowed for dispatches whatever else it
  // reports, until the allowance's own reset (a minute when unknown).
  const spared = request && allowed(request.status) ? own : null;
  const allowanceEnd =
    spared === null
      ? -Infinity
      : request?.resetsAt
        ? Date.parse(request.resetsAt)
        : observedAt + SUBSCRIPTION_CORE_CLAUDE_UNKNOWN_RESET_MS;
  const perModel = spared !== null || (recheck !== null && capOf(null) === Infinity);
  // The response's own model is limited by its family's window even when the
  // listed catalog misses it.
  const listed = [...new Set([...input.upstreamModelIds, ...(own ? [own] : [])])];
  const modelCooldowns: Record<string, number> = {};
  // Which plan windows each block came from (null: some part unclaimed).
  const cooldownClaims = new Map<string, Set<string> | null>();
  let exhaustedClaims: Set<string> | null | undefined;
  const cool = (upstreamModelId: string, claim: string | null, limit: number) => {
    const end = Math.min(limit, capOf(upstreamModelId));
    if (end <= observedAt || (upstreamModelId === spared && end <= allowanceEnd)) return;
    for (const modelId of subscriptionCoreClaudeProductModelIds(upstreamModelId)) {
      modelCooldowns[modelId] = Math.max(modelCooldowns[modelId] ?? end, end);
      cooldownClaims.set(modelId, addClaim(cooldownClaims.get(modelId), claim));
    }
  };
  let exhaustedUntil: number | null = null;
  const block = (model: string | null, claim: string | null, limit: number) => {
    const family = claim === null ? undefined : FAMILY_WINDOWS[claim];
    if (model !== null) cool(model, claim, limit);
    else if (family || perModel) {
      for (const id of listed) if (!family || family.test(id)) cool(id, claim, limit);
    } else {
      const end = Math.min(limit, capOf(null));
      if (end > observedAt) {
        exhaustedUntil = Math.max(exhaustedUntil ?? end, end);
        exhaustedClaims = addClaim(exhaustedClaims, claim);
      }
    }
  };
  const windows = observation.windows.map((window) => {
    const full =
      !overageCovers &&
      (window.status === "rejected" ||
        (window.status === null && (window.usedPercent ?? 0) >= 100));
    const resetsAt = window.resetsAt === null ? null : Date.parse(window.resetsAt);
    const account = ACCOUNT_WINDOWS.has(window.id);
    // Only plan windows block: a family window its family, an account window
    // the connection (or, judged per model, each listed model).
    if (full && (FAMILY_WINDOWS[window.id] !== undefined || (account && perModel)))
      block(null, window.id, base(window.resetsAt, window.observedAt));
    const status = !account
      ? ("unknown" as const)
      : full && !perModel
        ? ("exhausted" as const)
        : full || overageCovers || window.status === "allowed_warning"
          ? ("warning" as const)
          : window.status === "allowed" || window.usedPercent !== null
            ? ("ok" as const)
            : ("unknown" as const);
    return {
      id: window.id,
      usedPercent: window.usedPercent,
      resetsAt:
        status === "exhausted"
          ? Math.min(base(window.resetsAt, window.observedAt), capOf(null))
          : resetsAt,
      status,
    };
  });
  if (rejected && !overageCovers) {
    block(own, request.representativeClaim, base(request.resetsAt, request.observedAt));
  }
  const restrictions = observation.requestRestrictions ?? [];
  for (const item of restrictions) {
    if (item.status !== "rejected") continue;
    // Restrictions carry no overage of their own: the response's allowed
    // overage covers those it postdates, and a later allowance of the same
    // model lifts its restriction.
    if (overageCovers && request && item.observedAt <= request.observedAt) continue;
    const lifted = restrictions.some(
      (other) =>
        item.upstreamModelId !== null &&
        other.upstreamModelId === item.upstreamModelId &&
        allowed(other.status) &&
        other.observedAt > item.observedAt,
    );
    if (!lifted)
      block(item.upstreamModelId, item.representativeClaim, base(item.resetsAt, item.observedAt));
  }
  const claimOf = (claims: Set<string> | null | undefined, until: number) =>
    claims && claims.size > 0 ? { until, observedAt, windowIds: [...claims].sort() } : null;
  const modelCooldownClaims: Record<string, QuotaBlockClaim> = {};
  for (const [modelId, until] of Object.entries(modelCooldowns)) {
    const claim = claimOf(cooldownClaims.get(modelId), until);
    if (claim) modelCooldownClaims[modelId] = claim;
  }
  const exhaustedClaim = exhaustedUntil === null ? null : claimOf(exhaustedClaims, exhaustedUntil);
  // Reduced service lasts until the latest limit it went past resets.
  let constrainedUntil: number | null = null;
  if (reduced || slotBusy) {
    const passed = observation.windows
      .filter((window) => window.status === "rejected" || (window.usedPercent ?? 0) >= 100)
      .map((window) => base(window.resetsAt, window.observedAt));
    if (request && (rejected || passed.length === 0))
      passed.push(base(request.resetsAt, request.observedAt));
    constrainedUntil = Math.max(observedAt + SUBSCRIPTION_CORE_CLAUDE_UNKNOWN_RESET_MS, ...passed);
  }
  if (slotBusy) {
    const retryAfter = service?.slow?.retryAfterSeconds ?? null;
    const until =
      observedAt +
      (retryAfter === null ? SUBSCRIPTION_CORE_CLAUDE_RATE_LIMIT_FALLBACK_MS : retryAfter * 1000);
    exhaustedUntil = Math.max(exhaustedUntil ?? until, until);
  }
  const providerDetails: Record<string, QuotaProviderDetail> = {};
  for (const [key, value] of Object.entries(observation.details ?? {}))
    if (value !== undefined) providerDetails[key] = { observedAt, value };
  return {
    windows,
    modelCooldowns,
    ...(Object.keys(modelCooldownClaims).length > 0 ? { modelCooldownClaims } : {}),
    exhaustedUntil,
    exhaustedKind: exhaustedUntil === null ? null : slotBusy ? "rate_limit" : "quota",
    ...(exhaustedClaim && !slotBusy ? { exhaustedClaim } : {}),
    observedAt,
    observedRefreshGeneration: input.refreshGeneration,
    source: observation.source === "provider" ? "usage_endpoint" : "response_headers",
    ...(constrainedUntil !== null ? { constrainedUntil } : {}),
    ...(Object.keys(providerDetails).length > 0 ? { providerDetails } : {}),
  };
}
