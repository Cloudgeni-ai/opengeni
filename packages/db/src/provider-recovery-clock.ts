/** Internal API setup waits pause elapsed provider recovery, never its retry count. */
export const FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE = "first_party_mcp_setup_unavailable";
/** A full sandbox fleet is a dependency wait too: it pauses the same clock. */
export const SANDBOX_CAPACITY_UNAVAILABLE_CODE = "sandbox_capacity_unavailable";
/**
 * Opengeni's own object storage can't be reached (an outage, a restart of the
 * store): a turn whose history needs a stored file waits for it like it waits
 * for Opengeni's own tool service.
 */
export const OBJECT_STORAGE_UNAVAILABLE_CODE = "object_storage_unavailable";
export const PROVIDER_RECOVERY_SUSPENDED_AT = "internalMcpSetupWaitStartedAt";

/**
 * Waits on Opengeni's own dependencies: they spend no retry budget, have no
 * retry limit, and pause the provider recovery clock while they last.
 */
export function isDependencyWait(reason: unknown): boolean {
  return (
    reason === FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE ||
    reason === SANDBOX_CAPACITY_UNAVAILABLE_CODE ||
    reason === OBJECT_STORAGE_UNAVAILABLE_CODE
  );
}

/** When the turn's current run of dependency waits began, if it is in one. */
export function dependencyWaitStartedAt(metadata: Record<string, unknown>): number | undefined {
  const raw = metadata[PROVIDER_RECOVERY_SUSPENDED_AT];
  const parsed = typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function effectiveProviderRecoveryStartedAt(
  metadata: Record<string, unknown>,
  now = Date.now(),
): number | undefined {
  const started =
    typeof metadata.providerRecoveryStartedAt === "string"
      ? Date.parse(metadata.providerRecoveryStartedAt)
      : NaN;
  if (!Number.isFinite(started)) return undefined;
  const suspended = metadata[PROVIDER_RECOVERY_SUSPENDED_AT];
  if (suspended === undefined) return started;
  const paused = typeof suspended === "string" ? Date.parse(suspended) : NaN;
  if (!Number.isFinite(paused) || !Number.isFinite(now) || paused > now || paused < started)
    return undefined;
  return started + (now - paused);
}

export function recoverProviderClockAfterDependencyWait(
  metadata: Record<string, unknown>,
  reason: string,
  now: Date,
): Record<string, unknown> {
  const next = { ...metadata };
  if (isDependencyWait(reason)) {
    // Keep the first durable wait instant through every replacement attempt.
    next[PROVIDER_RECOVERY_SUSPENDED_AT] ??= now.toISOString();
  } else if (next[PROVIDER_RECOVERY_SUSPENDED_AT] !== undefined) {
    if (next.providerRecoveryStartedAt !== undefined) {
      const adjusted = effectiveProviderRecoveryStartedAt(next, now.getTime());
      next.providerRecoveryStartedAt =
        adjusted === undefined ? "invalid" : new Date(adjusted).toISOString();
    }
    delete next[PROVIDER_RECOVERY_SUSPENDED_AT];
  }
  return next;
}
