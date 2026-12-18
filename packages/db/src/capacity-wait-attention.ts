import { platformNotificationOrigin } from "@opengeni/contracts";
import {
  isProviderCapacityWaitReason,
  providerCapacityWaitNeedsAction,
  providerCapacityWaitReasonText,
  type SubscriptionWaitAccount,
} from "@opengeni/contracts/subscription-capacity-wait";
import {
  isPinnedAccountWaitReason,
  subscriptionCapacityWaitNeedsAction as baseWaitNeedsAction,
  subscriptionCapacityWaitReasonText as baseWaitReasonText,
} from "@opengeni/subscriptions";

export { isPinnedAccountWaitReason };

/**
 * The same wait guidance for worker events, parent notices and the inbox.
 * `account` is the account the wait is about (a reconnect, or a pinned
 * account); `resetText` only for a pinned account's notice (see the base).
 */
export function subscriptionCapacityWaitReasonText(
  reason: string,
  name: string,
  account?: SubscriptionWaitAccount,
  resetText?: string | null,
): string | null {
  return isProviderCapacityWaitReason(reason)
    ? providerCapacityWaitReasonText(reason, account)
    : baseWaitReasonText(reason, name, account, resetText);
}

export function subscriptionCapacityWaitNeedsAction(reason: string): boolean {
  return isProviderCapacityWaitReason(reason)
    ? providerCapacityWaitNeedsAction(reason)
    : baseWaitNeedsAction(reason);
}

/**
 * Whether a wait's explanation is its own, not the busy pool's: a provider
 * diagnosis, or a wait on the chat's pinned account. Its notices and timeline
 * event carry that explanation, and a changed one is restated.
 */
export function subscriptionCapacityWaitHasOwnExplanation(reason: string): boolean {
  return isProviderCapacityWaitReason(reason) || isPinnedAccountWaitReason(reason);
}

/**
 * When a subscription capacity wait needs a person's (or a parent agent's)
 * attention, and the notices that tell them.
 *
 * A short wait (capacity returns within minutes) resumes by itself and stays
 * quiet. A long one, whose reset is far away, unknown, or that only a person
 * can fix, is announced once when it is armed: a worker's parent gets a
 * `child_waiting_capacity` notice, and a top-level chat's person gets an inbox
 * notification. Both carry the reset time and say how to continue sooner
 * (switch the chat's model, which releases the waiting turn onto it; for a
 * chat pinned to one account, switch it back to automatic account choice,
 * because placement keeps a pinned turn on its account whatever its model).
 * The person's notification never keeps promising a time that no longer
 * holds: when a later check finds the reset later than it said (its time
 * passed without capacity, or a longer limit binds) or unknown, the same
 * notification is updated in place (`capacityWaitNoticeNeedsRestating`).
 */
export const CAPACITY_WAIT_ATTENTION_AFTER_MS = 15 * 60_000;

/** Turn metadata recording the person's open capacity-wait notification. */
export const CAPACITY_WAIT_NOTICE_KEY = "capacityWaitNoticeV1";
/**
 * Turn metadata recording the reset a worker's parent was last told in a
 * `child_waiting_capacity` notice (the same marker shape, keyed by the
 * notice's dedupe key). Nothing is withdrawn for it when the wait ends.
 */
export const CAPACITY_WAIT_PARENT_NOTICE_KEY = "capacityWaitParentNoticeV1";

export type CapacityWaitAttention = {
  /** When capacity is expected back, when anything says so. */
  resetsAt: Date | null;
};

/** Null when the wait is short and resumes by itself. */
export function capacityWaitAttention(input: {
  waitReason: string;
  earliestResetAt: Date | null;
  healthRetryAt: Date | null;
  now: Date;
}): CapacityWaitAttention | null {
  const resetsAt = isProviderCapacityWaitReason(input.waitReason)
    ? input.earliestResetAt
    : (input.earliestResetAt ?? input.healthRetryAt ?? null);
  const long =
    subscriptionCapacityWaitNeedsAction(input.waitReason) ||
    resetsAt === null ||
    resetsAt.getTime() - input.now.getTime() >= CAPACITY_WAIT_ATTENTION_AFTER_MS;
  return long ? { resetsAt } : null;
}

export function capacityWaitProviderName(provider: string): string {
  if (provider === "api_key") return "model provider";
  if (provider === "codex") return "Codex";
  if (provider === "xai") return "xAI";
  if (provider === "antigravity") return "Antigravity";
  if (provider === "claude") return "Claude";
  return provider;
}

