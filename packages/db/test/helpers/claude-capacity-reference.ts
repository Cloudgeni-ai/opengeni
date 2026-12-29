/** The Claude capacity rule the shared quota model replaced, kept as the reference its adapter is compared with. */
import {
  ClaudeUsageWindowId,
  type ClaudeSubscriptionUsage,
  type ClaudeUsageRequestStatus,
  type ClaudeUsageWindow,
} from "@opengeni/contracts";
import { type ClaudeUsageObservation } from "../../../config/src/claude-subscription-usage";

function latestReset(left: string | null, right: string | null, observedAt: string): string {
  return new Date(
    Math.max(
      left ? Date.parse(left) : Date.parse(observedAt) + 60_000,
      right ? Date.parse(right) : Date.parse(observedAt) + 60_000,
    ),
  ).toISOString();
}

function evidenceKey(item: ClaudeUsageRequestStatus): string {
  // A legacy Sonnet claim does not prove an account-wide restriction cleared.
  return JSON.stringify([
    item.upstreamModelId,
    item.upstreamModelId ? null : item.representativeClaim,
    item.source === "provider",
  ]);
}

function tiedRequest(
  left: ClaudeUsageRequestStatus,
  right: ClaudeUsageRequestStatus,
): ClaudeUsageRequestStatus {
  const denied = left.status === "rejected" ? left : right.status === "rejected" ? right : null;
  return {
    ...(denied ?? left),
    resetsAt: denied
      ? latestReset(
          left.status === "rejected" ? left.resetsAt : denied.resetsAt,
          right.status === "rejected" ? right.resetsAt : denied.resetsAt,
          left.observedAt,
        )
      : null,
    representativeClaim:
      left.representativeClaim === right.representativeClaim ? left.representativeClaim : null,
    status: denied ? "rejected" : null,
    overageStatus: null,
    overageResetsAt: null,
  };
}

export function emptyClaudeUsage(credentialVersion: number | null): ClaudeSubscriptionUsage {
  return {
    connected: credentialVersion !== null,
    credentialVersion,
    windows: [],
    observedAt: null,
    source: null,
    refreshStatus: "not_checked",
    refreshCheckedAt: null,
  };
}

