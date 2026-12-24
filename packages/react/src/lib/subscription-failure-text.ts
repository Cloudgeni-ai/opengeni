import { modelDisplayName } from "@opengeni/sdk/model-display";
import { type OpenGeniText } from "../messages/runtime";
import { formatClockTime } from "./clock-time";

/*
 * Subscription and provider-capacity outcomes, worded on the client from
 * their stable codes. The worker records English copy in `error` (stored
 * unchanged and the text the model and other agents read); a person reads the
 * host's own wording of the same outcome, and never that recorded text: a
 * code or reason newer than this client reads as an overridable generic
 * message instead.
 *
 * Codes and parameters read here (all already on the recorded payload):
 * - `subscription_account_refused`: `refusal`, and `model` when no available
 *   subscription's plan includes the model.
 * - `subscription_capacity_unavailable`: `waitReason`.
 * - `subscription_lease_busy`: `retryable` (false once the turn stopped).
 * - `subscription_failover_exhausted`: `failoverSteps` for the model-account
 *   limit, otherwise the refusal limit.
 * - `subscription_core_unsupported`.
 * - `codex_usage_limit_reached`: `resetsAt`.
 * - `codex_included_usage_exhausted`.
 * - Capacity waits (`codex.capacity.waiting`, `turn.capacity_waiting`):
 *   `waitReason`, `actionRequired`, and for waits recorded before every wait
 *   named its reason, a `<provider>_allocator_disabled`,
 *   `<provider>_relogin_required` or `<provider>_account_forbidden` code.
 *
 * The copy names no provider: the recorded payload does not always carry
 * one, and the session already shows which model and account it runs on.
 */

type Payload = Record<string, unknown>;

