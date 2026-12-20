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
 * What a worker's parent is told the wait is about: the wait's own
 * explanation, or, for a model this workspace does not allow, that reason.
 * Without it the parent's notice would read as a busy pool that resumes by
 * itself, while only switching the worker's model (or allowing the model)
 * ends this wait.
 */
export function capacityWaitParentExplanation(
  reason: string,
  name: string,
  account?: SubscriptionWaitAccount,
): string | undefined {
  return subscriptionCapacityWaitHasOwnExplanation(reason) || reason === "model_not_allowed"
    ? (subscriptionCapacityWaitReasonText(reason, name, account) ?? undefined)
    : undefined;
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
 * Notices name a time only for a real reset (a usage window or rate limit an
 * account reports), never for the time of the next check (a quarantined
 * account's retry, a model list's expiry): that moves at every check and is
 * no promise. Each audience is told again only when what it can act on
 * changes: the reason, the explanation, or the real reset (later than it was
 * told, passed without capacity, newly known or no longer known). A person's
 * notification for a wait only a person can end names the action instead of
 * a time (`capacityWaitPersonNoticeNeedsRestating`).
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
  /**
   * The real reset agents (a worker's parent, the timeline's waiting event)
   * are told (`capacityWaitRealReset`), never a recheck time.
   */
  resetsAt: Date | null;
  /** The reset the person's notification names (`capacityWaitShownReset`). */
  shownResetsAt: Date | null;
};

/** A reset an account reported that is still ahead; null otherwise. */
export function capacityWaitRealReset(earliestResetAt: Date | null, now: Date): Date | null {
  return earliestResetAt && earliestResetAt.getTime() > now.getTime() ? earliestResetAt : null;
}

/**
 * The reset a person is shown: a real reset that is still ahead, and none for
 * a wait only a person can end, since no time ends it.
 */
export function capacityWaitShownReset(
  waitReason: string,
  earliestResetAt: Date | null,
  now: Date,
): Date | null {
  if (subscriptionCapacityWaitNeedsAction(waitReason)) return null;
  return capacityWaitRealReset(earliestResetAt, now);
}

/**
 * Null when the wait is short and resumes by itself: it ends, or is looked at
 * again, within minutes and needs no person.
 */
export function capacityWaitAttention(input: {
  waitReason: string;
  earliestResetAt: Date | null;
  healthRetryAt: Date | null;
  now: Date;
}): CapacityWaitAttention | null {
  const endsOrRechecksAt = isProviderCapacityWaitReason(input.waitReason)
    ? input.earliestResetAt
    : (input.earliestResetAt ?? input.healthRetryAt ?? null);
  const long =
    subscriptionCapacityWaitNeedsAction(input.waitReason) ||
    endsOrRechecksAt === null ||
    endsOrRechecksAt.getTime() - input.now.getTime() >= CAPACITY_WAIT_ATTENTION_AFTER_MS;
  return long
    ? {
        resetsAt: capacityWaitRealReset(input.earliestResetAt, input.now),
        shownResetsAt: capacityWaitShownReset(input.waitReason, input.earliestResetAt, input.now),
      }
    : null;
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
 * own explanation. A wait only a person can end never names a time; a model
 * the workspace does not allow says how to continue. A chat pinned to an
 * account says so, names the account and when it has room again, and offers
 * automatic account choice as the way to continue sooner; switching the model
 * is not offered, since the pin holds. `resetsAt` is the shown reset
 * (`capacityWaitShownReset`), never a recheck time.
 */
export function capacityWaitNotificationPayload(input: {
  turnId: string;
  provider: string;
  resetsAt: Date | null;
  waitReason?: string;
  waitAccount?: SubscriptionWaitAccount;
}) {
  const name = capacityWaitProviderName(input.provider);
  const reason = input.waitReason ?? "no_eligible_capacity";
  const needsAction = subscriptionCapacityWaitNeedsAction(reason);
  const resetsAt = needsAction ? null : input.resetsAt;
  const reset = capacityWaitResetText(resetsAt);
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
    reason === "model_not_allowed"
      ? " To continue, switch the chat to another model, or ask a workspace admin to allow this model here; its waiting turn continues on the model it can use."
      : needsAction || pinned
        ? ""
        : " To continue sooner, switch the chat to another model; its waiting turn continues on that model.";
  return {
    key: capacityWaitNotificationKey(input.turnId),
    title:
      reason === "api_key_credits_exhausted"
        ? "Chat waiting for API credits"
        : reason === "model_not_allowed"
          ? "Chat's model isn't allowed here"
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
      resetsAt: resetsAt && Number.isFinite(resetsAt.getTime()) ? resetsAt.toISOString() : null,
      actionRequired: needsAction,
      pinnedAccount: pinned,
      accountLabel: input.waitAccount?.label,
      accountPersonal: input.waitAccount?.personal,
    }),
  };
}

