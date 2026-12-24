import { and, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import { RecordingNotFoundError } from "./errors";
import { type RecordingActor, lockRecording } from "./rows";

/**
 * Where the worker keeps a meeting track's speaker scan while the meeting is
 * still recording, so the final run only scans the audio after it.
 */
export function recordingSpeakerScanObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  trackNumber: number;
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/prepared/track-${input.trackNumber}.speakers`;
}

/**
 * Record the worker's prepared file for a track and its measured duration.
 * The recording's duration becomes the longest prepared track.
 */
export async function setRecordingTrackPrepared(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    trackNumber: number;
    objectKey: string;
    bytes: number;
    durationMilliseconds: number;
  },
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    const duration = Math.max(0, Math.round(input.durationMilliseconds));
    const updated = await tx
      .update(schema.recordingTracks)
      .set({
        preparedObjectKey: input.objectKey,
        preparedBytes: input.bytes,
        durationMilliseconds: duration,
      })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
        ),
      )
      .returning({ trackNumber: schema.recordingTracks.trackNumber });
    if (updated.length === 0) throw new RecordingNotFoundError("Track not found");
    if (duration > recording.durationMilliseconds) {
      await tx
        .update(schema.recordings)
        .set({ durationMilliseconds: duration, updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        );
    }
  });
}

/**
 * A track's prepared file, for playback and re-runs. Null until the worker
 * made it. `chunkObjectsDeleted`: the uploaded pieces are gone, so this
 * file is the track's only audio.
 */
export async function getRecordingTrackPreparedObject(
  db: Database,
  input: RecordingActor & { recordingId: string; trackNumber: number },
): Promise<{ objectKey: string; bytes: number; chunkObjectsDeleted: boolean } | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({
        objectKey: schema.recordingTracks.preparedObjectKey,
        bytes: schema.recordingTracks.preparedBytes,
        chunkObjectsDeletedAt: schema.recordingTracks.chunkObjectsDeletedAt,
        state: schema.recordings.state,
      })
      .from(schema.recordingTracks)
      .innerJoin(
        schema.recordings,
        and(
          eq(schema.recordings.workspaceId, schema.recordingTracks.workspaceId),
          eq(schema.recordings.id, schema.recordingTracks.recordingId),
        ),
      )
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
        ),
      );
    if (!row || row.state === "deleting") throw new RecordingNotFoundError();
    if (!row.objectKey || row.bytes === null) return null;
    return {
      objectKey: row.objectKey,
      bytes: Number(row.bytes),
      chunkObjectsDeleted: row.chunkObjectsDeletedAt !== null,
    };
  });
}

/**
 * The track's uploaded pieces are deleted: its kept file (`objectKey`) holds
 * everything they did. Only while that file is still the track's.
 */
export async function markRecordingTrackChunkObjectsDeleted(
  db: Database,
  input: RecordingActor & { recordingId: string; trackNumber: number; objectKey: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const updated = await tx
      .update(schema.recordingTracks)
      .set({ chunkObjectsDeletedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
          eq(schema.recordingTracks.preparedObjectKey, input.objectKey),
          isNull(schema.recordingTracks.chunkObjectsDeletedAt),
        ),
      )
      .returning({ trackNumber: schema.recordingTracks.trackNumber });
    return updated.length > 0;
  });
}

export type UncompactedRecordingTrack = {
  accountId: string;
  workspaceId: string;
  recordingId: string;
  ownerSubjectId: string;
  trackNumber: number;
};

/**
 * Finished meetings' audio tracks, across every workspace, whose kept file
 * is not yet in the kept format (its key does not end in `keptSuffix`) or
 * whose uploaded pieces are still stored beside it (migration 1240).
 * Identity only; the caller acts on each as its owner.
 */
export async function listUncompactedRecordingTracks(
  db: Database,
  input: { keptSuffix: string; limit?: number },
): Promise<UncompactedRecordingTrack[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    recording_id: string;
    owner_subject_id: string;
    track_number: number;
  }>(
    db,
    sql`select * from opengeni_private.list_uncompacted_recording_tracks_v1(${input.limit ?? 20}, ${input.keptSuffix})`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    recordingId: row.recording_id,
    ownerSubjectId: row.owner_subject_id,
    trackNumber: Number(row.track_number),
  }));
}
