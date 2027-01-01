/**
 * Cursor (provider id `cursor`) on the shared subscription core. Cursor's own
 * browser sign-in mints a personal key that expires and that its owner can
 * revoke. It never renews: an expired or refused key needs a new sign-in.
 */
import { DEFAULT_IDLE_CUTOFF_MS, type SubscriptionCoreAdapter } from "@opengeni/subscriptions";
import { subscriptionCoreDefaultErrors } from "./subscription-core/errors";
import type { SubscriptionCoreProvider } from "./subscription-core/provider";

export const SUBSCRIPTION_CORE_CURSOR_PROVIDER = "cursor";
export const CURSOR_SUBSCRIPTION_PROVIDER_ID = "cursor-subscription";
export const CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX = "cursor/";

export type CursorCredential = { apiKey: string; expiresAtMs: number };

export class CursorReloginRequired extends Error {
  constructor() {
    super("Sign in to your Cursor account again.");
  }
}

/** The models the account itself listed at sign-in. Nothing else grants one. */
export function cursorVerifiedModelIds(state: Record<string, unknown>): string[] {
  if (!Array.isArray(state.modelIds)) return [];
  return [
    ...new Set(
      state.modelIds.filter(
        (id): id is string => typeof id === "string" && /^cursor\/[a-z0-9][a-z0-9._-]*$/u.test(id),
      ),
    ),
  ];
}

function decode(plaintext: string): CursorCredential {
  try {
    const { version, apiKey, expiresAtMs } = JSON.parse(plaintext);
    if (
      version === 1 &&
      typeof apiKey === "string" &&
      apiKey.trim() &&
      Number.isSafeInteger(expiresAtMs)
    )
      return { apiKey, expiresAtMs };
  } catch {
    /* Never quote a malformed credential. */
  }
  throw new CursorReloginRequired();
}

const capabilities = {
  autoRenews: false,
  resetCredits: false,
  extraCredits: false,
  modelEntitlements: true,
  realtime: false,
  fundsMedia: false,
  apps: false,
  remoteCompaction: false,
  // Cursor reports a limit only when it refuses a request.
  quotaWindows: false,
};

const adapter: SubscriptionCoreAdapter<CursorCredential> = {
  provider: SUBSCRIPTION_CORE_CURSOR_PROVIDER,
  displayName: "Cursor",
  personalOnly: true,
  verifiedModelIds: cursorVerifiedModelIds,
  capabilities,
  capabilitiesFor: () => capabilities,
  credentialKind: "oauth",
  quotaKind: "usage_windows",
  decodeQuota: () => null,
  usageReadingsComplete: false,
  modelPolicyProviderId: CURSOR_SUBSCRIPTION_PROVIDER_ID,
  // Cursor publishes no cache lifetime. Keep a chat on one account meanwhile.
  cacheFacts: { kind: "conservative_idle_cutoff", cutoffMs: DEFAULT_IDLE_CUTOFF_MS },
  health: {
    forbiddenQuarantineMs: null,
    entitlementCooldownMs: 24 * 60 * 60_000,
    rateLimitFallbackMs: 60_000,
    exhaustedFallbackMs: 60 * 60_000,
  },
  credential: {
    decode,
    encode: ({ apiKey, expiresAtMs }) => JSON.stringify({ version: 1, apiKey, expiresAtMs }),
    expiry: ({ expiresAtMs }) => new Date(expiresAtMs),
    format: () => "cursor_key_v1",
  },
  refresh: {
    windowMs: 0,
    fallbackMs: 24 * 60 * 60_000,
    async rotate() {
      throw new CursorReloginRequired();
    },
    reloginMessage: (error) => (error instanceof CursorReloginRequired ? error.message : null),
  },
  reloginText: () => new CursorReloginRequired().message,
};

export const SUBSCRIPTION_CORE_CURSOR: SubscriptionCoreProvider<CursorCredential> = {
  adapter,
  sessionCompactionLock: null,
  errors: subscriptionCoreDefaultErrors(adapter.displayName),
  settings: { primaryColumn: null },
};
