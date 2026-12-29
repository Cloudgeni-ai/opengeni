import {
  ANTIGRAVITY_GEMINI_SLUG,
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  antigravityModelIdForms,
} from "@opengeni/config";
import { antigravityGeminiQuota, antigravityWireFetch } from "@opengeni/antigravity-subscription";
import {
  DEFAULT_IDLE_CUTOFF_MS,
  fetchWithinRotation,
  type SubscriptionCoreAdapter,
  type SubscriptionQuota,
} from "@opengeni/subscriptions";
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
 * observation, configured alias or plan label alone can grant a model. Sign-in
 * verifies each level (`antigravity/gemini-4-neon-high`); a verified level also
 * grants its family's product model (`antigravity/gemini-4-neon`), which the
 * catalog then limits to the verified levels. */
export function antigravityVerifiedModelIds(state: Record<string, unknown>): string[] {
  if (!Array.isArray(state.modelIds)) return [];
  const verified = state.modelIds.filter(
    (id): id is string =>
      typeof id === "string" &&
      id.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX) &&
      ANTIGRAVITY_GEMINI_SLUG.test(id.slice(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX.length)),
  );
  return [...new Set(verified.flatMap(antigravityModelIdForms))];
}

/**
 * The account's Gemini five-hour and weekly limits from the quota summary the
 * CLI reads before each turn, in the shared usage windows. The summary reports
 * both, so a reading is complete.
 */
export function decodeSubscriptionCoreAntigravityQuota(input: {
  response: unknown;
  observedAt: number;
  refreshGeneration: number;
}): SubscriptionQuota | null {
  const windows = antigravityGeminiQuota(input.response);
  if (!windows) return null;
  const exhausted = windows.filter(
    (window) => window.usedPercent !== null && window.usedPercent >= 100,
  );
  // Exhausted until the latest reset among the spent windows (unknown: no deadline).
  const resets = exhausted.map((window) => window.resetsAt);
  const exhaustedUntil =
    exhausted.length && resets.every((reset) => reset !== null)
      ? Math.max(...(resets as number[]))
      : null;
  return {
    windows: windows.map((window) => ({
      id: window.id,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt,
      status:
        window.usedPercent === null
          ? "unknown"
          : window.usedPercent >= 100
            ? "exhausted"
            : window.usedPercent >= 90
              ? "warning"
              : "ok",
    })),
    modelCooldowns: {},
    exhaustedUntil,
    exhaustedKind: exhausted.length ? "quota" : null,
    revision: 0,
    observedAt: input.observedAt,
    observedRefreshGeneration: input.refreshGeneration,
    source: "usage_endpoint",
  };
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
  send: AntigravityFetch = antigravityWireFetch,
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
    quotaWindows: true,
  };
  const adapter: SubscriptionCoreAdapter<AntigravityTokens> = {
    provider: "antigravity",
    displayName: "Google Antigravity",
    personalOnly: true,
    verifiedModelIds: antigravityVerifiedModelIds,
    modelIdFormsFor: antigravityModelIdForms,
    capabilities,
    capabilitiesFor: () => capabilities,
    credentialKind: "oauth",
    quotaKind: "usage_windows",
    // Read from the quota summary each turn's opening calls already make; there
    // is no separate usage probe, so nothing reads the account outside a turn.
    decodeQuota: decodeSubscriptionCoreAntigravityQuota,
    usageReadingsComplete: true,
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
      async rotate(current, call) {
        if (!settings?.antigravitySubscriptionEnabled)
          throw new Error("Google Antigravity is disabled.");
        return await refreshAntigravityTokens(settings, current, fetchWithinRotation(send, call));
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
