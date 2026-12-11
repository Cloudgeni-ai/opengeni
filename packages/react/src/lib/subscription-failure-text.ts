import { modelDisplayName } from "@opengeni/sdk/model-display";
import { type OpenGeniText } from "../messages/runtime";
import { formatClockTime } from "./format";

/*
 * Subscription and provider-capacity outcomes, worded on the client from
 * their stable codes. The worker records English copy in `error` (stored
 * unchanged and the text the model and other agents read); a person reads the
 * host's own wording of the same outcome. Each mapping returns null for a
 * sub-reason it does not know, so the recorded text still shows for anything
 * newer than this client.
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
 *
 * The copy names no provider: the recorded payload does not carry one, and
 * the session already shows which model and account it runs on.
 */

type Payload = Record<string, unknown>;

function stringField(payload: Payload, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The person-facing text of a turn that failed with a subscription or capacity code, or null. */
export function subscriptionFailureText(t: OpenGeniText, payload: Payload): string | null {
  switch (payload.code) {
    case "subscription_account_refused":
      return accountRefusalText(t, payload);
    case "subscription_capacity_unavailable": {
      const reason = stringField(payload, "waitReason");
      return reason ? (capacityFailureText(t, reason) ?? providerWaitText(t, reason)) : null;
    }
    case "subscription_lease_busy":
      // A retryable hold retries by itself; only the stopped chain is an outcome.
      return payload.retryable === false ? t("lib.subscriptionFailure.leaseBusyExhausted") : null;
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

function accountRefusalText(t: OpenGeniText, payload: Payload): string | null {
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
      return null;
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
    default:
      return null;
  }
}

/**
 * The person-facing text of a turn that is waiting for subscription capacity,
 * from its recorded `waitReason`, or null for a reason this client does not
 * know. The waiting turn continues by itself unless the text says otherwise.
 */
export function subscriptionCapacityWaitText(t: OpenGeniText, payload: Payload): string | null {
  const reason = stringField(payload, "waitReason");
  switch (reason) {
    case null:
      return null;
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
