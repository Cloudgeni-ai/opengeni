import type { ChatSession as Session, SessionEvent } from "@opengeni/sdk";

import { usageEventResetsAt, waitEventIsUsageLimit } from "./codex-model-switch";
import { subscriptionProviderPresentation } from "./subscription-provider";

/** Provider of a `turn.capacity_waiting` event, by the provider it records. */
const WAIT_EVENT_PROVIDERS: Readonly<Record<string, string>> = {
  "claude-subscription": "claude",
  "supergrok-subscription": "xai",
  "antigravity-subscription": "antigravity",
};

/** The subscription a capacity-wait event waits for, or null when it names none (an API key). */
export function waitEventProvider(event: SessionEvent): string | null {
  return event.type === "codex.capacity.waiting"
    ? "codex"
    : (WAIT_EVENT_PROVIDERS[String(payloadRecord(event).provider)] ?? null);
}

/** Events after which a turn is no longer parked on the wait before them. */
const WAIT_END_EVENTS: ReadonlySet<string> = new Set([
  "codex.capacity.resumed",
  "codex.capacity.superseded",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
]);

/**
 * The capacity-wait event this chat's active turn is parked on, whichever
 * provider it waits for. Null when the chat isn't waiting, or its loaded
 * events only hold waits that ended or belong to another turn.
 */
export function currentCapacityWait(
  session: Pick<Session, "status" | "activeTurnId">,
  events: readonly SessionEvent[],
): SessionEvent | null {
  const wait = session.status === "waiting_capacity" ? latestActiveWait(session, events) : null;
  if (!wait) return null;
  const { sequence, turnId } = wait;
  const ended = events.some(
    (event) =>
      event.sequence > sequence &&
      WAIT_END_EVENTS.has(event.type) &&
      (event.turnId ?? null) === (turnId ?? null),
  );
  return ended ? null : wait;
}

/** The newest wait loaded for the chat's active turn, ended or not. */
function latestActiveWait(
  session: Pick<Session, "activeTurnId">,
  events: readonly SessionEvent[],
): SessionEvent | null {
  let wait: SessionEvent | null = null;
  for (const event of events) {
    if (event.type !== "codex.capacity.waiting" && event.type !== "turn.capacity_waiting") continue;
    if (session.activeTurnId && event.turnId && event.turnId !== session.activeTurnId) continue;
    if (!wait || event.sequence > wait.sequence) wait = event;
  }
  return wait;
}

/**
 * Whether a waiting chat on a Codex model waits for Codex. Find or a link to
 * an older message can leave the wait itself out of the loaded events; the
 * chat's own Codex model then stands.
 */
export function waitsForCodex(
  session: Pick<Session, "status" | "activeTurnId">,
  events: readonly SessionEvent[],
): boolean {
  if (session.status !== "waiting_capacity") return false;
  const wait = currentCapacityWait(session, events);
  return wait ? waitEventProvider(wait) === "codex" : latestActiveWait(session, events) === null;
}

export type UsageLimitWait = {
  /** The waiting turn's subscription (`codex`, `claude`, `xai`, `antigravity`). */
  provider: string;
  resetsAt: string;
  /** A schedule started the waiting turn. */
  scheduled: boolean;
};

/**
 * The usage limit this chat's active turn waits for, from that turn's own
 * wait, never from the chat's model: a run started before the model was
 * changed still waits for its own provider. Null for a wait with no reset in
 * sight, one that needs a person to act, or one on no subscription; those
 * keep the server's own message.
 */
export function usageLimitWait(
  session: Pick<Session, "status" | "activeTurnId">,
  events: readonly SessionEvent[],
): UsageLimitWait | null {
  const wait = currentCapacityWait(session, events);
  const provider = wait && waitEventProvider(wait);
  const resetsAt = wait && usageEventResetsAt(wait);
  if (!wait || !provider || !resetsAt || !waitEventIsUsageLimit(wait)) return null;
  const turnId = wait.turnId ?? session.activeTurnId;
  return {
    provider,
    resetsAt,
    scheduled: events.some((event) => {
      if (event.type !== "turn.queued") return false;
      const payload = payloadRecord(event);
      return payload.source === "scheduled_task" && (payload.turnId ?? event.turnId) === turnId;
    }),
  };
}

/**
 * "Claude usage limit reached." When the next message goes to another
 * provider, it says whose limit it is: "Earlier scheduled run: Claude usage
 * limit reached."
 */
export function usageLimitHeadline(
  wait: Pick<UsageLimitWait, "provider" | "scheduled">,
  nextProvider: string | null,
): string {
  const limit = `${subscriptionProviderPresentation(wait.provider).name} usage limit reached.`;
  if (wait.provider === nextProvider) return limit;
  return `${wait.scheduled ? "Earlier scheduled run" : "Earlier run"}: ${limit}`;
}

function payloadRecord(event: SessionEvent): Record<string, unknown> {
  const payload = event.payload as Record<string, unknown> | null | undefined;
  return payload && typeof payload === "object" ? payload : {};
}
