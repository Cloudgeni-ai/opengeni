import type {
  QuotaBlockClaim,
  QuotaProviderDetail,
  SubscriptionQuota,
} from "@opengeni/subscriptions";

export function decodeSubscriptionQuota(row: {
  quota: unknown;
  quota_revision: number | string | null;
  quota_observed_refresh_generation: number | string | null;
  quota_updated_at: Date | string | null;
}): SubscriptionQuota | null {
  if (row.quota_observed_refresh_generation === null) return null;
  if (row.quota === null || typeof row.quota !== "object" || Array.isArray(row.quota)) return null;
  const raw = row.quota as Record<string, unknown>;
  const windows = raw.windows;
  const cooldowns = raw.modelCooldowns;
  if (!Array.isArray(windows) || cooldowns === null || typeof cooldowns !== "object") return null;
  const parsedWindows = [];
  for (const window of windows) {
    if (window === null || typeof window !== "object" || Array.isArray(window)) return null;
    const item = window as Record<string, unknown>;
    if (
      typeof item.id !== "string" ||
      !(
        item.usedPercent === null ||
        (typeof item.usedPercent === "number" && Number.isFinite(item.usedPercent))
      ) ||
      !(
        item.resetsAt === null ||
        (typeof item.resetsAt === "number" && Number.isFinite(item.resetsAt))
      ) ||
      (item.status !== "ok" &&
        item.status !== "warning" &&
        item.status !== "exhausted" &&
        item.status !== "unknown")
    )
      return null;
    parsedWindows.push({
      id: item.id,
      usedPercent: item.usedPercent,
      resetsAt: item.resetsAt,
      status: item.status as "ok" | "warning" | "exhausted" | "unknown",
    });
  }
  const modelCooldowns: Record<string, number> = {};
  for (const [modelId, until] of Object.entries(cooldowns)) {
    if (typeof until !== "number" || !Number.isFinite(until)) return null;
    modelCooldowns[modelId] = until;
  }
  const exhaustedUntil = raw.exhaustedUntil === undefined ? null : raw.exhaustedUntil;
  const exhaustedKind = raw.exhaustedKind === undefined ? null : raw.exhaustedKind;
  const source = raw.source === undefined ? null : raw.source;
  if (
    !(
      exhaustedUntil === null ||
      (typeof exhaustedUntil === "number" && Number.isFinite(exhaustedUntil))
    ) ||
    !(exhaustedKind === null || exhaustedKind === "quota" || exhaustedKind === "rate_limit") ||
    !(
      source === null ||
      source === "usage_endpoint" ||
      source === "response_headers" ||
      source === "refusal"
    )
  )
    return null;
  const quota: SubscriptionQuota = {
    windows: parsedWindows,
    modelCooldowns,
    exhaustedUntil,
    exhaustedKind,
    revision: Number(row.quota_revision ?? 1),
    observedAt: row.quota_updated_at === null ? null : new Date(row.quota_updated_at).getTime(),
    observedRefreshGeneration:
      row.quota_observed_refresh_generation === null
        ? null
        : Number(row.quota_observed_refresh_generation),
    source,
  };
  // Block evidence is optional and fails closed: a malformed claim is
  // dropped (its block runs to its own deadline), never the quota.
  const claims = raw.modelCooldownClaims;
  const causes = raw.modelCooldownCauses;
  if (causes !== null && typeof causes === "object" && !Array.isArray(causes)) {
    const parsed: Record<string, NonNullable<SubscriptionQuota["modelCooldownCauses"]>[string]> =
      {};
    for (const [modelId, evidence] of Object.entries(causes)) {
      if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) continue;
      const { until, cause } = evidence as Record<string, unknown>;
      if (
        typeof until === "number" &&
        until === modelCooldowns[modelId] &&
        (cause === "entitlement" || cause === "rate_limit" || cause === "quota")
      )
        parsed[modelId] = { until, cause };
    }
    if (Object.keys(parsed).length > 0) quota.modelCooldownCauses = parsed;
  }
  if (claims !== null && typeof claims === "object" && !Array.isArray(claims)) {
    const parsed: Record<string, QuotaBlockClaim> = {};
    for (const [modelId, claim] of Object.entries(claims)) {
      const decoded = decodeQuotaBlockClaim(claim);
      if (decoded && modelCooldowns[modelId] !== undefined) parsed[modelId] = decoded;
    }
    if (Object.keys(parsed).length > 0) quota.modelCooldownClaims = parsed;
  }
  const exhaustedClaim = exhaustedUntil === null ? null : decodeQuotaBlockClaim(raw.exhaustedClaim);
  if (exhaustedClaim) quota.exhaustedClaim = exhaustedClaim;
  // Reduced service and provider details are optional too: a malformed
  // value is dropped, never the quota.
  if (typeof raw.constrainedUntil === "number" && Number.isFinite(raw.constrainedUntil))
    quota.constrainedUntil = raw.constrainedUntil;
  const details = raw.providerDetails;
  if (details !== null && typeof details === "object" && !Array.isArray(details)) {
    const parsed: Record<string, QuotaProviderDetail> = {};
    for (const [key, part] of Object.entries(details)) {
      if (part === null || typeof part !== "object" || Array.isArray(part)) continue;
      const { observedAt, value } = part as Record<string, unknown>;
      if (typeof observedAt === "number" && Number.isFinite(observedAt) && value !== undefined)
        parsed[key] = { observedAt, value: value as QuotaProviderDetail["value"] };
    }
    if (Object.keys(parsed).length > 0) quota.providerDetails = parsed;
  }
  return quota;
}

export function decodeQuotaBlockClaim(value: unknown): QuotaBlockClaim | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const claim = value as Record<string, unknown>;
  if (
    typeof claim.until !== "number" ||
    !Number.isFinite(claim.until) ||
    typeof claim.observedAt !== "number" ||
    !Number.isFinite(claim.observedAt) ||
    !Array.isArray(claim.windowIds) ||
    claim.windowIds.length === 0 ||
    claim.windowIds.length > 16 ||
    !claim.windowIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)
  )
    return null;
  return {
    until: claim.until,
    observedAt: claim.observedAt,
    windowIds: [...new Set(claim.windowIds as string[])],
  };
}
