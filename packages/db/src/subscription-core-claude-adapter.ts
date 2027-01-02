/**
 * Claude (provider id `claude`) on the shared subscription core: the adapter
 * that supplies every Claude-specific input to the provider-neutral runtime
 * (credential codec for OAuth and setup tokens, OAuth refresh, relogin
 * classification, health policy, exact cache lifetime, capability flags),
 * the decoding of Claude usage into the shared quota model, and the database
 * binding.
 *
 * Core credential plaintext (the format the Claude cutover maps legacy rows
 * to): the same `ClaudeSubscriptionCredential` JSON object the legacy
 * `claude_subscription_credentials` table stores,
 * `{ version: 1, token, identity: { accountUuid, deviceId }, oauth? }`. A
 * credential with `oauth` has the format `claude_oauth_v1` and renews
 * through the OAuth refresh; one without it is a pasted setup token
 * (`claude_setup_token_v1`), which never renews: once Claude refuses it the
 * shared refresh marks the connection needs-relogin. The format is derived
 * from the decoded secret (`credential.format`) whenever the core decides
 * renewal; the stored `credential_format` column is informational only
 * (the cutover records `claude_oauth_v1` / `claude_setup_token_v1`, the
 * shared connect and reconnect writers record the envelope version `v1`)
 * and is never passed to `capabilitiesFor`. `provider_account_id` is
 * the Claude account UUID, else the `oauth:`/`setup:` HMAC id the writers
 * already derive; setup tokens report no email or plan.
 *
 * The binding is not in the provider registry until the Claude drained
 * cutover adds the SQL registry row with it (design 5.3, C3): until then
 * every shared runtime refuses it, and the worker never reaches it without
 * the `claude` cutover receipt.
 */
import { ClaudeSubscriptionCredential } from "@opengeni/config";
import {
  CLAUDE_SUBSCRIPTION_PROVIDER_IDS,
  claudeSubscriptionModelIdForms,
  withoutClaudeCode,
  isClaudeSubscriptionModelId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import { fetchWithinRotation, type SubscriptionCoreAdapter } from "@opengeni/subscriptions";
import {
  claudeRefreshedCredential,
  ClaudeSubscriptionReconnectRequired,
  requestClaudeProfilePlan,
  requestClaudeTokenRefresh,
} from "./subscription-core-claude-oauth";
import { subscriptionCoreDefaultErrors } from "./subscription-core/errors";
import type { SubscriptionCoreProvider } from "./subscription-core/provider";
import {
  decodeSubscriptionCoreClaudeUsage,
  fetchSubscriptionCoreClaudeUsage,
  subscriptionCoreClaudeUsageConfirmsAvailability,
  subscriptionCoreClaudeUsageLimitsCleared,
  subscriptionCoreClaudeUsageRequestedAt,
  subscriptionCoreClaudeUsageEndsClaimedBlock,
} from "./subscription-core-claude-usage";
import { type SubscriptionCoreClaudeCredential } from "./subscription-core-claude-quota";
import {
  SUBSCRIPTION_CORE_CLAUDE_UNKNOWN_RESET_MS,
  SUBSCRIPTION_CORE_CLAUDE_RATE_LIMIT_FALLBACK_MS,
} from "./subscription-core-claude-quota";

/** Claude's provider id on the shared core and in the legacy tables. */
export const SUBSCRIPTION_CORE_CLAUDE_PROVIDER = "claude";
/** The credential format of an OAuth sign-in, which renews (derived from the decoded secret). */
export const SUBSCRIPTION_CORE_CLAUDE_OAUTH_FORMAT = "claude_oauth_v1";
/** The credential format of a pasted setup token, which never renews. */
export const SUBSCRIPTION_CORE_CLAUDE_SETUP_TOKEN_FORMAT = "claude_setup_token_v1";
/** Refresh this long before the OAuth token expires (the legacy resolver's margin). */
export const SUBSCRIPTION_CORE_CLAUDE_REFRESH_WINDOW_MS = 60 * 1000;
/** An OAuth credential always records its expiry; this bounds one that somehow does not. */
export const SUBSCRIPTION_CORE_CLAUDE_REFRESH_FALLBACK_MS = 60 * 60 * 1000;
/** How long an account rests for a model Claude says its plan does not include. */
export const SUBSCRIPTION_CORE_CLAUDE_ENTITLEMENT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/**
 * The prompt-cache lifetime Opengeni sends on Claude requests (`cacheTtl:
 * "5m"`), declared as an exact TTL (SUB-STICK-04). Anthropic documents the
 * default cache lifetime as 5 minutes, refreshed each time the cached
 * content is used (https://platform.claude.com/docs/en/build-with-claude/prompt-caching).
 */
export const SUBSCRIPTION_CORE_CLAUDE_CACHE_TTL_MS = 5 * 60 * 1000;
/**
 * The legacy product model id prefixes of Claude subscription models
 * (`claudeProviderId`), which the catalog still emits. Every Claude
 * subscription model is also named `claude/<upstream>`; all forms are one
 * model (`claudeSubscriptionModelIdForms`).
 */
export const SUBSCRIPTION_CORE_CLAUDE_MODEL_PREFIXES = [
  "organization-claude-subscription",
  "workspace-claude-subscription",
] as const;

const RELOGIN_TEXT = "Claude sign-in expired or was revoked. Sign in again in Models.";

export type SubscriptionCoreClaudeAdapterDeps = {
  /** The fetch the OAuth refresh uses (tests inject a scripted upstream). */
  fetch?: typeof fetch;
  now?: () => number;
};

/** Decode the stored plaintext; fixed texts, never echoing the plaintext. */
export function decodeSubscriptionCoreClaudeCredential(
  plaintext: string,
): SubscriptionCoreClaudeCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    // No cause: a JSON.parse message quotes the plaintext it failed on.
    throw new Error("A core Claude credential is not valid JSON");
  }
  const result = ClaudeSubscriptionCredential.safeParse(parsed);
  if (!result.success) {
    throw new Error("A core Claude credential does not hold the expected token object");
  }
  return result.data;
}

