import type { Recording, RecordingVisibility } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { recordingChunkObjectKey, recordingPreparedTrackObjectKey } from "./chunks";
import { RecordingConflictError, RecordingNotFoundError } from "./errors";
import { getRecording } from "./library";
import { type RecordingActor, insertEvent, loadViews, lockRecording, toVisibility } from "./rows";

/**
 * Browser recordings. An agent's recording of a browser tab is a recording
 * whose purpose is "browser", with one video track. The track's one chunk is
 * the frame bundle the browser host uploads; the worker encodes it into the
 * track's prepared MP4 and saves the action log beside it.
 */
export const BROWSER_RECORDING_BUNDLE_MIME_TYPE = "application/vnd.opengeni.browser-recording";

/** `text` cut to at most `maxBytes` of UTF-8 without splitting a character. */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** Where the browser host uploads a recording's frame bundle: its one chunk. */
export function browserRecordingBundleObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  sha256: string;
}): string {
  return recordingChunkObjectKey({ ...input, trackNumber: 0, chunkNumber: 0 });
}

/** Where the worker saves a browser recording's MP4. */
export function browserRecordingVideoObjectKey(input: {
  workspaceId: string;
  recordingId: string;
}): string {
  return recordingPreparedTrackObjectKey({ ...input, trackNumber: 0, extension: "mp4" });
}

/** Where the worker saves a browser recording's action log, beside its MP4. */
export function browserRecordingActionLogObjectKey(input: {
  workspaceId: string;
  recordingId: string;
}): string {
  return recordingPreparedTrackObjectKey({ ...input, trackNumber: 0, extension: "actions.json" });
}

export type CreateBrowserRecordingInput = RecordingActor & {
  accountId: string;
  /** The browser host's id for the recording. */
  recordingId: string;
  visibility: RecordingVisibility;
  startedAt: Date;
  durationMilliseconds: number;
  /** The uploaded frame bundle. */
  bundle: { byteLength: number; sha256: string };
};

/**
 * Record a browser recording whose bundle is uploaded; its video is made
 * next. Creating it again with the same bundle returns it as it is now.
 */
