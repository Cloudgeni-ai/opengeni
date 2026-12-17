/**
 * Every `waitReason` a capacity wait records (`codex.capacity.waiting`,
 * `turn.capacity_waiting`, and `turn.failed` with code
 * `subscription_capacity_unavailable`). Clients word each one themselves; a
 * reason missing here is one a newer server added, which a client words
 * generically. Only ever add to these lists.
 */
export const SUBSCRIPTION_PLACEMENT_WAIT_REASONS = [
  "pinned_account_unavailable",
  "pinned_account_disabled",
  "pinned_account_ineligible",
  "no_eligible_capacity",
  "model_not_allowed",
  "compaction_provider_locked",
  "accepted_authority_unavailable",
] as const;
/** A placement wait: the pool or the chat's pinned account has no usable capacity. */
export type SubscriptionPlacementWaitReason = (typeof SUBSCRIPTION_PLACEMENT_WAIT_REASONS)[number];

/** Provider diagnoses carried by the public capacity-wait events and notices. */
export const PROVIDER_CAPACITY_WAIT_REASONS = [
  "codex_relogin_required",
  "codex_plan_no_capacity",
  "codex_rate_limited",
  "api_key_credits_exhausted",
] as const;
export type ProviderCapacityWaitReason = (typeof PROVIDER_CAPACITY_WAIT_REASONS)[number];

/** Every wait reason a server records, placement and provider alike. */
export const CAPACITY_WAIT_REASONS = [
  ...SUBSCRIPTION_PLACEMENT_WAIT_REASONS,
  ...PROVIDER_CAPACITY_WAIT_REASONS,
] as const;
export type CapacityWaitReason = (typeof CAPACITY_WAIT_REASONS)[number];

/** Why a leased account refused a turn (`turn.failed` code `subscription_account_refused`). */
export const SUBSCRIPTION_ACCOUNT_REFUSALS = [
  "sign_in",
  "forbidden",
  "entitlement",
  "access_lost",
] as const;
export type SubscriptionAccountRefusal = (typeof SUBSCRIPTION_ACCOUNT_REFUSALS)[number];

/**
 * The terminal code each core waiter's former false-resumption breaker gave
 * a turn (one per provider wait vocabulary). Waits no longer stop, but turns
 * that failed with these codes remain.
 */
export const SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES = {
  codex: "codex_capacity_recovery_exhausted",
  xai: "xai_capacity_recovery_exhausted",
  antigravity: "antigravity_capacity_recovery_exhausted",
  claude: "claude_capacity_recovery_exhausted",
} as const;

/**
 * The one account a capacity wait is about, named for people and agents: the
 * account that needs a new sign-in, or the account the chat is pinned to.
 * `label` is display text that is never an email address.
 */
export type SubscriptionWaitAccount = { label: string; personal: boolean };
/** @deprecated Use `SubscriptionWaitAccount`. */
export type SubscriptionReconnectAccount = SubscriptionWaitAccount;

export function isProviderCapacityWaitReason(reason: string): reason is ProviderCapacityWaitReason {
  return (PROVIDER_CAPACITY_WAIT_REASONS as readonly string[]).includes(reason);
}

/** Current wait guidance shared by initial parking and later reclassification.
 * These are new audit events only; never rewrite an earlier model request. */
export function providerCapacityWaitReasonText(
  reason: ProviderCapacityWaitReason,
  account?: SubscriptionWaitAccount,
): string {
  const messages: Record<ProviderCapacityWaitReason, string> = {
    codex_relogin_required: `The Codex account${account ? ` ${account.label}` : ""} needs a new sign-in. ${account?.personal ? "Its owner" : "An admin"} must reconnect it.`,
    codex_plan_no_capacity:
      "The ChatGPT plans available to this chat don’t provide Codex capacity for this model. Connect an account with access or switch to another model.",
    codex_rate_limited:
      "Codex is rate-limited. This turn continues automatically when an account has capacity again.",
    api_key_credits_exhausted:
      "The model provider is out of API credits. This chat will continue automatically when credits are available again or when you change its model.",
  };
  return messages[reason];
}

export function providerCapacityWaitNeedsAction(reason: ProviderCapacityWaitReason): boolean {
  return (
    reason === "codex_relogin_required" ||
    reason === "codex_plan_no_capacity" ||
    reason === "api_key_credits_exhausted"
  );
}