/** Encode a credential as the stored plaintext (the legacy object, field order kept). */
export function encodeSubscriptionCoreClaudeCredential(
  credential: SubscriptionCoreClaudeCredential,
): string {
  const parsed = ClaudeSubscriptionCredential.safeParse(credential);
  if (!parsed.success) throw new Error("A core Claude credential cannot be encoded");
  const { version, token, identity, oauth } = parsed.data;
  return JSON.stringify({ version, token, identity, ...(oauth ? { oauth } : {}) });
}

export function subscriptionCoreClaudeAdapter(
  deps: SubscriptionCoreClaudeAdapterDeps = {},
): SubscriptionCoreAdapter<SubscriptionCoreClaudeCredential> {
  const now = deps.now ?? Date.now;
  const capabilities = {
    autoRenews: true,
    // Limit reset grants the provider offers some plans, claimed on request
    // (`subscription-core-claude-limit-resets.ts`).
    resetCredits: true,
    // Claude's paid overage is the provider's own setting, read from its
    // usage reports (`decodeSubscriptionCoreClaudeQuota`), not a consent
    // Opengeni stores per connection.
    extraCredits: false,
    modelEntitlements: false,
    realtime: false,
    fundsMedia: false,
    apps: false,
    remoteCompaction: false,
    quotaWindows: true,
  };
  const setupTokenCapabilities = { ...capabilities, autoRenews: false };
  return {
    provider: SUBSCRIPTION_CORE_CLAUDE_PROVIDER,
    displayName: "Claude",
    capabilities,
    // Only an OAuth sign-in renews. Any other stored format, including one
    // this binary does not know, is never refreshed (fail closed).
    capabilitiesFor: (format) =>
      format === SUBSCRIPTION_CORE_CLAUDE_OAUTH_FORMAT ? capabilities : setupTokenCapabilities,
    credentialKind: "oauth",
    quotaKind: "usage_windows",
    // Workspace model policy treats every Claude subscription provider id as
    // one provider (`evaluateWorkspaceModelPolicy`), whichever form a model
    // or a stored policy uses.
    modelPolicyProviderId: SUBSCRIPTION_CORE_CLAUDE_MODEL_PREFIXES[0],
    modelPolicyProviderIdsFor: subscriptionCoreClaudeModelPolicyProviderIds,
    modelIdFormsFor: (modelId) =>
      // Claude Code runs the same model of the same account, so that model's
      // access and limits hold for it.
      isClaudeSubscriptionModelId(modelId)
        ? [
            ...new Set(
              [modelId, withoutClaudeCode(modelId)].flatMap(claudeSubscriptionModelIdForms),
            ),
          ]
        : null,
    cacheFacts: { kind: "exact_ttl", ttlMs: SUBSCRIPTION_CORE_CLAUDE_CACHE_TTL_MS },
    health: {
      // Refresh proves token renewal, not permission to make model requests.
      // Do not return a refused account to rotation until it is reconnected.
      forbiddenQuarantineMs: null,
      entitlementCooldownMs: SUBSCRIPTION_CORE_CLAUDE_ENTITLEMENT_COOLDOWN_MS,
      rateLimitFallbackMs: SUBSCRIPTION_CORE_CLAUDE_RATE_LIMIT_FALLBACK_MS,
      exhaustedFallbackMs: SUBSCRIPTION_CORE_CLAUDE_UNKNOWN_RESET_MS,
    },
    credential: {
      decode: decodeSubscriptionCoreClaudeCredential,
      encode: encodeSubscriptionCoreClaudeCredential,
      expiry: (credential) => (credential.oauth ? new Date(credential.oauth.expiresAt) : null),
      format: (credential) =>
        credential.oauth
          ? SUBSCRIPTION_CORE_CLAUDE_OAUTH_FORMAT
          : SUBSCRIPTION_CORE_CLAUDE_SETUP_TOKEN_FORMAT,
    },
    refresh: {
      windowMs: SUBSCRIPTION_CORE_CLAUDE_REFRESH_WINDOW_MS,
      fallbackMs: SUBSCRIPTION_CORE_CLAUDE_REFRESH_FALLBACK_MS,
      async rotate(credential, call) {
        // A setup token has no refresh token: never called for its format,
        // and refused as a relogin if it were.
        if (!credential.oauth) throw new ClaudeSubscriptionReconnectRequired();
        // Claude's refresh reports no plan: read it from the profile with the
        // current token, before the refresh. Once Anthropic rotates the
        // refresh token nothing fallible may run before it is persisted.
        // Unknown (no scope, an expired token, any failure): the recorded
        // plan stays.
        const send = fetchWithinRotation(deps.fetch ?? globalThis.fetch, call);
        const planType = await requestClaudeProfilePlan(
          credential.token,
          credential.oauth.scopes,
          send,
        );
        // The OAuth call has its own deadline and classifies a revoked grant
        // as ClaudeSubscriptionReconnectRequired, anything else as retryable.
        const tokens = await requestClaudeTokenRefresh(credential, send);
        const rotated = claudeRefreshedCredential(credential, tokens, now());
        return { ...rotated, planType };
      },
      reloginMessage(error) {
        return error instanceof ClaudeSubscriptionReconnectRequired ? error.message : null;
      },
    },
    reloginText: (message) => (message.trim().length > 0 ? message : RELOGIN_TEXT),
    // Usage reads and their decoding live in `subscription-core-claude-usage.ts` (C2a).
    fetchUsage: (read) => fetchSubscriptionCoreClaudeUsage(read),
    decodeQuota: (input) => decodeSubscriptionCoreClaudeUsage(input),
    // A usage reading may omit a window that still runs: keep it (design 5.3).
    usageReadingsComplete: false,
    // The usage endpoint is authoritative for the plan limits it reports:
    // Anthropic can reset a limit before the reset a refused request
    // reported. A reading that reports each account window below the limit,
    // or explicitly without one (a verified Ultra plan has no five-hour
    // window), ends, before that stale reset, each stored block whose claimed limits
    // (`QuotaBlockClaim`) it reports below the limit; an unclaimed block
    // runs to its own end.
    usageReadEndsQuotaExhaustion: true,
    usageReadConfirmsAvailability: (response) =>
      subscriptionCoreClaudeUsageConfirmsAvailability(response),
    usageReadEndsClaimedBlock: (response) => subscriptionCoreClaudeUsageEndsClaimedBlock(response),
    usageReadRequestedAt: (response) => subscriptionCoreClaudeUsageRequestedAt(response),
    usageReadLimitsCleared: (response) => subscriptionCoreClaudeUsageLimitsCleared(response),
  };
}

