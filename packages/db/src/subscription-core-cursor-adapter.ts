/**
 * Cursor (provider id `cursor`) on the shared subscription core. Cursor's own
 * browser sign-in mints a personal key that expires and that its owner can
 * revoke. It never renews: an expired or refused key needs a new sign-in.
 */
import { CURSOR_SUBSCRIPTION_PROVIDER_ID } from "@opengeni/config";
import { readResponseJsonBounded } from "@opengeni/network";
import {
  DEFAULT_IDLE_CUTOFF_MS,
  type SubscriptionCoreAdapter,
  type SubscriptionCoreConnectionRead,
  type SubscriptionQuota,
} from "@opengeni/subscriptions";
import { subscriptionCoreDefaultErrors } from "./subscription-core/errors";
import type { SubscriptionCoreProvider } from "./subscription-core/provider";

export const SUBSCRIPTION_CORE_CURSOR_PROVIDER = "cursor";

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
  // Only a refused request says an account is out; the reading below is for display.
  quotaWindows: false,
};

/** The address Cursor's own apps read. It is undocumented, so it can change or end. */
export const CURSOR_USAGE_URL =
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
export const CURSOR_MONTH_WINDOW_ID = "month";
const USAGE_DEADLINE_MS = 4_000;

async function fetchCursorUsage(
  read: SubscriptionCoreConnectionRead<CursorCredential>,
): Promise<unknown> {
  const { credential } = await read.getToken();
  const signal = AbortSignal.timeout(USAGE_DEADLINE_MS);
  const response = await read.fetch(CURSOR_USAGE_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential.apiKey}`,
      "content-type": "application/json",
      "connect-protocol-version": "1",
    },
    body: "{}",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Cursor's usage could not be read");
  }
  return await readResponseJsonBounded<unknown>(response, 64 * 1024, "Cursor usage", { signal });
}

/**
 * What is used of the month's two allowances: one for Cursor's own models and
 * Grok, one for other makers' models.
 * The status stays unknown on purpose: an undocumented number never decides
 * whether an account is used. Cursor's own refusal does.
 */
export function decodeCursorUsage(input: {
  response: unknown;
  observedAt: number;
  refreshGeneration: number;
}): SubscriptionQuota | null {
  const { planUsage, billingCycleEnd } = (input.response ?? {}) as {
    planUsage?: { autoPercentUsed?: unknown; apiPercentUsed?: unknown } | null;
    billingCycleEnd?: unknown;
  };
  const percent = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const own = percent(planUsage?.autoPercentUsed);
  if (own === null) return null;
  const others = percent(planUsage?.apiPercentUsed);
  const end = typeof billingCycleEnd === "string" ? Number(billingCycleEnd) : NaN;
  const window = (id: string, usedPercent: number) => ({
    id,
    usedPercent,
    resetsAt: Number.isSafeInteger(end) && end > 0 ? end : null,
    status: "unknown" as const,
  });
  return {
    windows: [
      window(CURSOR_MONTH_WINDOW_ID, own),
      ...(others === null ? [] : [window("month_other_models", others)]),
    ],
    modelCooldowns: {},
    exhaustedUntil: null,
    exhaustedKind: null,
    revision: 0,
    observedAt: input.observedAt,
    observedRefreshGeneration: input.refreshGeneration,
    source: "usage_endpoint",
  };
}

const adapter: SubscriptionCoreAdapter<CursorCredential> = {
  provider: SUBSCRIPTION_CORE_CURSOR_PROVIDER,
  displayName: "Cursor",
  personalOnly: true,
  verifiedModelIds: cursorVerifiedModelIds,
  capabilities,
  capabilitiesFor: () => capabilities,
  credentialKind: "oauth",
  quotaKind: "usage_windows",
  fetchUsage: fetchCursorUsage,
  decodeQuota: decodeCursorUsage,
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
