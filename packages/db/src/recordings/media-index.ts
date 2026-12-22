import { and, asc, eq, inArray, ne } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import type { RecordingActor, RecordingRow, TrackRow } from "./rows";

/** The most chunks of one recording the media tools read the index of. */
export const RECORDING_MEDIA_INDEX_MAX_CHUNKS = 50_000;

export type RecordingMediaIndex = {
  recordingId: string;
  purpose: RecordingRow["purpose"];
  state: RecordingRow["state"];
  startedAt: Date;
  tracks: Array<{
    trackNumber: number;
    kind: "audio" | "video";
    source: TrackRow["source"];
    mimeType: string;
    /** Uploaded chunks only, by chunk number. */
    chunks: Array<{
      chunkNumber: number;
      startMilliseconds: number;
      durationMilliseconds: number;
      /** Begins a new run: decoding a stretch starts at the run that holds it. */
      startsRun: boolean;
      byteLength: number;
      sha256: string;
      objectKey: string;
    }>;
  }>;
};

/**
 * One recording the chat's agent may fetch media from, with every uploaded
 * chunk's place on its clock. Only the turn's own person's recordings bound
 * to this chat: a call in it, or a dictation taken into it. Null otherwise,
 * and once the recording is being deleted.
 */
export async function readRecordingMediaIndex(
  db: Database,
  input: RecordingActor & { sessionId: string; recordingId: string },
): Promise<RecordingMediaIndex | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          eq(schema.recordings.sessionId, input.sessionId),
          eq(schema.recordings.ownerSubjectId, input.subjectId),
          inArray(schema.recordings.purpose, ["call", "dictation"]),
          ne(schema.recordings.state, "deleting"),
        ),
      )
      .limit(1);
    if (!row) return null;
    const [tracks, chunks] = await Promise.all([
      tx
        .select()
        .from(schema.recordingTracks)
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, row.id),
          ),
        )
        .orderBy(asc(schema.recordingTracks.trackNumber)),
      tx
        .select({
          trackNumber: schema.recordingChunks.trackNumber,
          chunkNumber: schema.recordingChunks.chunkNumber,
          startMilliseconds: schema.recordingChunks.startMilliseconds,
          durationMilliseconds: schema.recordingChunks.durationMilliseconds,
          startsRun: schema.recordingChunks.startsRun,
          byteLength: schema.recordingChunks.byteLength,
          sha256: schema.recordingChunks.sha256,
          objectKey: schema.recordingChunks.objectKey,
        })
        .from(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, row.id),
            eq(schema.recordingChunks.state, "uploaded"),
          ),
        )
        .orderBy(asc(schema.recordingChunks.trackNumber), asc(schema.recordingChunks.chunkNumber))
        .limit(RECORDING_MEDIA_INDEX_MAX_CHUNKS),
    ]);
    return {
      recordingId: row.id,
      purpose: row.purpose,
      state: row.state,
      startedAt: row.startedAt,
      tracks: tracks.map((track) => ({
        trackNumber: track.trackNumber,
        kind: track.kind,
        source: track.source,
        mimeType: track.mimeType,
        chunks: chunks
          .filter((chunk) => chunk.trackNumber === track.trackNumber)
          .map(({ trackNumber: _track, ...chunk }) => chunk),
      })),
    };
  });
}
