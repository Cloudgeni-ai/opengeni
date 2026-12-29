import {
  CALL_RECORDING_AUDIO_TRACK,
  CALL_RECORDING_FRAMES_TRACK,
  CALL_RECORDING_FRAME_MIME_TYPE,
  type Recording,
} from "@opengeni/contracts";
import { and, eq, lte, max, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { RecordingConflictError, RecordingForbiddenError, RecordingNotFoundError } from "./errors";
import { type RecordingActor, loadViews, toVisibility } from "./rows";

/** The title every call recording has; calls are never listed, so it is never shown in a list. */
export const CALL_RECORDING_TITLE = "Voice call";

/**
 * How long ago a call's recording may say it started, by the caller's own
 * clock, when it is created; anything longer is cut to this. Only durations
 * cross the wire: the server sets the start on its own clock, so a device
 * clock that is off never shifts the call clock. Retention never reads it
 * (calls go a day after `created_at`).
 */
export const CALL_RECORDING_MAX_STARTED_AGO_MS = 10 * 60_000;

export type CreateCallRecordingInput = RecordingActor & {
  accountId: string;
  sessionId: string;
  /** The call: `session_realtime_modes.id`, owned by `subjectId` in `sessionId`. */
  realtimeId: string;
  recordingId: string;
  audioMimeType: string;
  /** How long ago the caller's capture started, on its own monotonic clock. */
  startedMillisecondsAgo?: number | undefined;
};

/**
 * Create the recording of one voice call, or return the one it has: one per
 * call, whichever id asked first. It is the caller's own (Only me), bound to
 * the chat and the call, with the microphone as track 0 and shared frames as
 * track 1 (one JPEG per chunk). Only the call's owner can create it.
 */
export async function createCallRecording(
  db: Database,
  input: CreateCallRecordingInput,
): Promise<{ recording: Recording; elapsedMilliseconds: number; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [mode] = await tx
      .select({
        id: schema.sessionRealtimeModes.id,
        ownerSubjectId: schema.sessionRealtimeModes.ownerSubjectId,
      })
      .from(schema.sessionRealtimeModes)
      .where(
        and(
          eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
          eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
          eq(schema.sessionRealtimeModes.id, input.realtimeId),
        ),
      )
      .limit(1);
    if (!mode) throw new RecordingNotFoundError("Voice call not found");
    if (mode.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const startedAgo = Math.min(
      CALL_RECORDING_MAX_STARTED_AGO_MS,
      Math.max(0, Math.round(input.startedMillisecondsAgo ?? 0)),
    );
    // On the server's clock only: now, less how long the caller has been capturing.
    const startedAt = sql<Date>`clock_timestamp() - make_interval(secs => ${startedAgo / 1000})`;
    const inserted = await tx
      .insert(schema.recordings)
      .values({
        id: input.recordingId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.subjectId,
        limitedCredential: input.limitedCredential || null,
        purpose: "call",
        visibility: toVisibility("private"),
        title: CALL_RECORDING_TITLE,
        titleSource: "app",
        startedAt,
        metadata: {},
        transcription: {},
        sessionId: input.sessionId,
        realtimeId: input.realtimeId,
      })
      // The id, or the call's one recording (recordings_call_realtime_uq).
      .onConflictDoNothing()
      .returning();
    const created = inserted.length > 0;
    if (created) {
      await tx.insert(schema.recordingTracks).values([
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: CALL_RECORDING_AUDIO_TRACK,
          kind: "audio" as const,
          source: "microphone" as const,
          mimeType: input.audioMimeType,
        },
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: CALL_RECORDING_FRAMES_TRACK,
          kind: "video" as const,
          source: "shared_video" as const,
          mimeType: CALL_RECORDING_FRAME_MIME_TYPE,
        },
      ]);
      // Calls are never announced: like a dictation, nothing outside the caller hears of one.
    }
    const [found] = await tx
      .select({
        row: schema.recordings,
        // The call clock now, on the server's clock: an adopting page anchors to it.
        elapsed: sql<string>`round(extract(epoch from (clock_timestamp() - ${schema.recordings.startedAt})) * 1000)::bigint`,
      })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.purpose, "call"),
          eq(schema.recordings.realtimeId, input.realtimeId),
        ),
      )
      .limit(1);
    const row = found?.row;
    if (!row || row.ownerSubjectId !== input.subjectId || row.state === "deleting") {
      throw new RecordingConflictError("This recording id is already used", "recording_id_taken");
    }
    if (row.sessionId !== input.sessionId) {
      throw new RecordingConflictError("This call belongs to another chat", "session_mismatch");
    }
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    // Where this call's recorder continues numbering: a reloaded page (or a
    // second one) must not reuse a number an earlier page reserved.
    const reserved = await tx
      .select({
        trackNumber: schema.recordingChunks.trackNumber,
        last: max(schema.recordingChunks.chunkNumber),
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, row.id),
        ),
      )
      .groupBy(schema.recordingChunks.trackNumber);
    const next = new Map(reserved.map((track) => [track.trackNumber, (track.last ?? -1) + 1]));
    return {
      recording: {
        ...recording!,
        tracks: recording!.tracks.map((track) => ({
          ...track,
          nextChunkNumber: next.get(track.trackNumber) ?? 0,
        })),
      },
      elapsedMilliseconds: Math.max(0, Number(found!.elapsed)),
      created: created && row.id === input.recordingId,
    };
  });
}