/** Preserve omitted windows and reject observations older than their individual window. */
export function mergeClaudeUsage(
  current: ClaudeSubscriptionUsage,
  observation: ClaudeUsageObservation,
): ClaudeSubscriptionUsage {
  const windows = new Map(current.windows.map((window) => [window.id, window]));
  for (const incomingWindow of observation.windows) {
    const window = { ...incomingWindow, source: incomingWindow.source ?? observation.source };
    const previous = windows.get(window.id);
    if (!previous || previous.observedAt < window.observedAt) windows.set(window.id, window);
    else if (
      previous.observedAt === window.observedAt &&
      JSON.stringify(previous) !== JSON.stringify(window)
    ) {
      const rejected = previous.status === "rejected" || window.status === "rejected";
      const full = (previous.usedPercent ?? 0) >= 100 || (window.usedPercent ?? 0) >= 100;
      windows.set(window.id, {
        ...previous,
        usedPercent:
          previous.usedPercent === null
            ? window.usedPercent
            : window.usedPercent === null
              ? previous.usedPercent
              : Math.max(previous.usedPercent, window.usedPercent),
        status: rejected ? "rejected" : previous.status === window.status ? previous.status : null,
        resetsAt:
          rejected || full
            ? latestReset(previous.resetsAt, window.resetsAt, window.observedAt)
            : previous.resetsAt === window.resetsAt
              ? previous.resetsAt
              : null,
        source:
          previous.source === "response_headers" || window.source === "response_headers"
            ? "response_headers"
            : "provider",
      });
    }
  }
  const incoming = observation.requestStatus;
  const restrictions = new Map(
    (current.requestRestrictions ?? []).map((item) => [evidenceKey(item), item]),
  );
  // Legacy snapshots also contribute their denial; a different model's success
  // must not erase a restriction with an unknown representative claim.
  for (const item of [
    current.requestStatus?.status ? current.requestStatus : null,
    ...(observation.requestRestrictions ?? []),
    incoming?.status ? incoming : null,
  ]) {
    if (!item) continue;
    const key = evidenceKey(item);
    const previous = restrictions.get(key);
    const sanitized = {
      ...item,
      overageStatus: null,
      overageResetsAt: null,
    };
    if (!previous || item.observedAt > previous.observedAt) restrictions.set(key, sanitized);
    else if (
      item.observedAt === previous.observedAt &&
      JSON.stringify(previous) !== JSON.stringify(sanitized)
    )
      restrictions.set(key, tiedRequest(previous, sanitized));
  }
  // Direct refreshes can precede late turn finalizers. Retain each direct
  // window's watermark even when no model restriction is present yet.
  const directWindows = [
    ...current.windows.filter(
      (window) =>
        window.source === "provider" ||
        (!window.source &&
          current.source === "provider" &&
          current.observedAt === window.observedAt),
    ),
    ...observation.windows.filter((window) => (window.source ?? observation.source) === "provider"),
  ];
  for (const window of directWindows) {
    if (window.usedPercent === null || window.usedPercent >= 100) continue;
    const proof: ClaudeUsageRequestStatus = {
      status: null,
      resetsAt: null,
      representativeClaim: window.id,
      upstreamModelId: null,
      overageStatus: null,
      overageResetsAt: null,
      observedAt: window.observedAt,
      source: "provider",
    };
    const key = evidenceKey(proof);
    if (!restrictions.has(key) || restrictions.get(key)!.observedAt < proof.observedAt)
      restrictions.set(key, proof);
  }
  for (const [key, item] of restrictions) {
    if (item.status !== "rejected") continue;
    const proof = [...restrictions.values()].find(
      (candidate) =>
        candidate.source === "provider" &&
        candidate.representativeClaim === item.representativeClaim &&
        candidate.observedAt > item.observedAt &&
        candidate.representativeClaim !== "overage" &&
        candidate.representativeClaim !== "seven_day_overage_included",
    );
    if (proof)
      restrictions.set(key, {
        ...item,
        status: null,
        resetsAt: null,
        observedAt: proof.observedAt,
      });
  }
  // Bound persisted state without dropping denials: overflow collapses to a
  // conservative account-wide restriction until the latest known reset.
  let requestRestrictions = [...restrictions.values()];
  const evidenceTime = requestRestrictions.reduce(
    (value, item) => (item.observedAt > value ? item.observedAt : value),
    observation.observedAt,
  );
  const liveDenials = requestRestrictions.filter(
    (item) =>
      item.status === "rejected" &&
      (item.resetsAt ? Date.parse(item.resetsAt) : Date.parse(item.observedAt) + 60_000) >
        Date.parse(evidenceTime),
  );
  if (requestRestrictions.length > 64 && liveDenials.length === 0) {
    requestRestrictions = requestRestrictions
      .sort((left, right) => right.observedAt.localeCompare(left.observedAt))
      .slice(0, 64);
  } else if (requestRestrictions.length > 64) {
    const observedAt = evidenceTime;
    const resetsAt = new Date(
      Math.max(
        ...liveDenials.map((item) =>
          item.resetsAt ? Date.parse(item.resetsAt) : Date.parse(item.observedAt) + 60_000,
        ),
        Date.parse(observedAt) + 60_000,
      ),
    ).toISOString();
    requestRestrictions = [
      {
        status: "rejected",
        resetsAt,
        representativeClaim: null,
        overageStatus: null,
        overageResetsAt: null,
        upstreamModelId: null,
        observedAt,
      },
    ];
  }
  const newest = !current.observedAt || current.observedAt < observation.observedAt;
  const tied = current.observedAt === observation.observedAt;
  let requestStatus = current.requestStatus ?? null;
  if (newest) requestStatus = incoming ?? null;
  else if (tied && JSON.stringify(requestStatus) !== JSON.stringify(incoming ?? null)) {
    // Millisecond timestamps do not order concurrent responses. Never restore
    // paid authority or erase a denial on an ambiguous tie.
    requestStatus =
      incoming && requestStatus && evidenceKey(incoming) === evidenceKey(requestStatus)
        ? tiedRequest(requestStatus, incoming)
        : null;
  }
  return {
    ...current,
    requestRestrictions,
    requestStatus,
    windows: ClaudeUsageWindowId.options.flatMap((id) =>
      windows.has(id) ? [windows.get(id)!] : [],
    ),
    ...(newest
      ? {
          observedAt: observation.observedAt,
          source: observation.source,
          // A newer direct or partial observation cannot retain an older paid
          // fallback authorization. Window readings remain independently merged.
        }
      : {}),
  };
}

const UNKNOWN_RESET_RECHECK_MS = 60_000;

const allowed = (status: ClaudeUsageWindow["status"]) =>
  status === "allowed" || status === "allowed_warning";

