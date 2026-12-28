import type { Settings } from "@opengeni/config";
import {
  type Database,
  RecordingNotFoundError,
  getRecordingTrackPreparedObject,
  listRecordingChunks,
  markRecordingTrackChunkObjectsDeleted,
  recordingPreparedTrackObjectKey,
  setRecordingTrackPrepared,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import { createHash } from "node:crypto";
import {
  ARCHIVAL_AUDIO_FORMAT,
  RecordingAudioError,
  prepareRecordingTrackAudio,
  preparedAudioFormat,
  recordingAudioContainer,
  transcodeRecordingAudio,
} from "../recording-audio";
import { readTrackChunk } from "./piece-transcription";
import type { RecordingProviders } from "./providers";
import { PermanentRecordingFailure } from "./work-input";

/**
 * Names a meeting's kept track files (`track-1.opus16.m4a`). Bump it when
 * the preparation changes what a model or the player hears, so files made
 * the old way are built again instead of reused: from the uploaded pieces
 * while they are kept, else from the old file. Files made before meetings
 * were kept compact are named `timeline`.
 */
const KEPT_AUDIO_REVISION = "opus16";

/** Revisions whose files are on the recording's timeline, with its holes filled. */
const TIMELINE_KEPT_REVISIONS = ["timeline", KEPT_AUDIO_REVISION] as const;

/** How a kept track file's key ends. */
export const KEPT_AUDIO_SUFFIX = `.${KEPT_AUDIO_REVISION}.${ARCHIVAL_AUDIO_FORMAT.extension}`;

/** Where a track's kept audio is stored, in the current kept format. */
export function keptTrackObjectKey(input: {
  actor: { workspaceId: string };
  recordingId: string;
  trackNumber: number;
}): string {
  return recordingPreparedTrackObjectKey({
    workspaceId: input.actor.workspaceId,
    recordingId: input.recordingId,
    trackNumber: input.trackNumber,
    extension: `${KEPT_AUDIO_REVISION}.${ARCHIVAL_AUDIO_FORMAT.extension}`,
  });
}

/** A meeting track's one kept audio file, made from its uploaded pieces and replacing them. */
export function createKeptTrackAudio({
  heartbeat,
}: {
  heartbeat: RecordingProviders["heartbeat"];
}) {
  /**
   * The track's kept file (`objectKey`) is stored and recorded: delete its
   * uploaded pieces, then note that they are gone. Deleting a missing object
   * succeeds, so a stop between the two only repeats the deletes next time.
   * The chunk rows stay; they place the track on the recording's timeline.
   */
  async function deleteTrackChunkObjects(input: {
    db: Database;
    objectStorage: ObjectStorage;
    actor: { workspaceId: string; subjectId: string };
    recordingId: string;
    trackNumber: number;
    objectKey: string;
  }): Promise<number> {
    const track = {
      ...input.actor,
      recordingId: input.recordingId,
      trackNumber: input.trackNumber,
    };
    const chunks = await listRecordingChunks(input.db, track);
    const prefix = `workspaces/${input.actor.workspaceId}/recordings/${input.recordingId}/`;
    let deleted = 0;
    for (const chunk of chunks) {
      if (!chunk.objectKey.startsWith(prefix)) continue;
      await input.objectStorage.deleteObject(chunk.objectKey);
      deleted += 1;
      if (deleted % 100 === 0) heartbeat({ phase: "compacting", deleted });
    }
    await markRecordingTrackChunkObjectsDeleted(input.db, {
      ...track,
      objectKey: input.objectKey,
    });
    return deleted;
  }

  /**
   * The track's kept audio when it is already in the current kept format,
   * deleting uploaded pieces an earlier attempt left unless `keepChunks`;
   * null otherwise.
   */
  async function currentKeptTrackAudio(input: {
    db: Database;
    objectStorage: ObjectStorage;
    actor: { workspaceId: string; subjectId: string };
    recordingId: string;
    trackNumber: number;
    keepChunks?: boolean | undefined;
  }): Promise<Uint8Array | null> {
    const objectKey = keptTrackObjectKey(input);
    const existing = await getRecordingTrackPreparedObject(input.db, {
      ...input.actor,
      recordingId: input.recordingId,
      trackNumber: input.trackNumber,
    });
    if (existing?.objectKey !== objectKey) return null;
    const stored = await input.objectStorage.getObjectBytes(existing.objectKey);
    if (!stored || stored.bytes.byteLength !== existing.bytes) return null;
    if (!existing.chunkObjectsDeleted && !input.keepChunks) {
      await deleteTrackChunkObjects({ ...input, objectKey });
    }
    return stored.bytes;
  }

  /**
   * The track's prepared file. A meeting's is its kept audio
   * (`ARCHIVAL_AUDIO_FORMAT`): reused when an earlier version made it,
   * otherwise built from the uploaded pieces, or from the old kept file once
   * those are gone, and stored for playback and re-runs. Once it is stored
   * the uploaded pieces are deleted, so a meeting keeps one compact file per
   * track.
   *
   * Without `store` it is only built, in the source's codec: a dictation's
   * text is waited for, its audio is never played back here, and the
   * dictation is deleted soon after, so a slow or busy object store doesn't
   * hold up the text.
   */
  async function preparedTrackAudio(input: {
    db: Database;
    objectStorage: ObjectStorage;
    settings: Settings;
    actor: { workspaceId: string; subjectId: string };
    recordingId: string;
    trackNumber: number;
    mimeType: string;
    chunks: ReadonlyArray<{
      chunkNumber: number;
      startMilliseconds: number;
      durationMilliseconds: number;
      objectKey: string;
    }>;
    offsetMilliseconds: number;
    knownDurationMilliseconds: number;
    signal: AbortSignal | undefined;
    store: boolean;
    /** Chunks already read for this track, by number; read ones are added. */
    chunkBytes?: Map<number, Uint8Array> | undefined;
    /** Leave the uploaded pieces; whoever asked deletes them later. */
    keepChunks?: boolean | undefined;
  }): Promise<{
    bytes: Uint8Array;
    mimeType: string;
    extension: string;
    durationMilliseconds: number;
    /** Bytes this call wrote to storage: 0 when an earlier version's file was reused. */
    storedBytes: number;
  }> {
    const container = recordingAudioContainer(input.mimeType);
    if (!container) throw new PermanentRecordingFailure("invalid_audio");
    const fromChunks = (format = preparedAudioFormat(container)) =>
      prepareRecordingTrackAudio({
        chunks: input.chunks,
        mimeType: input.mimeType,
        format,
        ffmpegPath: input.settings.voiceInputFfmpegPath,
        signal: input.signal,
        onProgress: () => heartbeat({ phase: "preparing", trackNumber: input.trackNumber }),
        readChunk: (chunk) => readTrackChunk(input.objectStorage, chunk, input.chunkBytes),
      });
    if (!input.store) {
      heartbeat({ phase: "preparing", trackNumber: input.trackNumber });
      return { ...(await fromChunks()), storedBytes: 0 };
    }
    const format = ARCHIVAL_AUDIO_FORMAT;
    const track = {
      ...input.actor,
      recordingId: input.recordingId,
      trackNumber: input.trackNumber,
    };
    const objectKey = keptTrackObjectKey(input);
    const current = await currentKeptTrackAudio(input);
    if (current) {
      return {
        bytes: current,
        mimeType: format.mimeType,
        extension: format.extension,
        durationMilliseconds: input.knownDurationMilliseconds,
        storedBytes: 0,
      };
    }
    const existing = await getRecordingTrackPreparedObject(input.db, track);
    heartbeat({ phase: "preparing", trackNumber: input.trackNumber });
    /** The old kept file, written again in the kept format, when the pieces are gone. */
    const fromKept = async (kept: { objectKey: string }) => {
      const stored = await input.objectStorage.getObjectBytes(kept.objectKey);
      if (!stored) {
        throw new RecordingAudioError(
          `Track ${input.trackNumber}'s kept audio is missing`,
          "missing_chunk",
        );
      }
      const transcoded = await transcodeRecordingAudio({
        audio: {
          bytes: stored.bytes,
          extension: kept.objectKey.split(".").at(-1) ?? "webm",
        },
        format,
        ffmpegPath: input.settings.voiceInputFfmpegPath,
        signal: input.signal,
      });
      return {
        ...transcoded,
        durationMilliseconds: transcoded.durationMilliseconds ?? input.knownDurationMilliseconds,
      };
    };
    let prepared: {
      bytes: Uint8Array;
      mimeType: string;
      extension: string;
      durationMilliseconds: number;
    };
    // A kept file already on the recording's timeline is written again from
    // itself: one read instead of every piece. Files made before tracks kept
    // their timeline closed up the capture's holes, so those are built again
    // from the pieces while they are kept.
    const keptName = existing?.objectKey.split("/").at(-1) ?? "";
    const onTimeline =
      existing !== null &&
      (existing.chunkObjectsDeleted ||
        TIMELINE_KEPT_REVISIONS.some((revision) =>
          keptName.startsWith(`track-${input.trackNumber}.${revision}.`),
        ));
    if (existing && onTimeline) {
      try {
        prepared = await fromKept(existing);
      } catch (error) {
        if (
          existing.chunkObjectsDeleted ||
          !(error instanceof RecordingAudioError) ||
          error.code !== "missing_chunk"
        )
          throw error;
        prepared = await fromChunks(format);
      }
    } else {
      try {
        prepared = await fromChunks(format);
      } catch (error) {
        // Another worker kept the track compact meanwhile and deleted the pieces.
        if (!(error instanceof RecordingAudioError) || error.code !== "missing_chunk") throw error;
        const now = await getRecordingTrackPreparedObject(input.db, track);
        if (!now?.chunkObjectsDeleted) throw error;
        prepared = await fromKept(now);
      }
    }
    await input.objectStorage.putObject({
      key: objectKey,
      contentType: prepared.mimeType,
      body: prepared.bytes,
      sha256: createHash("sha256").update(prepared.bytes).digest("hex"),
    });
    try {
      await setRecordingTrackPrepared(input.db, {
        ...track,
        objectKey,
        bytes: prepared.bytes.byteLength,
        durationMilliseconds: input.offsetMilliseconds + prepared.durationMilliseconds,
      });
    } catch (error) {
      // Deleted meanwhile: its deletion listed keys before this one existed.
      if (error instanceof RecordingNotFoundError)
        await input.objectStorage.deleteObject(objectKey);
      throw error;
    }
    // The file this one replaces, made under an older name.
    if (existing && existing.objectKey !== objectKey) {
      await input.objectStorage.deleteObject(existing.objectKey).catch(() => undefined);
    }
    if (!input.keepChunks) await deleteTrackChunkObjects({ ...input, objectKey });
    return { ...prepared, storedBytes: prepared.bytes.byteLength };
  }
  return { deleteTrackChunkObjects, preparedTrackAudio };
}

export type KeptTrackAudio = ReturnType<typeof createKeptTrackAudio>;