/**
 * The open notice of a waiting turn: its key, and the reset its audience was
 * told (ISO, or null for "no reset time is known"; undefined for a marker
 * written before the notice recorded it). A person's notification also
 * records what it shows: its reason and the reset it names (undefined for a
 * marker written before it recorded them).
 */
export type CapacityWaitNoticeMarker = {
  key: string;
  resetsAt?: string | null;
  explanation?: string;
  shownReason?: string;
  shownResetsAt?: string | null;
};

export function readCapacityWaitNotice(
  metadata: Record<string, unknown> | null | undefined,
  metadataKey: string = CAPACITY_WAIT_NOTICE_KEY,
): CapacityWaitNoticeMarker | null {
  const value = metadata?.[metadataKey];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { key, resetsAt, explanation, shownReason, shownResetsAt } = value as {
    key?: unknown;
    resetsAt?: unknown;
    explanation?: unknown;
    shownReason?: unknown;
    shownResetsAt?: unknown;
  };
  if (typeof key !== "string" || key.length === 0) return null;
  const validTime = (time: unknown): time is string | null =>
    time === null || (typeof time === "string" && Number.isFinite(Date.parse(time)));
  return {
    key,
    ...(validTime(resetsAt) ? { resetsAt } : {}),
    ...(typeof explanation === "string" ? { explanation } : {}),
    ...(typeof shownReason === "string" && validTime(shownResetsAt)
      ? { shownReason, shownResetsAt }
      : {}),
  };
}

/**
 * The turn metadata marker of a notice that told its audience `resetsAt`; a
 * person's notification also records what it shows (`shown`).
 */
export function capacityWaitNoticeMarker(
  key: string,
  resetsAt: Date | null,
  explanation?: string,
  shown?: { reason: string; resetsAt: Date | null },
) {
  return {
    key,
    resetsAt: resetsAt?.toISOString() ?? null,
    ...(explanation ? { explanation } : {}),
    ...(shown
      ? { shownReason: shown.reason, shownResetsAt: shown.resetsAt?.toISOString() ?? null }
      : {}),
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

/**
 * Whether agents told about a wait (the timeline's waiting event, a worker's
 * parent) must hear its reset again: a real reset became known, now binds
 * later (to the minute), or passed without capacity (then once, as no longer
 * known). The told reset stands while it still lies ahead, even when a check
 * finds no reset for now (an account's reset is named only while its model
 * list offers the turn's model, so a list's expiry and re-read can hide and
 * show it between checks), and an earlier reset only means the turn
 * continues sooner. A marker that does not record what it told is restated.
 */
export function capacityWaitAgentNoticeNeedsRestating(
  told: CapacityWaitNoticeMarker,
  next: Date | null,
  now: Date,
): boolean {
  if (told.resetsAt === undefined) return true;
  if (told.resetsAt === null) return next !== null;
  if (next === null) return Date.parse(told.resetsAt) <= now.getTime();
  return capacityWaitNoticeNeedsRestating(told, next);
}

/**
 * Whether the person's open notification must be updated because what it
 * says changed: the wait's reason or explanation, or the reset it names
 * (by the same rule as agents, `capacityWaitAgentNoticeNeedsRestating`, over
 * the shown reset, which only a real reset moves). A marker that does not
 * record what it shows is updated once, so a notification that named a
 * recheck time stops naming it.
 */
export function capacityWaitPersonNoticeNeedsRestating(
  told: CapacityWaitNoticeMarker,
  next: { reason: string; shownResetsAt: Date | null; explanation?: string },
  now: Date,
): boolean {
  if (told.shownReason === undefined || told.shownReason !== next.reason) return true;
  if (told.explanation !== next.explanation) return true;
  return capacityWaitAgentNoticeNeedsRestating(
    { key: told.key, resetsAt: told.shownResetsAt ?? null },
    next.shownResetsAt,
    now,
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
