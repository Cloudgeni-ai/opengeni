import {
  CALL_RECORDING_AUDIO_TRACK,
  CALL_RECORDING_FRAMES_TRACK,
  CALL_RECORDING_MAX_FRAME_BYTES,
  type RecordingUnrecordedStretch,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { RecordingConflictError, RecordingForbiddenError } from "./errors";
import { type RecordingActor, type RecordingChunk, lockRecording } from "./rows";

export type ReserveRecordingChunksInput = RecordingActor & {
  recordingId: string;
  trackNumber: number;
  chunks: ReadonlyArray<{
    chunkNumber: number;
    byteLength: number;
    sha256: string;
    startMilliseconds: number;
    durationMilliseconds: number;
    startsRun?: boolean | undefined;
  }>;
};

export function recordingChunkObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  trackNumber: number;
  chunkNumber: number;
  sha256: string;
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/${input.trackNumber}/${input.chunkNumber}-${input.sha256}`;
}

/** Where the worker stores a track's prepared, seekable audio file. */
export function recordingPreparedTrackObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  trackNumber: number;
  extension: string;
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/prepared/track-${input.trackNumber}.${input.extension}`;
}

/**
 * Reserve chunk slots before their bytes are uploaded. Reserving a chunk
 * again with the same bytes returns the stored row, so clients can retry.
 */
export async function reserveRecordingChunks(
  db: Database,
  input: ReserveRecordingChunksInput,
): Promise<RecordingChunk[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.state !== "capturing") {
      throw new RecordingConflictError("This recording is no longer capturing", "not_capturing");
    }
    const [track] = await tx
      .select()
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, input.trackNumber),
        ),
      );
    if (!track) throw new RecordingConflictError("This recording has no such track", "no_track");
    if (recording.purpose === "call" && input.trackNumber === CALL_RECORDING_FRAMES_TRACK) {
      const tooLarge = input.chunks.find(
        (chunk) => chunk.byteLength > CALL_RECORDING_MAX_FRAME_BYTES,
      );
      if (tooLarge) {
        throw new RecordingConflictError(
          `Frame ${tooLarge.chunkNumber} is larger than ${CALL_RECORDING_MAX_FRAME_BYTES} bytes`,
          "frame_too_large",
        );
      }
    }
    await tx
      .insert(schema.recordingChunks)
      .values(
        input.chunks.map((chunk) => ({
          accountId: recording.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: input.trackNumber,
          chunkNumber: chunk.chunkNumber,
          byteLength: chunk.byteLength,
          sha256: chunk.sha256,
          startMilliseconds: chunk.startMilliseconds,
          durationMilliseconds: chunk.durationMilliseconds,
          startsRun: chunk.startsRun === true,
          objectKey: recordingChunkObjectKey({
            workspaceId: input.workspaceId,
            recordingId: input.recordingId,
            trackNumber: input.trackNumber,
            chunkNumber: chunk.chunkNumber,
            sha256: chunk.sha256,
          }),
        })),
      )
      .onConflictDoNothing();
    const stored = await tx
      .select()
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, input.trackNumber),
          inArray(
            schema.recordingChunks.chunkNumber,
            input.chunks.map((chunk) => chunk.chunkNumber),
          ),
        ),
      );
    const byNumber = new Map(stored.map((chunk) => [chunk.chunkNumber, chunk]));
    return input.chunks.map((chunk) => {
      const row = byNumber.get(chunk.chunkNumber);
      if (!row || row.sha256 !== chunk.sha256 || row.byteLength !== chunk.byteLength) {
        throw new RecordingConflictError(
          `Chunk ${chunk.chunkNumber} was already reserved with different bytes`,
          "chunk_conflict",
        );
      }
      return row;
    });
  });
}

/**
 * The shortest stretch without audio that counts as unrecorded. Shorter ones
 * are a reopened microphone's moment of setup, not missing speech.
 */
export const RECORDING_UNRECORDED_MIN_MILLISECONDS = 2_000;

/**
 * Where one track has no audio, from the places its chunks declared on the
 * recording's timeline: before its first chunk, between runs of chunks (its
 * source was lost and came back), and after its last one when the recording
 * went on. `recordingEndMilliseconds` is where the recording's last track ends.
 */
export function recordingUnrecordedStretches(
  chunks: ReadonlyArray<{
    chunkNumber: number;
    startMilliseconds: number;
    durationMilliseconds: number;
  }>,
  recordingEndMilliseconds: number,
): RecordingUnrecordedStretch[] {
  const ordered = [...chunks].sort((left, right) => left.chunkNumber - right.chunkNumber);
  const stretches: RecordingUnrecordedStretch[] = [];
  let covered = 0;
  for (const chunk of ordered) {
    const start = Math.max(0, Math.round(chunk.startMilliseconds));
    if (start - covered >= RECORDING_UNRECORDED_MIN_MILLISECONDS) {
      stretches.push({ startMilliseconds: covered, endMilliseconds: start });
    }
    covered = Math.max(covered, start + Math.max(0, Math.round(chunk.durationMilliseconds)));
  }
  if (recordingEndMilliseconds - covered >= RECORDING_UNRECORDED_MIN_MILLISECONDS) {
    stretches.push({ startMilliseconds: covered, endMilliseconds: null });
  }
  return stretches;
}

