import {
  getSessionEvent,
  resolveCurrentWaitingSteer,
  resolveWaitingSteer,
  retryDatabaseConnectionLoss,
  type Database,
} from "@opengeni/db";
import { publishDurableSessionEvents, type EventBus } from "@opengeni/events";
import type { SessionEvent } from "@opengeni/contracts";

/**
 * A turn just settled into an ownerless wait (an approval, a structured
 * question or a capacity wait) before reaching its next model step. A Steer
 * that was waiting for that step replaces the wait now, the same as a Steer
 * accepted after the wait began. Returns true when it did, so the activity
 * ends idle and the Steer is claimed next.
 */
export async function handOverWaitToSteer(
  db: Database,
  bus: EventBus | null | undefined,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<boolean> {
  // If the lost reply was to a commit, the repeat finds nothing left to replace
  // and the wake-up stored with the Steer starts it.
  const resolved = await retryDatabaseConnectionLoss(() => resolveWaitingSteer(db, input));
  if (!resolved) return false;
  // The handover is committed; telling live viewers about it is best effort.
  if (bus) await publishHandover(db, bus, input, resolved.eventIds).catch(() => undefined);
  return true;
}

/**
 * The same for whichever turn is the chat's current one, for a caller that
 * delivered the steering input itself. Returns the wake that starts it, or null
 * when no turn was waiting.
 */
export async function handOverCurrentWaitToSteer(
  db: Database,
  bus: EventBus | null | undefined,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<number | null> {
  const resolved = await retryDatabaseConnectionLoss(() => resolveCurrentWaitingSteer(db, input));
  if (!resolved) return null;
  if (bus) await publishHandover(db, bus, input, resolved.eventIds).catch(() => undefined);
  return resolved.wakeRevision;
}

async function publishHandover(
  db: Database,
  bus: EventBus,
  input: { workspaceId: string; sessionId: string },
  eventIds: string[],
): Promise<void> {
  const events = (
    await Promise.all(eventIds.map((eventId) => getSessionEvent(db, input.workspaceId, eventId)))
  ).filter((event): event is SessionEvent => Boolean(event));
  await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events);
}
