import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { markLockedRecordingDeleting } from "./deletion";
import { RecordingConflictError, RecordingForbiddenError, RecordingNotFoundError } from "./errors";
import { type RecordingActor, lockRecording } from "./rows";

/**
 * Take a transcribed dictation into a chat, once: the message its owner then
 * sends there names it, and carries a reference to its audio
 * (attachTakenDictationsToTurn). Any second take, into this chat or another,
 * is refused with `already_taken`, so its text is inserted once.
 */
export async function takeDictation(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    sessionId: string;
    /**
     * False where the workspace keeps no recording audio: the dictation is
     * not taken but deleted now (`taken: false`), as inserting its text
     * always did, so none of its audio stays behind.
     */
    keepAudio?: boolean | undefined;
    now?: Date | undefined;
  },
): Promise<{ taken: boolean; ownerSubjectId: string }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.purpose !== "dictation") {
      throw new RecordingConflictError("Only a dictation can be taken", "purpose_mismatch");
    }
    if (recording.sessionId !== null) {
      throw new RecordingConflictError(
        "This dictation was already taken into a chat",
        "already_taken",
      );
    }
    if (input.keepAudio === false) {
      await markLockedRecordingDeleting(tx, recording);
      return { taken: false, ownerSubjectId: recording.ownerSubjectId };
    }
    const [session] = await tx
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (!session) throw new RecordingNotFoundError("Chat not found");
    await tx
      .update(schema.recordings)
      .set({ sessionId: input.sessionId, takenAt: input.now ?? new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return { taken: true, ownerSubjectId: recording.ownerSubjectId };
  });
}

/** A dictation a message was spoken as. */
export type AttachedDictation = { recordingId: string; durationMilliseconds: number };

/**
 * Bind the dictations a message named (`recordingIds`, from its payload) to
 * its turn, and return those bound to it, in the order named. Only dictations
 * its owner took into this chat count, and each is carried by one turn only:
 * a dictation named by another message stays with that message. Atomic and
 * idempotent, so a turn that runs again gets the same list.
 */
export async function attachTakenDictationsToTurn(
  db: Database,
  input: RecordingActor & { sessionId: string; turnId: string; recordingIds: readonly string[] },
): Promise<AttachedDictation[]> {
  if (input.recordingIds.length === 0) return [];
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const named = and(
      eq(schema.recordings.workspaceId, input.workspaceId),
      inArray(schema.recordings.id, [...input.recordingIds]),
      eq(schema.recordings.sessionId, input.sessionId),
      eq(schema.recordings.purpose, "dictation"),
      eq(schema.recordings.ownerSubjectId, input.subjectId),
    );
    await tx
      .update(schema.recordings)
      .set({ attachedTurnId: input.turnId })
      .where(
        and(
          named,
          isNull(schema.recordings.attachedTurnId),
          ne(schema.recordings.state, "deleting"),
        ),
      );
    const rows = await tx
      .select({
        id: schema.recordings.id,
        durationMilliseconds: schema.recordings.durationMilliseconds,
      })
      .from(schema.recordings)
      .where(and(named, eq(schema.recordings.attachedTurnId, input.turnId)));
    const byId = new Map(rows.map((row) => [row.id, row.durationMilliseconds]));
    return input.recordingIds.flatMap((recordingId) => {
      const durationMilliseconds = byId.get(recordingId);
      return durationMilliseconds === undefined ? [] : [{ recordingId, durationMilliseconds }];
    });
  });
}