/** Work out and save every track's unrecorded stretches from its chunk rows. */
export async function saveUnrecordedStretches(
  tx: Database,
  workspaceId: string,
  recordingId: string,
): Promise<void> {
  const tracks = await tx
    .select({ trackNumber: schema.recordingTracks.trackNumber })
    .from(schema.recordingTracks)
    .where(
      and(
        eq(schema.recordingTracks.workspaceId, workspaceId),
        eq(schema.recordingTracks.recordingId, recordingId),
      ),
    );
  const chunks = await tx
    .select({
      trackNumber: schema.recordingChunks.trackNumber,
      chunkNumber: schema.recordingChunks.chunkNumber,
      startMilliseconds: schema.recordingChunks.startMilliseconds,
      durationMilliseconds: schema.recordingChunks.durationMilliseconds,
    })
    .from(schema.recordingChunks)
    .where(
      and(
        eq(schema.recordingChunks.workspaceId, workspaceId),
        eq(schema.recordingChunks.recordingId, recordingId),
      ),
    );
  const end = chunks.reduce(
    (latest, chunk) => Math.max(latest, chunk.startMilliseconds + chunk.durationMilliseconds),
    0,
  );
  for (const track of tracks) {
    const own = chunks.filter((chunk) => chunk.trackNumber === track.trackNumber);
    await tx
      .update(schema.recordingTracks)
      .set({ unrecorded: recordingUnrecordedStretches(own, end) })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, workspaceId),
          eq(schema.recordingTracks.recordingId, recordingId),
          eq(schema.recordingTracks.trackNumber, track.trackNumber),
        ),
      );
  }
}

/**
 * Work out the unrecorded stretches of a recording finalized before they
 * were saved. Does nothing for one still being captured, or whose tracks
 * already have them. Returns whether it saved any.
 */
export async function fillRecordingUnrecordedStretches(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.state === "capturing") return false;
    const [unfilled] = await tx
      .select({ trackNumber: schema.recordingTracks.trackNumber })
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          isNull(schema.recordingTracks.unrecorded),
        ),
      )
      .limit(1);
    if (!unfilled) return false;
    await saveUnrecordedStretches(tx, input.workspaceId, input.recordingId);
    return true;
  });
}

export async function listRecordingChunks(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    trackNumber?: number | undefined;
    chunkNumbers?: readonly number[] | undefined;
  },
): Promise<RecordingChunk[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const conditions = [
      eq(schema.recordingChunks.workspaceId, input.workspaceId),
      eq(schema.recordingChunks.recordingId, input.recordingId),
    ];
    if (input.trackNumber !== undefined)
      conditions.push(eq(schema.recordingChunks.trackNumber, input.trackNumber));
    if (input.chunkNumbers)
      conditions.push(inArray(schema.recordingChunks.chunkNumber, [...input.chunkNumbers]));
    return await tx
      .select()
      .from(schema.recordingChunks)
      .where(and(...conditions))
      .orderBy(asc(schema.recordingChunks.trackNumber), asc(schema.recordingChunks.chunkNumber));
  });
}

/** Mark chunks whose stored objects the caller has checked. Returns the updated rows. */
export async function markRecordingChunksUploaded(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    trackNumber: number;
    chunkNumbers: readonly number[];
  },
): Promise<RecordingChunk[]> {
  if (input.chunkNumbers.length === 0) return [];
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.state !== "capturing") {
      throw new RecordingConflictError("This recording is no longer capturing", "not_capturing");
    }
    await tx
      .update(schema.recordingChunks)
      .set({ state: "uploaded", uploadedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, input.trackNumber),
          inArray(schema.recordingChunks.chunkNumber, [...input.chunkNumbers]),
          eq(schema.recordingChunks.state, "pending"),
        ),
      );
    // A call is never finalized: its track totals and its length (the end of
    // its last uploaded audio) follow its chunks as they arrive instead.
    if (recording.purpose === "call") {
      const [totals] = await tx
        .select({
          count: sql<number>`count(*)::int`,
          bytes: sql<number>`coalesce(sum(${schema.recordingChunks.byteLength}), 0)::bigint`,
          end: sql<number>`coalesce(max(${schema.recordingChunks.startMilliseconds} + ${schema.recordingChunks.durationMilliseconds}), 0)::int`,
        })
        .from(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, input.recordingId),
            eq(schema.recordingChunks.trackNumber, input.trackNumber),
            eq(schema.recordingChunks.state, "uploaded"),
          ),
        );
      const end = Number(totals?.end ?? 0);
      await tx
        .update(schema.recordingTracks)
        .set({
          chunkCount: Number(totals?.count ?? 0),
          totalBytes: Number(totals?.bytes ?? 0),
          durationMilliseconds: end,
        })
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
            eq(schema.recordingTracks.trackNumber, input.trackNumber),
          ),
        );
      if (input.trackNumber === CALL_RECORDING_AUDIO_TRACK) {
        await tx
          .update(schema.recordings)
          .set({ durationMilliseconds: end })
          .where(
            and(
              eq(schema.recordings.workspaceId, input.workspaceId),
              eq(schema.recordings.id, input.recordingId),
            ),
          );
      }
    }
    return await tx
      .select()
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, input.trackNumber),
          inArray(schema.recordingChunks.chunkNumber, [...input.chunkNumbers]),
        ),
      )
      .orderBy(asc(schema.recordingChunks.chunkNumber));
  });
}