/** What the chat's agent is told about the recording of the call a hand-off came from. */
export type CallRecordingSummary = {
  recordingId: string;
  /** Where the hand-off fell on the call's clock, as the client stamped it; null when it did not. */
  atMilliseconds: number | null;
  /** Frames of a shared camera or screen were captured before the hand-off. */
  framesRecorded: boolean;
};

/**
 * The recording of a voice call in this chat, if its caller's client made
 * one, as it stood at `asOf` (when the hand-off message was admitted): the
 * same answer however late a retry asks. `callClockMs` is where the client
 * stamped the hand-off on the call's clock; the server never derives it from
 * its own time and the client's start, whose clocks may differ. Frames count
 * once the server confirmed them by `asOf` (a confirmed chunk stays so while
 * the recording lives); a reserved frame may still be refused, so it does not.
 */
export async function getCallRecordingSummary(
  db: Database,
  input: RecordingActor & {
    sessionId: string;
    realtimeId: string;
    asOf: Date;
    callClockMs: number | null;
  },
): Promise<CallRecordingSummary | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ id: schema.recordings.id })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.purpose, "call"),
          eq(schema.recordings.realtimeId, input.realtimeId),
          eq(schema.recordings.sessionId, input.sessionId),
          eq(schema.recordings.ownerSubjectId, input.subjectId),
          ne(schema.recordings.state, "deleting"),
        ),
      )
      .limit(1);
    if (!row) return null;
    const atMilliseconds =
      input.callClockMs !== null && Number.isFinite(input.callClockMs) && input.callClockMs >= 0
        ? Math.floor(input.callClockMs)
        : null;
    const [frames] = await tx
      .select({ count: sql<number>`count(*)::integer` })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, row.id),
          eq(schema.recordingChunks.trackNumber, CALL_RECORDING_FRAMES_TRACK),
          // Confirmed frames only: a reserved frame may still be refused.
          eq(schema.recordingChunks.state, "uploaded"),
          lte(schema.recordingChunks.uploadedAt, input.asOf),
          atMilliseconds === null
            ? undefined
            : lte(schema.recordingChunks.startMilliseconds, atMilliseconds),
        ),
      );
    return {
      recordingId: row.id,
      atMilliseconds,
      framesRecorded: Number(frames?.count ?? 0) > 0,
    };
  });
}