/**
 * The workspace-policy provider ids of a Claude product model: every Claude
 * subscription provider id, which workspace model policy evaluates as one
 * provider, so the answer is the same for every id form and any form of
 * accepted policy matches. Other ids get the organization id alone.
 */
export function subscriptionCoreClaudeModelPolicyProviderIds(modelId: string): readonly string[] {
  return isClaudeSubscriptionModelId(modelId)
    ? CLAUDE_SUBSCRIPTION_PROVIDER_IDS
    : [SUBSCRIPTION_CORE_CLAUDE_MODEL_PREFIXES[0]];
}

/** Claude's database binding on the shared core. */
export function subscriptionCoreClaudeProvider(
  deps: SubscriptionCoreClaudeAdapterDeps = {},
): SubscriptionCoreProvider<SubscriptionCoreClaudeCredential> {
  return {
    adapter: subscriptionCoreClaudeAdapter(deps),
    // Claude has no remote compaction state.
    sessionCompactionLock: null,
    errors: subscriptionCoreDefaultErrors("Claude"),
    settings: { primaryColumn: "claude_primary_connection_id" },
  };
}

/** The Claude binding (the production refresh call). */
export const SUBSCRIPTION_CORE_CLAUDE: SubscriptionCoreProvider<SubscriptionCoreClaudeCredential> =
  subscriptionCoreClaudeProvider();
