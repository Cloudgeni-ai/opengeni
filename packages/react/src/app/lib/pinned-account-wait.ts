import type { ChatSession as Session, SessionEvent } from "@opengeni/sdk";

import { currentCapacityWait, waitEventProvider } from "./usage-limit-wait";

/**
 * Waits on the account a person chose for this chat. Placement honours an
 * explicit choice and never moves the turn to another account, whatever the
 * model (subscription design D-24, D-46), so the way to continue sooner is
 * to switch the chat back to automatic account choice.
 */
export const PINNED_ACCOUNT_WAIT_REASONS: ReadonlySet<string> = new Set([
  "pinned_account_unavailable",
  "pinned_account_disabled",
  "pinned_account_ineligible",
]);

export type PinnedAccountWait = {
  /** The waiting turn's subscription provider (`codex`, `claude`, `xai`, `antigravity`). */
  provider: string;
  reason: "pinned_account_unavailable" | "pinned_account_disabled" | "pinned_account_ineligible";
  /** When the pinned account is expected to have room again, if known. */
  resetsAt: string | null;
};

/**
 * The pinned-account wait this chat's active turn is parked on, from its
 * newest capacity-wait event. Null when the chat is not waiting, or waits for
 * another reason (a busy pool keeps its own guidance).
 */
export function pinnedAccountWait(
  session: Pick<Session, "status" | "activeTurnId">,
  events: readonly SessionEvent[],
): PinnedAccountWait | null {
  const latest = currentCapacityWait(session, events);
  if (!latest) return null;
  const payload = (latest.payload ?? {}) as Record<string, unknown>;
  const reason = payload.waitReason;
  if (typeof reason !== "string" || !PINNED_ACCOUNT_WAIT_REASONS.has(reason)) return null;
  const provider = waitEventProvider(latest);
  if (!provider) return null;
  // A later reclassification records the reset as `earliestResetAt`.
  const reset = payload.earliestResetAt ?? payload.resetsAt;
  return {
    provider,
    reason: reason as PinnedAccountWait["reason"],
    resetsAt: typeof reset === "string" && !Number.isNaN(Date.parse(reset)) ? reset : null,
  };
}