/** `2026-11-09 06:54 UTC`: the reset time as people read it. */
export function capacityWaitResetText(resetsAt: Date | string | null): string | null {
  if (resetsAt === null) return null;
  const date = typeof resetsAt === "string" ? new Date(resetsAt) : resetsAt;
  if (!Number.isFinite(date.getTime())) return null;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function capacityWaitNotificationKey(turnId: string): string {
  return `capacity-wait:${turnId}`;
}

/**
 * The person's inbox notification for a top-level chat's long capacity wait.
 * A busy pool says plainly that the message will be answered as soon as an
 * account has room, and names a time only when placement knows the earliest
 * reset of an account that can serve the turn. Any other reason keeps its
 * own explanation. A chat pinned to an account says so, names the account and
 * when it has room again, and offers automatic account choice as the way to
 * continue sooner; switching the model is not offered, since the pin holds.
 */
export function capacityWaitNotificationPayload(input: {
  turnId: string;
  provider: string;
  resetsAt: Date | null;
  waitReason?: string;
  waitAccount?: SubscriptionWaitAccount;
}) {
  const name = capacityWaitProviderName(input.provider);
  const reset = capacityWaitResetText(input.resetsAt);
  const reason = input.waitReason ?? "no_eligible_capacity";
  const pinned = isPinnedAccountWaitReason(reason);
  // A pinned account's sentence names its reset itself.
  const namesReset = reason === "pinned_account_unavailable";
  const explained =
    reason === "no_eligible_capacity"
      ? null
      : subscriptionCapacityWaitReasonText(
          reason,
          name,
          input.waitAccount,
          namesReset ? reset : null,
        );
  const status = explained
    ? `${explained}${reset && !namesReset ? ` Expected around ${reset}.` : ""}`
    : `${input.provider === "codex" ? "No Codex subscription can serve this turn right now." : `All ${name} subscriptions are busy.`} Your message will be answered as soon as one has room${reset ? `, expected around ${reset}` : ""}.`;
  const sooner =
    subscriptionCapacityWaitNeedsAction(reason) || pinned
      ? ""
      : " To continue sooner, switch the chat to another model; its waiting turn continues on that model.";
  return {
    key: capacityWaitNotificationKey(input.turnId),
    title:
      reason === "api_key_credits_exhausted"
        ? "Chat waiting for API credits"
        : pinned
          ? `Chat waiting for its pinned ${name} account`
          : `Chat waiting for ${name} capacity`,
    body: `${status}${sooner}`,
    urgency: "normal" as const,
    replaced: false,
    origin: platformNotificationOrigin("capacity_wait", {
      turnId: input.turnId,
      provider: input.provider,
      reason,
      resetsAt:
        input.resetsAt && Number.isFinite(input.resetsAt.getTime())
          ? input.resetsAt.toISOString()
          : null,
      actionRequired: subscriptionCapacityWaitNeedsAction(reason),
      pinnedAccount: pinned,
      accountLabel: input.waitAccount?.label,
      accountPersonal: input.waitAccount?.personal,
    }),
  };
}

/**
 * The open notification of a waiting turn: its key, and the reset it told
 * the person (ISO, or null for "no reset time is known"). `resetsAt` is
 * undefined for a marker written before the notice recorded it.
 */
export type CapacityWaitNoticeMarker = {
  key: string;
  resetsAt?: string | null;
  explanation?: string;
};

export function readCapacityWaitNotice(
  metadata: Record<string, unknown> | null | undefined,
  metadataKey: string = CAPACITY_WAIT_NOTICE_KEY,
): CapacityWaitNoticeMarker | null {
  const value = metadata?.[metadataKey];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { key, resetsAt, explanation } = value as {
    key?: unknown;
    resetsAt?: unknown;
    explanation?: unknown;
  };
  if (typeof key !== "string" || key.length === 0) return null;
  return {
    key,
    ...(resetsAt === null || (typeof resetsAt === "string" && Number.isFinite(Date.parse(resetsAt)))
      ? { resetsAt }
      : {}),
    ...(typeof explanation === "string" ? { explanation } : {}),
  };
}

/** The turn metadata marker of a notification that told the person `resetsAt`. */
export function capacityWaitNoticeMarker(key: string, resetsAt: Date | null, explanation?: string) {
  return {
    key,
    resetsAt: resetsAt?.toISOString() ?? null,
    ...(explanation ? { explanation } : {}),
  } satisfies CapacityWaitNoticeMarker;
}

/**
 * Whether the person's open notification, which told them `stated`, must be
 * updated for a wait now expected to end at `next`. It must when the wait
 * now ends later than it said (to the minute it shows), including after its
 * time passed without capacity, when the reset became unknown or known, and
 * when the marker does not record what it said. An earlier reset keeps it:
 * the turn then continues before the time it named.
 */
export function capacityWaitNoticeNeedsRestating(
  stated: CapacityWaitNoticeMarker,
  next: Date | null,
): boolean {
  if (stated.resetsAt === undefined) return true;
  if (stated.resetsAt === null || next === null)
    return stated.resetsAt !== (next?.toISOString() ?? null);
  return (
    next.getTime() > Date.parse(stated.resetsAt) &&
    capacityWaitResetText(next) !== capacityWaitResetText(stated.resetsAt)
  );
}

export function withoutCapacityWaitNotice(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (!(CAPACITY_WAIT_NOTICE_KEY in metadata)) return metadata;
  const next = { ...metadata };
  delete next[CAPACITY_WAIT_NOTICE_KEY];
  return next;
}

/** The event row (without sequence) withdrawing an open notice, if any. */
export function capacityWaitNoticeWithdrawal(
  metadata: Record<string, unknown> | null | undefined,
): { type: "session.notification.withdrawn"; payload: { key: string } } | null {
  const notice = readCapacityWaitNotice(metadata);
  return notice ? { type: "session.notification.withdrawn", payload: { key: notice.key } } : null;
}
