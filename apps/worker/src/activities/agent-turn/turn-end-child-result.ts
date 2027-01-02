import {
  getSessionGoal,
  type Database,
  moveChildIdleResultToCurrentEpisode,
  peekSessionWork,
  sessionParentAndInputWait,
  settleSessionIdleWithParentOutbox,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";

import {
  completeChildIdleOutbox,
  deliverChildIdleOutbox,
  type NotifyServices,
} from "../parent-wake";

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
  // Two commits, because many children of one chat end at about the same time
  // and the chat itself goes on. The first settles this child and writes its
  // complete result, and holds only the parent's identity; the second is short
  // and hands the result over under the parent's own lock. Between them the
  // pending row is the obligation: nothing moves the key of a pending row (only
  // `advanceChildIdleEpisodeTx` and `moveChildIdleResultToCurrentEpisode` move
  // keys, and only of delivered rows), its key is unique among the parent's
  // updates, and the workflow's own idle settlement and the reaper deliver it
  // if this worker does not.
  const { settled, outbox } = await db.transaction(async (tx) => {
    const scoped = tx as unknown as Database;
    const result = await settleSessionIdleWithParentOutbox(
      scoped,
      input.workspaceId,
      input.sessionId,
    );
    return {
      settled: result,
      outbox:
        result.action === "settled" && result.notifyParent
          ? await completeChildIdleOutbox(
              scoped,
              input.workspaceId,
              input.sessionId,
              result.episodeKey,
            )
          : null,
    };
  });
  if (outbox) await deliverChildIdleOutbox(svc, outbox);
  // The result is committed. A live notification failure must not discard the
  // key the finalizer reconciles for older controls.
  if (settled.events.length > 0) {
    try {
      await publishDurableSessionEvents(
        svc.bus,
        input.workspaceId,
        input.sessionId,
        settled.events,
      );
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
