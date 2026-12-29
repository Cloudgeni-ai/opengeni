import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { releaseRecordingVoices } from "../recording-voices";
import {
  browserRecordingActionLogObjectKey,
  browserRecordingVideoObjectKey,
} from "./browser-recording";
import { RecordingForbiddenError, RecordingNotFoundError } from "./errors";
import { type RecordingActor, type RecordingRow, insertEvent, keepRecordingLimit } from "./rows";
import { recordingSpeakerScanObjectKey } from "./track-audio";

/**
 * Start deleting a recording: it disappears from every read at once, and the
 * deletion workflow then removes its media objects and its rows. Only the
 * person who recorded it may delete it. Its speakers' voices leave the
 * voiceprints they taught in the same step. Repeating it is harmless.
 */
export async function markRecordingDeleting(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ ownerSubjectId: string }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .for("update");
    if (!row) throw new RecordingNotFoundError();
    if (row.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    await markLockedRecordingDeleting(tx, await keepRecordingLimit(tx, input, row));
    return { ownerSubjectId: row.ownerSubjectId };
  });
}

/** Mark a recording this transaction locked as being deleted; its deletion workflow does the rest. */
export async function markLockedRecordingDeleting(tx: Database, row: RecordingRow): Promise<void> {
  // Also on a retry: a recording marked deleting before this step existed
  // still releases its voices.
  await releaseRecordingVoices(tx, { workspaceId: row.workspaceId, recordingId: row.id });
  if (row.state === "deleting") return;
  await tx
    .update(schema.recordings)
    .set({
      state: "deleting",
      captureEndedAt: row.captureEndedAt ?? sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(eq(schema.recordings.workspaceId, row.workspaceId), eq(schema.recordings.id, row.id)),
    );
  await insertEvent(tx, row, "recording.deleted", {});
}

/**
 * The media objects of a recording being deleted, for its deletion workflow.
 * Null when the recording is not being deleted (nothing to do).
 */
export async function listDeletingRecordingObjectKeys(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<string[] | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ state: schema.recordings.state })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (row?.state !== "deleting") return null;
    const [chunks, tracks, images] = await Promise.all([
      tx
        .select({ objectKey: schema.recordingChunks.objectKey })
        .from(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, input.recordingId),
          ),
        ),
      tx
        .select({
          objectKey: schema.recordingTracks.preparedObjectKey,
          kind: schema.recordingTracks.kind,
          trackNumber: schema.recordingTracks.trackNumber,
        })
        .from(schema.recordingTracks)
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
          ),
        ),
      tx
        .select({ objectKey: schema.recordingImages.objectKey })
        .from(schema.recordingImages)
        .where(
          and(
            eq(schema.recordingImages.workspaceId, input.workspaceId),
            eq(schema.recordingImages.recordingId, input.recordingId),
          ),
        ),
    ]);
    return [
      ...new Set([
        ...chunks.map((chunk) => chunk.objectKey),
        ...tracks.flatMap((track) => (track.objectKey ? [track.objectKey] : [])),
        // Images, pending ones too: their bytes may be stored unconfirmed.
        ...images.map((image) => image.objectKey),
        // The speaker scan saved while a meeting was still recording.
        ...tracks.flatMap((track) =>
          track.kind === "video"
            ? []
            : [recordingSpeakerScanObjectKey({ ...input, trackNumber: track.trackNumber })],
        ),
        // A browser recording's video and the action log beside it, even if
        // the worker saved them without recording it yet.
        ...(tracks.some((track) => track.kind === "video")
          ? [browserRecordingVideoObjectKey(input), browserRecordingActionLogObjectKey(input)]
          : []),
      ]),
    ];
  });
}

/** Remove a deleted recording's rows once its media is gone. */
export async function purgeDeletingRecording(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const removed = await tx
      .delete(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          eq(schema.recordings.state, "deleting"),
        ),
      )
      .returning({ id: schema.recordings.id });
    return removed.length > 0;
  });
}
