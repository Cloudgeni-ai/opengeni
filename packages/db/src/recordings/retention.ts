import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import { saveUnrecordedStretches } from "./chunks";
import { RecordingConflictError, RecordingForbiddenError, RecordingNotFoundError } from "./errors";
import { type RecordingActor, insertEvent, keepRecordingLimit, lockRecording } from "./rows";
import { recordingSpeakerScanObjectKey } from "./track-audio";

/** Work the recovery sweep restarts: a transcript version or a deletion. */
export type StalledRecordingWork = {
  kind: "transcript" | "deletion";
  accountId: string;
  workspaceId: string;
  recordingId: string;
  versionId: string | null;
  ownerSubjectId: string;
};

/**
 * Transcripts and deletions whose workflow may never have started, across
 * every workspace. Identity only; the caller restarts each workflow, which
 * does nothing when it is already running.
 */
export async function listStalledRecordingWork(
  db: Database,
  limit = 50,
): Promise<StalledRecordingWork[]> {
  const rows = await rawRows<{
    kind: "transcript" | "deletion";
    account_id: string;
    workspace_id: string;
    recording_id: string;
    version_id: string | null;
    owner_subject_id: string;
  }>(db, sql`select * from opengeni_private.list_stalled_recording_work_v1(${limit})`);
  return rows.map((row) => ({
    kind: row.kind,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    recordingId: row.recording_id,
    versionId: row.version_id,
    ownerSubjectId: row.owner_subject_id,
  }));
}

export type DueRecordingRetention = {
  /**
   * audio: delete the audio, keep the transcript. recording: delete the
   * meeting (or a dictation whose device never came back).
   * abandoned_capture: a meeting no device has sent audio for in seven days;
   * end it with the audio that arrived ({@link endAbandonedRecordingCapture}).
   */
  kind: "audio" | "recording" | "abandoned_capture";
  accountId: string;
  workspaceId: string;
  recordingId: string;
  ownerSubjectId: string;
};

/**
 * Meetings whose workspace retention has passed, and captures no device has
 * sent audio for in seven days, across every workspace. Identity only; the
 * caller acts on each as its owner.
 */
export async function listDueRecordingRetention(
  db: Database,
  limit = 50,
): Promise<DueRecordingRetention[]> {
  const rows = await rawRows<{
    kind: "audio" | "recording" | "abandoned_capture";
    account_id: string;
    workspace_id: string;
    recording_id: string;
    owner_subject_id: string;
  }>(db, sql`select * from opengeni_private.list_due_recording_retention_v1(${limit})`);
  return rows.map((row) => ({
    kind: row.kind,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    recordingId: row.recording_id,
    ownerSubjectId: row.owner_subject_id,
  }));
}

/** How long a capture may go without new audio before its device is no longer expected back. */
export const RECORDING_ABANDONED_CAPTURE_MILLISECONDS = 7 * 24 * 60 * 60 * 1_000;

/** An abandoned meeting that kept some of its audio: its owner can transcribe it. */
export const RECORDING_CAPTURE_INTERRUPTED = "capture_interrupted";

/** An abandoned meeting none of whose audio reached the server. */
export const RECORDING_NO_AUDIO_RECEIVED = "no_audio_received";

/**
 * End a meeting whose recording device never came back: still capturing, and
 * no audio for {@link RECORDING_ABANDONED_CAPTURE_MILLISECONDS}. Each track
 * keeps its uploaded pieces from the first up to the first one missing; the
 * rest (never uploaded, or after a gap) are dropped. The meeting becomes
 * `failed` with `capture_interrupted`, or `no_audio_received` when nothing
 * arrived, and has no transcript until its owner asks for one. Returns the
 * dropped pieces' object keys to delete, or null when there is nothing to do
 * (it is no longer capturing, or audio arrived since it was listed).
 */
