import type {
  Recording,
  RecordingTranscriptVersion,
  RecordingTranscriptionOptions,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { CreditDebitAttribution } from "../credit-debit-attribution";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { saveUnrecordedStretches } from "./chunks";
import { RecordingConflictError, RecordingForbiddenError } from "./errors";
import {
  type RecordingActor,
  insertEvent,
  loadViews,
  lockRecording,
  recordingTitleSourceOutranks,
  recordingTranscriptVersionView,
} from "./rows";

/** The provider and model a new transcript version uses, already resolved by the caller. */
export type RecordingTranscriptionChoice = {
  providerId: string;
  model: string;
  options: RecordingTranscriptionOptions;
  /** Who a deployment-funded transcript is billed to, from the request that asked for it. */
  creditAttribution?: CreditDebitAttribution | undefined;
};

export type FinalizeRecordingInput = RecordingActor & {
  recordingId: string;
  endedAt?: Date | undefined;
  tracks: ReadonlyArray<{ trackNumber: number; chunkCount: number }>;
  transcription: RecordingTranscriptionChoice;
  versionId: string;
  /**
   * The transcript can't start, for example because the payer has no credits
   * for the model: capture still ends, and version 1 is stored already
   * failed with this code, so the meeting reads as failed with a reason
   * instead of waiting for a finalize that is refused every time.
   */
  transcriptRefusedCode?: string | undefined;
  /**
   * The name of the owner's calendar event the meeting was of, read before
   * finalizing: saved with the end of capture, so its transcript and notes
   * never start under an earlier name. Kept only while nothing that
   * outranks a calendar named it.
   */
  calendarTitle?: string | undefined;
};

/**
 * End capture. Every track's chunks 0..chunkCount-1 must be uploaded and no
 * other chunk may exist. Queues transcript version 1 and records
 * `recording.finished` (and `recording.transcript.failed` when the transcript
 * was refused). Finalizing again with the same counts returns the existing
 * state.
 */
export async function finalizeRecording(
  db: Database,
  input: FinalizeRecordingInput,
): Promise<{ recording: Recording; version: RecordingTranscriptVersion; finalized: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const tracks = await tx
      .select()
      .from(schema.recordingTracks)
      .where(
        and(
          eq(schema.recordingTracks.workspaceId, input.workspaceId),
          eq(schema.recordingTracks.recordingId, input.recordingId),
        ),
      );
    const requested = new Map(input.tracks.map((track) => [track.trackNumber, track.chunkCount]));
    if (
      requested.size !== input.tracks.length ||
      tracks.length !== requested.size ||
      tracks.some((track) => !requested.has(track.trackNumber))
    ) {
      throw new RecordingConflictError("Finalize must list every track once", "track_mismatch");
    }
    if (recording.state !== "capturing") {
      const sameCounts = tracks.every(
        (track) => track.chunkCount === requested.get(track.trackNumber),
      );
      const [version] = await tx
        .select()
        .from(schema.recordingTranscriptVersions)
        .where(
          and(
            eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
            eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
          ),
        )
        .orderBy(asc(schema.recordingTranscriptVersions.versionNumber))
        .limit(1);
      if (!sameCounts || !version) {
        throw new RecordingConflictError(
          "This recording is already finalized",
          "already_finalized",
        );
      }
      const [view] = await loadViews(tx, input.workspaceId, [recording]);
      return {
        recording: view!,
        version: recordingTranscriptVersionView(version),
        finalized: false,
      };
    }
    const chunks = await tx
      .select({
        trackNumber: schema.recordingChunks.trackNumber,
        chunkNumber: schema.recordingChunks.chunkNumber,
        state: schema.recordingChunks.state,
        byteLength: schema.recordingChunks.byteLength,
        endMilliseconds: sql<number>`${schema.recordingChunks.startMilliseconds} + ${schema.recordingChunks.durationMilliseconds}`,
      })
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, input.recordingId),
        ),
      );
    let recordingDuration = 0;
    let totalChunks = 0;
    for (const track of tracks) {
      const count = requested.get(track.trackNumber)!;
      const own = chunks.filter((chunk) => chunk.trackNumber === track.trackNumber);
      const numbers = new Set(own.map((chunk) => chunk.chunkNumber));
      for (let index = 0; index < count; index += 1) {
        if (!numbers.has(index)) {
          throw new RecordingConflictError(
            `Track ${track.trackNumber} is missing chunk ${index}`,
            "missing_chunks",
          );
        }
      }
      if (own.some((chunk) => chunk.chunkNumber >= count)) {
        throw new RecordingConflictError(
          `Track ${track.trackNumber} has chunks past ${count - 1}`,
          "extra_chunks",
        );
      }
      if (own.some((chunk) => chunk.state !== "uploaded")) {
        throw new RecordingConflictError(
          `Track ${track.trackNumber} has chunks that are not uploaded`,
          "chunks_not_uploaded",
        );
      }
      const duration = own.reduce(
        (longest, chunk) => Math.max(longest, Number(chunk.endMilliseconds)),
        0,
      );
      const bytes = own.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      recordingDuration = Math.max(recordingDuration, duration);
      totalChunks += count;
      await tx
        .update(schema.recordingTracks)
        .set({ chunkCount: count, totalBytes: bytes, durationMilliseconds: duration })
        .where(
          and(
            eq(schema.recordingTracks.workspaceId, input.workspaceId),
            eq(schema.recordingTracks.recordingId, input.recordingId),
            eq(schema.recordingTracks.trackNumber, track.trackNumber),
          ),
        );
    }
    if (totalChunks === 0) {
      throw new RecordingConflictError("This recording has no audio", "empty_recording");
    }
    await saveUnrecordedStretches(tx, input.workspaceId, input.recordingId);
    const endedAt = input.endedAt ?? new Date();
    const refusedCode = input.transcriptRefusedCode?.slice(0, 128) ?? null;
    const calendarTitle =
      input.calendarTitle?.replace(/\s+/gu, " ").trim().slice(0, 300).trim() ?? "";
    const named =
      calendarTitle.length > 0 &&
      recording.purpose === "meeting" &&
      recordingTitleSourceOutranks("calendar", recording.titleSource);
    const [finalized] = await tx
      .update(schema.recordings)
      .set({
        state: refusedCode ? "failed" : "processing",
        captureEndedAt: endedAt < recording.startedAt ? recording.startedAt : endedAt,
        durationMilliseconds: recordingDuration,
        ...(named ? { title: calendarTitle, titleSource: "calendar" as const } : {}),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      )
      .returning();
    const [version] = await tx
      .insert(schema.recordingTranscriptVersions)
      .values({
        id: input.versionId,
        accountId: recording.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionNumber: 1,
        providerId: input.transcription.providerId,
        model: input.transcription.model,
        options: input.transcription.options,
        requestedBySubjectId: input.subjectId,
        creditAttribution: input.transcription.creditAttribution ?? null,
        ...(refusedCode
          ? {
              state: "failed" as const,
              errorCode: refusedCode,
              completedAt: sql`clock_timestamp()`,
            }
          : {}),
      })
      .returning();
    await insertEvent(tx, finalized!, "recording.finished", {
      durationMilliseconds: recordingDuration,
      versionId: version!.id,
    });
    if (refusedCode) {
      await insertEvent(tx, finalized!, "recording.transcript.failed", {
        versionId: version!.id,
        versionNumber: version!.versionNumber,
        providerId: version!.providerId,
        model: version!.model,
        errorCode: refusedCode,
      });
    }
    const [view] = await loadViews(tx, input.workspaceId, [finalized!]);
    return { recording: view!, version: recordingTranscriptVersionView(version!), finalized: true };
  });
}
