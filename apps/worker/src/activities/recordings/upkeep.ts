import {
  RecordingNotFoundError,
  type StalledRecordingWork,
  beginRecordingAudioExpiry,
  completeRecordingAudioExpiry,
  endAbandonedRecordingCapture,
  getRecording,
  getRecordingTrackPreparedObject,
  listDeletingRecordingObjectKeys,
  listDueRecordingRetention,
  listRecordingChunks,
  listStalledRecordingWork,
  listUncompactedRecordingTracks,
  markRecordingDeleting,
  purgeDeletingRecording,
} from "@opengeni/db";
import { classifyObjectStorageFailure, type ObjectStorage } from "@opengeni/storage";
import { ApplicationFailure } from "@temporalio/activity";
import { inBackground } from "../recording-priority";
import type { ControlActivityServices } from "../types";
import { KEPT_AUDIO_SUFFIX, type KeptTrackAudio } from "./kept-audio";
import { MINUTE_MILLISECONDS } from "./piece-transcription";
import type { RecordingProviders } from "./providers";
import type { RecordingWorkInput } from "./work-input";

/** The longest one compaction sweep keeps converting before it leaves the rest for the next. */
const COMPACTION_SWEEP_MILLISECONDS = 2 * MINUTE_MILLISECONDS;

/** Deletes recordings, resumes their workflows, and applies retention and compaction. */
export function createRecordingUpkeep({
  services,
  heartbeat,
  cancellation,
  preparedTrackAudio,
}: {
  services: () => Promise<ControlActivityServices>;
  heartbeat: RecordingProviders["heartbeat"];
  cancellation: RecordingProviders["cancellation"];
  preparedTrackAudio: KeptTrackAudio["preparedTrackAudio"];
}) {
  /**
   * Delete what is still stored under a deleted recording's prefix: an object
   * whose key was dropped from the rows before its own deletion went through.
   * The rows go next, and with them the last trace of where the audio is.
   */
  async function deleteUnlistedObjects(
    objectStorage: ObjectStorage,
    input: RecordingWorkInput,
    prefix: string,
  ): Promise<number> {
    if (!objectStorage.listObjects) return 0;
    let deleted = 0;
    let continuationToken: string | undefined;
    do {
      let page: Awaited<ReturnType<NonNullable<ObjectStorage["listObjects"]>>>;
      try {
        page = await objectStorage.listObjects({
          prefix,
          ...(continuationToken ? { continuationToken } : {}),
        });
      } catch (error) {
        if (classifyObjectStorageFailure(error) !== "refused") throw error;
        // Storage that may not be listed must not keep the recording undeletable.
        const { observability } = await services();
        observability.warn("deleted recording's storage could not be listed", {
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
        });
        return deleted;
      }
      for (const { key } of page.objects) {
        if (!key.startsWith(prefix)) continue;
        await objectStorage.deleteObject(key);
        deleted += 1;
        if (deleted % 50 === 0) heartbeat({ deleted });
      }
      continuationToken = page.nextContinuationToken;
    } while (continuationToken);
    return deleted;
  }

  /**
   * Remove a deleted recording's audio, then its rows. Deleting a missing
   * object succeeds, so repeating this is harmless.
   */
  async function deleteRecordingMedia(
    input: RecordingWorkInput,
  ): Promise<{ deleted: number; purged: boolean }> {
    const { db, objectStorage } = await services();
    const actor = {
      workspaceId: input.workspaceId,
      subjectId: input.ownerSubjectId,
      recordingId: input.recordingId,
    };
    const keys = await listDeletingRecordingObjectKeys(db, actor);
    if (keys === null) return { deleted: 0, purged: false };
    if (!objectStorage)
      throw ApplicationFailure.retryable("Object storage is unavailable", "storage_unavailable");
    const prefix = `workspaces/${input.workspaceId}/recordings/${input.recordingId}/`;
    let deleted = 0;
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      await objectStorage.deleteObject(key);
      deleted += 1;
      if (deleted % 50 === 0) heartbeat({ deleted });
    }
    deleted += await deleteUnlistedObjects(objectStorage, input, prefix);
    return { deleted, purged: await purgeDeletingRecording(db, actor) };
  }

  /** Start workflows for transcripts and deletions that never got one. */
  async function recoverRecordingWorkflows(): Promise<{
    found: number;
    started: number;
    failed: number;
  }> {
    const { db, startRecordingWorkflow, observability } = await services();
    if (!startRecordingWorkflow) return { found: 0, started: 0, failed: 0 };
    const work: StalledRecordingWork[] = await listStalledRecordingWork(db, 50);
    let started = 0;
    let failed = 0;
    for (const item of work) {
      try {
        if ((await startRecordingWorkflow(item)) === "started") started += 1;
      } catch (error) {
        failed += 1;
        observability.warn("recording workflow recovery start failed", {
          workspaceId: item.workspaceId,
          recordingId: item.recordingId,
          kind: item.kind,
          errorClass: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    return { found: work.length, started, failed };
  }

  /**
   * Apply each workspace's recording retention: delete the audio of meetings
   * past their audio period (the transcript stays), and delete meetings past
   * their transcript period, as their owner would. Captures whose device
   * never came back end too: a dictation is deleted, a meeting keeps the audio
   * that arrived for its owner to transcribe. Then bring meetings kept the
   * earlier way to one compact file per track, for a bounded time.
   */
  async function applyRecordingRetention(): Promise<{
    found: number;
    audioDeleted: number;
    recordingsDeleted: number;
    /** Meetings ended because the device recording them never came back. */
    capturesEnded: number;
    failed: number;
    /** Earlier meetings brought to one compact file per track. */
    compaction: Awaited<ReturnType<typeof compactKeptRecordingAudio>>;
  }> {
    const { db, objectStorage, startRecordingWorkflow, observability } = await services();
    const due = await listDueRecordingRetention(db, 50);
    let audioDeleted = 0;
    let recordingsDeleted = 0;
    let capturesEnded = 0;
    let failed = 0;
    for (const item of due) {
      const actor = { workspaceId: item.workspaceId, subjectId: item.ownerSubjectId };
      try {
        if (item.kind === "abandoned_capture") {
          const ended = await endAbandonedRecordingCapture(db, {
            ...actor,
            recordingId: item.recordingId,
          });
          if (ended === null) continue;
          const prefix = `workspaces/${item.workspaceId}/recordings/${item.recordingId}/`;
          if (ended.objectKeys.length > 0 && !objectStorage) {
            // The pieces are no longer listed; they stay stored until the recording is deleted.
            observability.warn("abandoned capture pieces were not deleted", {
              workspaceId: item.workspaceId,
              recordingId: item.recordingId,
              count: ended.objectKeys.length,
            });
          }
          for (const key of ended.objectKeys) {
            if (objectStorage && key.startsWith(prefix)) await objectStorage.deleteObject(key);
          }
          capturesEnded += 1;
          continue;
        }
        if (item.kind === "recording") {
          await markRecordingDeleting(db, { ...actor, recordingId: item.recordingId });
          // The recovery sweep starts it later if this start fails.
          await startRecordingWorkflow?.({
            kind: "deletion",
            accountId: item.accountId,
            workspaceId: item.workspaceId,
            recordingId: item.recordingId,
            versionId: null,
            ownerSubjectId: item.ownerSubjectId,
          });
          recordingsDeleted += 1;
          continue;
        }
        if (!objectStorage) {
          throw ApplicationFailure.retryable(
            "Object storage is unavailable",
            "storage_unavailable",
          );
        }
        const keys = await beginRecordingAudioExpiry(db, {
          ...actor,
          recordingId: item.recordingId,
        });
        if (keys === null) continue;
        const prefix = `workspaces/${item.workspaceId}/recordings/${item.recordingId}/`;
        for (const key of keys) {
          if (key.startsWith(prefix)) await objectStorage.deleteObject(key);
        }
        await completeRecordingAudioExpiry(db, { ...actor, recordingId: item.recordingId });
        audioDeleted += 1;
      } catch (error) {
        if (error instanceof RecordingNotFoundError) continue;
        failed += 1;
        observability.warn("recording retention failed", {
          workspaceId: item.workspaceId,
          recordingId: item.recordingId,
          kind: item.kind,
          error: error instanceof Error ? error.message.slice(0, 1_000) : String(error),
        });
      }
    }
    const compaction = await compactKeptRecordingAudio(Date.now() + COMPACTION_SWEEP_MILLISECONDS);
    return {
      found: due.length,
      audioDeleted,
      recordingsDeleted,
      capturesEnded,
      failed,
      compaction,
    };
  }

  /**
   * Bring finished meetings kept the earlier way to one compact file per
   * track: write each track's kept file again in `ARCHIVAL_AUDIO_FORMAT` and
   * delete its uploaded pieces, as a new transcript does. It starts no
   * track after `deadline`, so a sweep stays short and the next one goes on.
   */
  async function compactKeptRecordingAudio(deadline: number): Promise<{
    found: number | null;
    compacted: number;
    failed: number;
    bytesBefore: number;
    bytesAfter: number;
  }> {
    const { db, objectStorage, settings, observability } = await services();
    const result = {
      found: null as number | null,
      compacted: 0,
      failed: 0,
      bytesBefore: 0,
      bytesAfter: 0,
    };
    if (!objectStorage) return result;
    const due = await listUncompactedRecordingTracks(db, {
      keptSuffix: KEPT_AUDIO_SUFFIX,
    });
    result.found = due.length;
    for (const item of due) {
      if (Date.now() >= deadline) break;
      const actor = {
        workspaceId: item.workspaceId,
        subjectId: item.ownerSubjectId,
      };
      try {
        const [recording, chunks, before] = await Promise.all([
          getRecording(db, { ...actor, recordingId: item.recordingId }),
          listRecordingChunks(db, {
            ...actor,
            recordingId: item.recordingId,
            trackNumber: item.trackNumber,
          }),
          getRecordingTrackPreparedObject(db, {
            ...actor,
            recordingId: item.recordingId,
            trackNumber: item.trackNumber,
          }),
        ]);
        const track = recording.tracks.find((entry) => entry.trackNumber === item.trackNumber);
        if (!track || track.kind !== "audio" || chunks.length === 0 || !before) continue;
        const offsetMilliseconds = Math.min(...chunks.map((chunk) => chunk.startMilliseconds));
        const kept = await inBackground(() =>
          preparedTrackAudio({
            db,
            objectStorage,
            settings,
            actor,
            recordingId: item.recordingId,
            trackNumber: item.trackNumber,
            mimeType: track.mimeType,
            chunks,
            offsetMilliseconds,
            knownDurationMilliseconds: Math.max(0, track.durationMilliseconds - offsetMilliseconds),
            signal: cancellation(),
            store: true,
          }),
        );
        const piecesBytes = before.chunkObjectsDeleted ? 0 : track.totalBytes;
        result.compacted += 1;
        result.bytesBefore += before.bytes + piecesBytes;
        result.bytesAfter += kept.bytes.byteLength;
        observability.info("recording audio kept compact", {
          workspaceId: item.workspaceId,
          recordingId: item.recordingId,
          trackNumber: item.trackNumber,
          durationMilliseconds: track.durationMilliseconds,
          bytesBefore: before.bytes + piecesBytes,
          bytesAfter: kept.bytes.byteLength,
        });
      } catch (error) {
        if (error instanceof RecordingNotFoundError) continue;
        result.failed += 1;
        observability.warn("keeping recording audio compact failed", {
          workspaceId: item.workspaceId,
          recordingId: item.recordingId,
          trackNumber: item.trackNumber,
          error: error instanceof Error ? error.message.slice(0, 1_000) : String(error),
        });
      }
    }
    return result;
  }
  return { deleteRecordingMedia, recoverRecordingWorkflows, applyRecordingRetention };
}