export async function endAbandonedRecordingCapture(
  db: Database,
  input: RecordingActor & { recordingId: string; now?: Date },
): Promise<{ objectKeys: string[]; errorCode: string } | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input, input.recordingId);
    if (recording.purpose !== "meeting" || recording.state !== "capturing") return null;
    const quietSince = new Date(
      (input.now ?? new Date()).getTime() - RECORDING_ABANDONED_CAPTURE_MILLISECONDS,
    );
    const chunks = await tx
      .select({
        trackNumber: schema.recordingChunks.trackNumber,
        chunkNumber: schema.recordingChunks.chunkNumber,
        state: schema.recordingChunks.state,
        byteLength: schema.recordingChunks.byteLength,
        startMilliseconds: schema.recordingChunks.startMilliseconds,
        durationMilliseconds: schema.recordingChunks.durationMilliseconds,
        objectKey: schema.recordingChunks.objectKey,
        createdAt: schema.recordingChunks.createdAt,
        uploadedAt: schema.recordingChunks.uploadedAt,
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
        ),
      );
    const lastActivity = Math.max(
      recording.startedAt.getTime(),
      recording.updatedAt.getTime(),
      ...chunks.map((chunk) =>
        Math.max(chunk.createdAt.getTime(), chunk.uploadedAt?.getTime() ?? 0),
      ),
    );
    if (lastActivity >= quietSince.getTime()) return null;
    const tracks = await tx
      .select({ trackNumber: schema.recordingTracks.trackNumber })
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
        ),
      );
    const dropped: typeof chunks = [];
    let recordingDuration = 0;
    let kept = 0;
    for (const track of tracks) {
      const own = chunks
        .filter((chunk) => chunk.trackNumber === track.trackNumber)
        .sort((a, b) => a.chunkNumber - b.chunkNumber);
      let count = 0;
      while (own[count]?.chunkNumber === count && own[count]!.state === "uploaded") count += 1;
      const keep = own.slice(0, count);
      dropped.push(...own.slice(count));
      const duration = keep.reduce(
        (longest, chunk) => Math.max(longest, chunk.startMilliseconds + chunk.durationMilliseconds),
        0,
      );
      recordingDuration = Math.max(recordingDuration, duration);
      kept += count;
      await tx
        .update(schema.recordingTracks)
        .set({
          chunkCount: count,
          totalBytes: keep.reduce((sum, chunk) => sum + chunk.byteLength, 0),
          durationMilliseconds: duration,
        })
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
            eq(schema.recordingTracks.trackNumber, track.trackNumber),
          ),
        );
    }
    for (const chunk of dropped) {
      await tx
        .delete(schema.recordingChunks)
        .where(
          and(
            eq(schema.recordingChunks.workspaceId, input.workspaceId),
            eq(schema.recordingChunks.recordingId, input.recordingId),
            eq(schema.recordingChunks.trackNumber, chunk.trackNumber),
            eq(schema.recordingChunks.chunkNumber, chunk.chunkNumber),
          ),
        );
    }
    await saveUnrecordedStretches(tx, input.workspaceId, input.recordingId);
    const errorCode = kept > 0 ? RECORDING_CAPTURE_INTERRUPTED : RECORDING_NO_AUDIO_RECEIVED;
    const [ended] = await tx
      .update(schema.recordings)
      .set({
        state: "failed",
        captureEndedAt: new Date(recording.startedAt.getTime() + recordingDuration),
        durationMilliseconds: recordingDuration,
        errorCode,
        errorMessage:
          kept > 0
            ? "The device recording this meeting stopped sending audio, and the rest never arrived"
            : "No audio from this meeting reached the server",
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .returning();
    await insertEvent(tx, ended!, "recording.finished", {
      durationMilliseconds: recordingDuration,
      versionId: null,
      interrupted: true,
      errorCode,
    });
    return { objectKeys: dropped.map((chunk) => chunk.objectKey), errorCode };
  });
}

/**
 * A meeting's audio is being deleted, by retention or because its owner
 * asked: stamp it, so nothing plays or transcribes it from now on, and
 * return the audio objects to delete. Repeating it returns the same objects.
 *
 * For retention it is null when there is nothing to do (the meeting is gone,
 * being deleted, still being captured or transcribed). When its owner asks
 * (`requested`), each of those is an error instead, and only the owner may.
 */
export async function beginRecordingAudioExpiry(
  db: Database,
  input: RecordingActor & { recordingId: string; requested?: boolean },
): Promise<string[] | null> {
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
    const nothingToDo = (refusal: () => Error) => {
      if (input.requested) throw refusal();
      return null;
    };
    if (!row || row.state === "deleting") return nothingToDo(() => new RecordingNotFoundError());
    if (input.requested && row.ownerSubjectId !== input.subjectId) {
      throw new RecordingForbiddenError();
    }
    if (row.purpose !== "meeting") {
      return nothingToDo(
        () => new RecordingConflictError("Only a meeting's audio can be deleted", "not_a_meeting"),
      );
    }
    if (row.state === "capturing") {
      return nothingToDo(
        () => new RecordingConflictError("This recording is still capturing", "still_capturing"),
      );
    }
    if (row.state !== "ready" && row.state !== "failed") {
      return nothingToDo(() => audioInUseError());
    }
    if (!row.audioDeletedAt) {
      const [pending] = await tx
        .select({ id: schema.recordingTranscriptVersions.id })
        .from(schema.recordingTranscriptVersions)
        .where(
          and(
            eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
            eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
            inArray(schema.recordingTranscriptVersions.state, ["queued", "processing"]),
          ),
        )
        .limit(1);
      if (pending) return nothingToDo(() => audioInUseError());
      await keepRecordingLimit(tx, input, row);
      await tx
        .update(schema.recordings)
        .set({ audioDeletedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        );
    }
    const [chunks, tracks] = await Promise.all([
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
    ]);
    return [
      ...new Set([
        ...chunks.map((chunk) => chunk.objectKey),
        ...tracks.flatMap((track) => (track.objectKey ? [track.objectKey] : [])),
        // Voice features from a scan the final transcript never collected.
        ...tracks.flatMap((track) =>
          track.kind === "video"
            ? []
            : [recordingSpeakerScanObjectKey({ ...input, trackNumber: track.trackNumber })],
        ),
      ]),
    ];
  });
}

/** A transcript is being made from the audio, so it can't be deleted yet. */
function audioInUseError(): RecordingConflictError {
  return new RecordingConflictError(
    "A transcript is being made from this meeting's audio; try again when it's done",
    "transcript_pending",
  );
}

/**
 * The audio objects are gone: drop the chunk rows and the tracks' pointers
 * at prepared audio, which also takes the meeting off the retention sweep.
 */
export async function completeRecordingAudioExpiry(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({ audioDeletedAt: schema.recordings.audioDeletedAt })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .for("update");
    if (!row?.audioDeletedAt) return;
    await tx
      .delete(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
        ),
      );
    await tx
      .update(schema.recordingTracks)
      .set({ preparedObjectKey: null, preparedBytes: null, preparedSha256: null })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
        ),
      );
  });
}
