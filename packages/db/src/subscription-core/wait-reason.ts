import type {
  ProviderCapacityWaitReason,
  SubscriptionWaitAccount,
} from "@opengeni/contracts/subscription-capacity-wait";
import {
  automaticallyUsable,
  connectionIneligibility,
  failoverCandidateModels,
  isPinnedAccountWaitReason,
  modelPermitted,
  servableAgainAt,
  type PlacementDecision,
  type PlacementInput,
  type WaitReason,
} from "@opengeni/subscriptions";
import type { SubscriptionCoreProvider } from "./provider";

export type SubscriptionCoreWaitPresentation = {
  reason: WaitReason | ProviderCapacityWaitReason;
  earliestResetAt: Date | null;
  /** The account the wait is about: one needing a new sign-in, or the chat's pinned account. */
  waitAccount?: SubscriptionWaitAccount;
  /** Every usable candidate is blocked solely by a recorded model entitlement refusal. */
  planRefusedModelId?: string;
};

/**
 * Labels are optional and may default to an email. In a chat or a parent
 * agent's notice, name an account by a non-email label only.
 */
export function subscriptionWaitAccountLabel(label: string | null | undefined): string | null {
  const text = label?.trim().replace(/\s+/g, " ");
  return text && !text.includes("@") ? `“${text.slice(0, 80)}”` : null;
}

/**
 * The account a pinned wait is about: the session's explicit choice, named
 * by its label when it has a non-email one. Unnamed otherwise, or when the
 * pinned account is gone.
 */
function pinnedWaitAccount(input: PlacementInput): SubscriptionWaitAccount | undefined {
  const binding = input.session.binding;
  if (binding?.choice !== "explicit" || !binding.connectionId) return undefined;
  const connection = input.connections.find((each) => each.id === binding.connectionId);
  const label = subscriptionWaitAccountLabel(connection?.label);
  return connection && label
    ? { label, personal: connection.ownership.kind === "personal" }
    : undefined;
}

/**
 * What accounts whose plan lacks a model mean for a wait, or null when there
 * are none. `refusedModelId` is the session's model when every account the turn
 * may use was refused it, and any other model it may fall back to, for that
 * reason alone; an account that is also out of usage or signed out proves
 * nothing. `earliestResetAt` leaves those rests out: their end gives no account
 * the model.
 */
function planRefusals(
  input: PlacementInput,
): { refusedModelId: string | null; earliestResetAt: number | null } | null {
  const binding = input.session.binding;
  const pinned = binding?.choice === "explicit" ? binding.connectionId : null;
  const models = failoverCandidateModels(input).filter((model) => modelPermitted(input, model));
  let found = false;
  let preferredRefused = false;
  let onlyPlans = true;
  let earliestResetAt: number | null = null;
  for (const connection of input.connections) {
    if (pinned ? pinned !== connection.id : !automaticallyUsable(input, connection)) continue;
    for (const model of models) {
      const reasons = connectionIneligibility(input, connection, model);
      // A model of another provider, or one a policy keeps off this account.
      if (
        reasons.some((reason) => !["model_cooling_down", "unhealthy", "exhausted"].includes(reason))
      )
        continue;
      if (
        reasons.includes("model_cooling_down") &&
        connection.quota?.modelCooldownCauses?.[model]?.cause === "entitlement"
      ) {
        found = true;
        if (reasons.length > 1) onlyPlans = false;
        else if (model === input.session.preferredModelId) preferredRefused = true;
        continue;
      }
      onlyPlans = false;
      const at = servableAgainAt(input, connection, model);
      if (typeof at === "number" && (earliestResetAt === null || at < earliestResetAt))
        earliestResetAt = at;
    }
  }
  if (!found) return null;
  return {
    refusedModelId: onlyPlans && preferredRefused ? input.session.preferredModelId : null,
    earliestResetAt,
  };
}

/** Explain a wait using the same scoped world that produced the decision. */
export function projectSubscriptionCoreWait(
  input: PlacementInput,
  decision: Extract<PlacementDecision, { kind: "wait" }>,
  provider: SubscriptionCoreProvider,
): SubscriptionCoreWaitPresentation {
  const refusals = provider.projectWait ? null : planRefusals(input);
  const resetAt = refusals ? refusals.earliestResetAt : decision.earliestResetAt;
  const presentation: SubscriptionCoreWaitPresentation = provider.projectWait?.(
    input,
    decision,
  ) ?? {
    reason: decision.reason,
    earliestResetAt: resetAt === null ? null : new Date(resetAt),
    ...(refusals?.refusedModelId ? { planRefusedModelId: refusals.refusedModelId } : {}),
  };
  if (presentation.waitAccount || !isPinnedAccountWaitReason(presentation.reason))
    return presentation;
  const waitAccount = pinnedWaitAccount(input);
  return waitAccount ? { ...presentation, waitAccount } : presentation;
}