/** Evaluate provider-reported plan capacity and its explicitly allowed paid fallback. */
export function claudeSubscriptionCapacity(
  usage: ClaudeSubscriptionUsage,
  upstreamModelId: string,
  now: Date,
  options: { allowOverage?: boolean } = {},
): { available: boolean; nextCheckAt: Date | null; blockingWindows: ClaudeUsageWindow["id"][] } {
  const available = { available: true, nextCheckAt: null, blockingWindows: [] };
  if (!usage.connected || usage.refreshStatus === "reconnect")
    return { ...available, available: false };
  const relevant = (id: ClaudeUsageWindow["id"]): boolean => {
    if (id === "seven_day_opus") return /^claude-opus-/.test(upstreamModelId);
    if (id === "seven_day_sonnet") return /^claude-sonnet-/.test(upstreamModelId);
    if (id === "seven_day_fable") return /^claude-fable-/.test(upstreamModelId);
    return id === "five_hour" || id === "seven_day";
  };
  const applicable = usage.windows.filter((window) => relevant(window.id));
  const relevantClaim = (id: ClaudeUsageWindow["id"] | null) =>
    id === "seven_day_opus" || id === "seven_day_sonnet" || id === "seven_day_fable"
      ? relevant(id)
      : true;
  const restrictions = (usage.requestRestrictions ?? []).filter(
    (item) =>
      item.status === "rejected" &&
      (item.upstreamModelId === upstreamModelId ||
        (item.upstreamModelId === null && relevantClaim(item.representativeClaim))) &&
      !applicable.some(
        (window) =>
          window.source === "provider" &&
          window.usedPercent !== null &&
          window.usedPercent < 100 &&
          window.id === item.representativeClaim &&
          window.observedAt > item.observedAt,
      ) &&
      (item.resetsAt
        ? Date.parse(item.resetsAt)
        : Date.parse(item.observedAt) + UNKNOWN_RESET_RECHECK_MS) > now.getTime(),
  );
  const blocking = applicable.filter((window) => {
    if (
      (window.resetsAt
        ? Date.parse(window.resetsAt)
        : Date.parse(window.observedAt) + UNKNOWN_RESET_RECHECK_MS) <= now.getTime()
    )
      return false;
    return (
      window.status === "rejected" || (window.status === null && (window.usedPercent ?? 0) >= 100)
    );
  });
  const request = usage.requestStatus;
  const exactModel = request?.upstreamModelId === upstreamModelId;
  const relevantRequest =
    request &&
    (exactModel ||
      (request.upstreamModelId === null && relevantClaim(request.representativeClaim)));
  const freshRequest =
    relevantRequest &&
    applicable.every((window) => window.observedAt <= request.observedAt) &&
    restrictions.every((item) => item.observedAt <= request.observedAt);
  const planResetElapsed =
    request &&
    (request.resetsAt
      ? Date.parse(request.resetsAt)
      : Date.parse(request.observedAt) + UNKNOWN_RESET_RECHECK_MS) <= now.getTime();
  const exactAllowance = (usage.requestRestrictions ?? []).find(
    (item) =>
      item.upstreamModelId === upstreamModelId &&
      allowed(item.status) &&
      blocking.every((window) => window.observedAt < item.observedAt) &&
      restrictions.every((restriction) => restriction.observedAt < item.observedAt),
  );
  if (exactAllowance) return available;
  // An allowed response for Sonnet never overrides an independently observed
  // Opus cap. Only the exact model's fresh response proves overall dispatch.
  if (freshRequest && exactModel && allowed(request.status) && !planResetElapsed) return available;
  const mayUseOverage = options.allowOverage !== false;
  const overageResetElapsed =
    request?.overageResetsAt && Date.parse(request.overageResetsAt) <= now.getTime();
  if (
    freshRequest &&
    request.status === "rejected" &&
    mayUseOverage &&
    allowed(request.overageStatus) &&
    !overageResetElapsed
  )
    return available;
  const rejectedRequest = freshRequest && request.status === "rejected" && !planResetElapsed;
  if (blocking.length === 0 && !rejectedRequest && restrictions.length === 0) return available;
  // An extra-usage balance is a separate fallback. Its rejection does not block
  // an available base plan or delay the next base-plan reset to a monthly date.
  const resets = blocking.map((window) =>
    window.resetsAt
      ? Date.parse(window.resetsAt)
      : Date.parse(window.observedAt) + UNKNOWN_RESET_RECHECK_MS,
  );
  if (rejectedRequest)
    resets.push(
      request.resetsAt
        ? Date.parse(request.resetsAt)
        : Date.parse(request.observedAt) + UNKNOWN_RESET_RECHECK_MS,
    );
  resets.push(
    ...restrictions.map((item) =>
      item.resetsAt
        ? Date.parse(item.resetsAt)
        : Date.parse(item.observedAt) + UNKNOWN_RESET_RECHECK_MS,
    ),
  );
  let nextCheckAt = Math.max(...resets);
  if (
    rejectedRequest &&
    mayUseOverage &&
    request.overageStatus === "rejected" &&
    request.overageResetsAt
  ) {
    const overageReset = Date.parse(request.overageResetsAt);
    // A known reset permits a new authoritative probe, never invents a reading.
    if (overageReset <= now.getTime()) return available;
    nextCheckAt = Math.min(nextCheckAt, overageReset);
  }
  return {
    available: false,
    nextCheckAt: new Date(nextCheckAt),
    blockingWindows: blocking.map((window) => window.id),
  };
}