export async function createBrowserRecording(
  db: Database,
  input: CreateBrowserRecordingInput,
): Promise<{ recording: Recording; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const duration = Math.max(0, Math.round(input.durationMilliseconds));
    const objectKey = browserRecordingBundleObjectKey({
      workspaceId: input.workspaceId,
      recordingId: input.recordingId,
      sha256: input.bundle.sha256,
    });
    const inserted = await tx
      .insert(schema.recordings)
      .values({
        id: input.recordingId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.subjectId,
        limitedCredential: input.limitedCredential || null,
        visibility: toVisibility(input.visibility),
        title: `Browser recording ${input.startedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
        titleSource: "default",
        purpose: "browser",
        state: "processing",
        startedAt: input.startedAt,
        captureEndedAt: new Date(input.startedAt.getTime() + duration),
        durationMilliseconds: duration,
      })
      .onConflictDoNothing({ target: schema.recordings.id })
      .returning();
    const created = inserted.length > 0;
    if (created) {
      const scope = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        trackNumber: 0,
      };
      await tx.insert(schema.recordingTracks).values({
        ...scope,
        kind: "video",
        source: "browser_tab",
        mimeType: BROWSER_RECORDING_BUNDLE_MIME_TYPE,
        chunkCount: 1,
        totalBytes: input.bundle.byteLength,
        durationMilliseconds: duration,
      });
      await tx.insert(schema.recordingChunks).values({
        ...scope,
        chunkNumber: 0,
        byteLength: input.bundle.byteLength,
        sha256: input.bundle.sha256,
        startMilliseconds: 0,
        durationMilliseconds: duration,
        objectKey,
        state: "uploaded",
        uploadedAt: sql`clock_timestamp()`,
      });
      await insertEvent(tx, inserted[0]!, "recording.started", {
        startedAt: input.startedAt.toISOString(),
        trackCount: 1,
      });
      await insertEvent(tx, inserted[0]!, "recording.finished", {
        durationMilliseconds: duration,
      });
    }
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    const [chunk] = row
      ? await tx
          .select({ objectKey: schema.recordingChunks.objectKey })
          .from(schema.recordingChunks)
          .where(
            and(
              eq(schema.recordingChunks.workspaceId, input.workspaceId),
              eq(schema.recordingChunks.recordingId, input.recordingId),
              eq(schema.recordingChunks.trackNumber, 0),
              eq(schema.recordingChunks.chunkNumber, 0),
            ),
          )
      : [];
    // A reused id: another workspace's or person's, a meeting, or another bundle.
    if (
      !row ||
      row.ownerSubjectId !== input.subjectId ||
      row.purpose !== "browser" ||
      row.state === "deleting" ||
      chunk?.objectKey !== objectKey
    ) {
      throw new RecordingConflictError("This recording id is already used", "recording_id_taken");
    }
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    return { recording: recording!, created };
  });
}

/** A browser recording's state for its save, with why its video failed if it
 * did; null when there is none yet. */
export async function findBrowserRecording(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ recording: Recording; errorMessage: string | null } | null> {
  let recording: Recording;
  try {
    recording = await getRecording(db, input);
  } catch (error) {
    if (error instanceof RecordingNotFoundError) return null;
    throw error;
  }
  if (recording.purpose !== "browser") return null;
  if (recording.state !== "failed") return { recording, errorMessage: null };
  const [row] = await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (tx) =>
      await tx
        .select({ errorMessage: schema.recordings.errorMessage })
        .from(schema.recordings)
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        ),
  );
  return { recording, errorMessage: row?.errorMessage ?? null };
}

/** The bundle the worker encodes, while the recording still needs its video. */
export async function claimBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{ recording: Recording; bundle: { objectKey: string; sha256: string } } | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input, input.recordingId);
    if (row.purpose !== "browser" || row.state !== "processing") return null;
    const [chunk] = await tx
      .select({
        objectKey: schema.recordingChunks.objectKey,
        sha256: schema.recordingChunks.sha256,
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
          eq(schema.recordingChunks.trackNumber, 0),
          eq(schema.recordingChunks.chunkNumber, 0),
        ),
      );
    if (!chunk) throw new RecordingNotFoundError("The recording has no bundle");
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    return { recording: recording!, bundle: chunk };
  });
}

/** The worker made the video: the track is playable and the recording ready. */
export async function completeBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    video: {
      objectKey: string;
      bytes: number;
      sha256: string;
      durationMilliseconds: number;
      width: number;
      height: number;
      frameCount: number;
    };
  },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input, input.recordingId);
    if (row.purpose !== "browser" || row.state !== "processing") return false;
    const duration = Math.max(0, Math.round(input.video.durationMilliseconds));
    await tx
      .update(schema.recordingTracks)
      .set({
        preparedObjectKey: input.video.objectKey,
        preparedBytes: input.video.bytes,
        preparedSha256: input.video.sha256,
        durationMilliseconds: duration,
        videoWidth: input.video.width,
        videoHeight: input.video.height,
        videoFrameCount: input.video.frameCount,
      })
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
          eq(schema.recordingTracks.trackNumber, 0),
        ),
      );
    await tx
      .update(schema.recordings)
      .set({
        state: "ready",
        durationMilliseconds: duration,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return true;
  });
}

/** The video could not be made; `errorCode` and `errorMessage` say why. */
export async function failBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & { recordingId: string; errorCode: string; errorMessage: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const row = await lockRecording(tx, input, input.recordingId);
    if (row.purpose !== "browser" || row.state !== "processing") return false;
    await tx
      .update(schema.recordings)
      .set({
        state: "failed",
        errorCode: input.errorCode.slice(0, 128) || "processing_failed",
        errorMessage: truncateUtf8(input.errorMessage, 2048) || null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    return true;
  });
}

/** A browser recording's saved video, for copying it into a chat's files.
 * `readyForMilliseconds` is how long ago it became ready, on the database's
 * clock, so callers can time a grace window without comparing clocks. */
export async function getBrowserRecordingVideo(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<{
  objectKey: string;
  actionLogObjectKey: string;
  bytes: number;
  sha256: string;
  durationMilliseconds: number;
  width: number;
  height: number;
  frameCount: number;
  readyForMilliseconds: number;
} | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await tx
      .select({
        track: schema.recordingTracks,
        purpose: schema.recordings.purpose,
        readyForMilliseconds:
          sql<number>`greatest(0, floor(extract(epoch from clock_timestamp() - ${schema.recordings.updatedAt}) * 1000))`.mapWith(
            Number,
          ),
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
          eq(schema.recordingTracks.trackNumber, 0),
          eq(schema.recordings.state, "ready"),
        ),
      );
    const track = row?.purpose === "browser" ? row.track : null;
    if (
      !track?.preparedObjectKey ||
      track.preparedBytes === null ||
      !track.preparedSha256 ||
      track.videoWidth === null ||
      track.videoHeight === null ||
      track.videoFrameCount === null
    ) {
      return null;
    }
    return {
      objectKey: track.preparedObjectKey,
      actionLogObjectKey: browserRecordingActionLogObjectKey(input),
      bytes: Number(track.preparedBytes),
      sha256: track.preparedSha256,
      durationMilliseconds: track.durationMilliseconds,
      width: track.videoWidth,
      height: track.videoHeight,
      frameCount: track.videoFrameCount,
      readyForMilliseconds: row!.readyForMilliseconds,
    };
  });
}
