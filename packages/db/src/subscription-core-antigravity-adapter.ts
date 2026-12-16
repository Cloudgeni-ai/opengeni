import {
  ANTIGRAVITY_GEMINI_SLUG,
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
} from "@opengeni/config";
import { DEFAULT_IDLE_CUTOFF_MS, type SubscriptionCoreAdapter } from "@opengeni/subscriptions";
import { subscriptionCoreDefaultErrors } from "./subscription-core/errors";
import type { SubscriptionCoreProvider } from "./subscription-core/provider";
import {
  AntigravityReloginRequired,
  refreshAntigravityTokens,
  type AntigravityFetch,
  type AntigravitySettings,
  type AntigravityTokens,
} from "./subscription-core-antigravity-oauth";

/** Captured from this account's project on OAuth connect/reconnect. No catalog
 * observation, configured alias or plan label alone can grant a model. */
export function antigravityVerifiedModelIds(state: Record<string, unknown>): string[] {
  return Array.isArray(state.modelIds)
    ? state.modelIds.filter(
        (id): id is string =>
          typeof id === "string" &&
          id.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX) &&
          ANTIGRAVITY_GEMINI_SLUG.test(id.slice(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX.length)),
      )
    : [];
}

function decode(plaintext: string): AntigravityTokens {
  try {
    const { version, accessToken, refreshToken, projectId } = JSON.parse(plaintext);
    if (
      version === 1 &&
      typeof accessToken === "string" &&
      accessToken.trim() &&
      typeof refreshToken === "string" &&
      refreshToken.trim() &&
      typeof projectId === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(projectId)
    )
      return { accessToken, refreshToken, projectId };
  } catch {
    /* Never quote a malformed credential. */
  }
  throw new AntigravityReloginRequired();
}

/** The registry has no ambient credentials. Turn custody supplies the operator's settings. */
export function subscriptionCoreAntigravityProvider(
  settings?: AntigravitySettings,
  send?: AntigravityFetch,
): SubscriptionCoreProvider<AntigravityTokens> {
  const capabilities = {
    autoRenews: true,
    resetCredits: false,
    extraCredits: false,
    modelEntitlements: true,
    realtime: false,
    fundsMedia: false,
    apps: false,
    remoteCompaction: false,
    quotaWindows: false,
  };
  const adapter: SubscriptionCoreAdapter<AntigravityTokens> = {
    provider: "antigravity",
    displayName: "Google Antigravity",
    personalOnly: true,
    verifiedModelIds: antigravityVerifiedModelIds,
    capabilities,
    capabilitiesFor: () => capabilities,
    credentialKind: "oauth",
    quotaKind: "rate_limits",
    modelPolicyProviderId: ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
    // Placement keeps the same account for an hour of idle time until it has
    // observations. This is not a measured cache TTL or a wire instruction.
    cacheFacts: { kind: "conservative_idle_cutoff", cutoffMs: DEFAULT_IDLE_CUTOFF_MS },
    health: {
      forbiddenQuarantineMs: 60 * 60_000,
      entitlementCooldownMs: 24 * 60 * 60_000,
      rateLimitFallbackMs: 60_000,
      exhaustedFallbackMs: 60 * 60_000,
    },
    credential: {
      decode,
      encode: ({ accessToken, refreshToken, projectId }) =>
        JSON.stringify({ version: 1, accessToken, refreshToken, projectId }),
      expiry: () => null,
      format: () => "antigravity_oauth_v1",
    },
    refresh: {
      // The CLI's Go OAuth library treats a token as expired ten seconds early and
      // refreshes only then, once, with the model-service scopes.
      windowMs: 10_000,
      fallbackMs: 50 * 60_000,
      async rotate(current) {
        if (!settings?.antigravitySubscriptionEnabled)
          throw new Error("Google Antigravity is disabled.");
        return await refreshAntigravityTokens(settings, current, send);
      },
      reloginMessage: (error) =>
        error instanceof AntigravityReloginRequired ? error.message : null,
    },
    reloginText: () => new AntigravityReloginRequired().message,
  };
  return {
    adapter,
    sessionCompactionLock: null,
    errors: subscriptionCoreDefaultErrors(adapter.displayName),
    settings: { primaryColumn: null },
  };
}

export const SUBSCRIPTION_CORE_ANTIGRAVITY = subscriptionCoreAntigravityProvider();