function stringField(payload: Payload, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The person-facing text of a turn that failed with a subscription or capacity
 * code, or null for a code this function does not word.
 */
export function subscriptionFailureText(t: OpenGeniText, payload: Payload): string | null {
  switch (payload.code) {
    case "subscription_account_refused":
      return accountRefusalText(t, payload);
    case "subscription_capacity_unavailable": {
      const reason = stringField(payload, "waitReason");
      return (
        (reason ? (capacityFailureText(t, reason) ?? providerWaitText(t, reason)) : null) ??
        t("lib.subscriptionFailure.capacityUnavailable")
      );
    }
    case "subscription_lease_busy":
      // A retryable hold retries by itself; only the stopped chain is an outcome.
      return payload.retryable === false
        ? t("lib.subscriptionFailure.leaseBusyExhausted")
        : t("lib.subscriptionFailure.leaseBusyRetrying");
    case "subscription_failover_exhausted":
      return typeof payload.failoverSteps === "number"
        ? t("lib.subscriptionFailure.modelAccountFailoverExhausted")
        : t("lib.subscriptionFailure.failoverExhausted");
    case "subscription_core_unsupported":
      return t("lib.subscriptionFailure.coreUnsupported");
    case "codex_usage_limit_reached": {
      const resetsAt = stringField(payload, "resetsAt");
      const time = resetsAt ? formatClockTime(t, resetsAt) : "";
      return time
        ? t("lib.subscriptionFailure.usageLimitReachedResetsAt", { time })
        : t("lib.subscriptionFailure.usageLimitReached");
    }
    case "codex_included_usage_exhausted":
      return t("lib.subscriptionFailure.includedUsageExhausted");
    default:
      return null;
  }
}

function accountRefusalText(t: OpenGeniText, payload: Payload): string {
  const refusal = stringField(payload, "refusal");
  const model = stringField(payload, "model");
  // Every available subscription refused the model on its plan.
  if (refusal === "entitlement" && model) {
    return t("lib.subscriptionFailure.noSubscriptionPlanIncludesModel", {
      model: modelDisplayName(model),
    });
  }
  switch (refusal) {
    case "sign_in":
      return t("lib.subscriptionFailure.accountNeedsSignIn");
    case "forbidden":
      return t("lib.subscriptionFailure.accountRefusedRequest");
    case "entitlement":
      return t("lib.subscriptionFailure.accountPlanExcludesModel");
    case "access_lost":
      return t("lib.subscriptionFailure.accountAccessLost");
    default:
      return t("lib.subscriptionFailure.accountUnavailable");
  }
}

/** A capacity outcome that stopped the turn: the person sends a new message. */
function capacityFailureText(t: OpenGeniText, reason: string): string | null {
  switch (reason) {
    case "pinned_account_disabled":
      return t("lib.subscriptionFailure.pinnedAccountDisabled");
    case "pinned_account_unavailable":
      return t("lib.subscriptionFailure.pinnedAccountUnavailable");
    case "pinned_account_ineligible":
      return t("lib.subscriptionFailure.pinnedAccountIneligible");
    case "no_eligible_capacity":
      return t("lib.subscriptionFailure.noEligibleCapacity");
    case "model_not_allowed":
      return t("lib.subscriptionFailure.modelNotAllowed");
    case "compaction_provider_locked":
      return t("lib.subscriptionFailure.providerLocked");
    case "accepted_authority_unavailable":
      return t("lib.subscriptionFailure.acceptedAuthorityUnavailable");
    default:
      return null;
  }
}

/** Provider-specific wait reasons: one sentence whether the turn waits or stopped. */
function providerWaitText(t: OpenGeniText, reason: string): string | null {
  switch (reason) {
    case "codex_relogin_required":
      return t("lib.subscriptionFailure.codexReloginRequired");
    case "codex_plan_no_capacity":
      return t("lib.subscriptionFailure.codexPlanNoCapacity");
    case "codex_rate_limited":
      return t("lib.subscriptionFailure.codexRateLimited");
    case "api_key_credits_exhausted":
      return t("lib.subscriptionFailure.apiKeyCreditsExhausted");
    default:
      return null;
  }
}

/** A known wait reason, worded for a turn that is still waiting; null for a newer one. */
function waitReasonText(t: OpenGeniText, reason: string): string | null {
  switch (reason) {
    case "pinned_account_disabled":
      return t("lib.subscriptionFailure.pinnedAccountDisabled");
    case "pinned_account_unavailable":
      return t("lib.subscriptionFailure.waitPinnedAccountUnavailable");
    case "pinned_account_ineligible":
      return t("lib.subscriptionFailure.waitPinnedAccountIneligible");
    case "no_eligible_capacity":
      return t("lib.subscriptionFailure.waitNoEligibleCapacity");
    case "model_not_allowed":
      return t("lib.subscriptionFailure.waitModelNotAllowed");
    case "compaction_provider_locked":
      return t("lib.subscriptionFailure.waitProviderLocked");
    case "accepted_authority_unavailable":
      return t("lib.subscriptionFailure.waitAcceptedAuthorityUnavailable");
    default:
      return providerWaitText(t, reason);
  }
}

/**
 * Waits recorded before every wait named its reason identify the ones a
 * person must resolve by code alone, for any provider.
 */
export const ACTION_CAPACITY_WAIT_CODE =
  /_(?:allocator_disabled|relogin_required|account_forbidden)$/;

function actionWaitCodeText(t: OpenGeniText, code: string): string | null {
  if (code.endsWith("_allocator_disabled"))
    return t("lib.subscriptionFailure.waitAccountsTurnedOff");
  if (code.endsWith("_relogin_required"))
    return t("lib.subscriptionFailure.waitAccountNeedsSignIn");
  if (code.endsWith("_account_forbidden"))
    return t("lib.subscriptionFailure.waitAccountRefusedRequest");
  return null;
}

/**
 * The person-facing text of a turn that is waiting for capacity, from its
 * recorded `waitReason` (or, for an older wait, its code). The waiting turn
 * continues by itself unless the text says otherwise. A reason this client
 * does not know reads as a generic message, never the recorded text.
 */
export function capacityWaitText(t: OpenGeniText, payload: Payload): string {
  const reason = stringField(payload, "waitReason");
  const code = stringField(payload, "code");
  return (
    (reason ? waitReasonText(t, reason) : null) ??
    (code ? actionWaitCodeText(t, code) : null) ??
    (payload.actionRequired === true
      ? t("lib.subscriptionFailure.waitNeedsAttention")
      : t("timeline.projection.waitingForAnAccount"))
  );
}
