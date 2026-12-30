import {
  getSessionGoal,
  type Database,
  moveChildIdleResultToCurrentEpisode,
  peekSessionWork,
  sessionParentAndInputWait,
  settleSessionIdleWithParentOutbox,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";

import { notifyParentOfChildIdle, type NotifyServices } from "../parent-wake";

/**
 * A child whose turn ended with nothing left to do reports its result to its
 * parent at once, before its own turn-end work (credential cleanup, the
 * workspace capture and the recovery snapshot), instead of after it: that work
 * can take minutes on a large workspace or a sandbox that does not answer, and
 * the parent may be waiting on this result. This is
 * the session workflow's own idle settlement (`markSessionIdle`), taken when
 * the workflow's peek after the turn would find the session idle: no work, no
 * held or due wait, and no active goal. A wait that this turn superseded (its
 * command's result woke the child, say) is finished by that settlement, in the
 * same transaction and before the episode key is read.
 * Returns the reported episode key, or null when nothing was reported (the
 * workflow then reports as before).
 */
export async function reportChildResultAtTurnEnd(
  svc: NotifyServices,
  input: { workspaceId: string; sessionId: string; turnId: string; attemptId: string },
): Promise<string | null> {
  const { db } = svc;
  const session = await sessionParentAndInputWait(db, input.workspaceId, input.sessionId);
  // A wait this turn declared itself is not over: only a later turn ends it.
  if (!session.parentSessionId || session.inputWaitTurnId === input.turnId) return null;
  const peek = await peekSessionWork(db, input.workspaceId, input.sessionId, false, undefined, {
    attemptId: input.attemptId,
    writers: "settling",
  });
  if (peek.kind !== "idle") return null;
  const goal = await getSessionGoal(db, input.workspaceId, input.sessionId);
  if (goal?.status === "active") return null;
  // Old reapers acknowledge by row id alone. Never expose a pending row
  // whose key could change underneath them. Both sessions are locked by
  // settlement; commit the parent input and wake under those same locks.
  // If that fails, the workflow reports after capture using the final key.
  const effects: Array<() => Promise<void>> = [];
  const settled = await db.transaction(async (tx) => {
    const scoped = tx as unknown as Database;
    const result = await settleSessionIdleWithParentOutbox(
      scoped,
      input.workspaceId,
      input.sessionId,
    );
    if (result.action === "settled" && result.notifyParent) {
      await notifyParentOfChildIdle(
        { ...svc, db: scoped },
        input.workspaceId,
        input.sessionId,
        result.episodeKey,
        (publish) => effects.push(publish),
      );
    }
    return result;
  });
  // The obligation and wake already committed. A live notification failure
  // must not discard the key the finalizer reconciles for older controls.
  if (settled.events.length > 0) {
    effects.push(async () => {
      await publishDurableSessionEvents(
        svc.bus,
        input.workspaceId,
        input.sessionId,
        settled.events,
      );
    });
  }
  for (const publish of effects) {
    try {
      await publish();
    } catch (error) {
      svc.observability.info("turn-end child result committed; live notification failed", {
        "opengeni.session_id": input.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (settled.action === "stale" || !settled.notifyParent) return null;
  return settled.episodeKey;
}

/**
 * After the turn-end work appended its last events, move the reported result
 * to the episode key the workflow's idle settlement will compute, so that
 * settlement (on any worker version) finds it delivered and reports nothing
 * twice (`moveChildIdleResultToCurrentEpisode`).
 */
export async function keepChildResultReportedOnce(
  svc: Pick<NotifyServices, "db">,
  input: { workspaceId: string; sessionId: string; episodeKey: string },
): Promise<void> {
  await moveChildIdleResultToCurrentEpisode(
    svc.db,
    input.workspaceId,
    input.sessionId,
    input.episodeKey,
  );
}
