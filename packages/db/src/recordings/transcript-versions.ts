import {
  type ImportedRecordingTranscriptSegment,
  RECORDING_IMPORT_MODEL,
  RECORDING_IMPORT_PROVIDER_ID,
  type Recording,
  type RecordingTranscriptVersion,
  type RecordingVisibility,
  recordingImportedSpeakerLabel,
  recordingTranscriptImported,
} from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { CreditDebitAttribution } from "../credit-debit-attribution";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";
import { RecordingConflictError, RecordingNotFoundError } from "./errors";
import type { RecordingTranscriptionChoice } from "./finalize";
import { RECORDING_NO_AUDIO_RECEIVED } from "./retention";
import {
  type RecordingActor,
  type RecordingChunk,
  type RecordingRow,
  defaultTitle,
  insertEvent,
  loadViews,
  lockRecording,
  recordingTranscriptVersionView,
  toVisibility,
} from "./rows";
import { insertTranscriptSegments } from "./transcript-completion";
import { deletePieceResults } from "./transcript-pieces";

/** The error code of a version a newer one replaced before it finished. */
export const RECORDING_TRANSCRIPT_SUPERSEDED = "superseded";

/**
 * Queue another transcript version over the same audio, for example with a
 * newer model. A version still being made is replaced when the recording's
 * owner or the person who asked for that version asks: it fails as
 * `superseded` in the same transaction, so its worker can neither save nor
 * keep anything more (both need its lease) and stops at its next lease check.
 * Anyone else gets `transcript_pending`, and so does everyone while the
 * version is being charged and saved (`finishingAt`, set by
 * `beginRecordingTranscriptFinish`) or its row is locked by its worker. A
 * dictation's version is charged piece by piece while it is made, so it is
 * never replaced: a pending dictation always gets `transcript_pending`.
 */
export async function createRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & {
    recordingId: string;
    versionId: string;
    transcription: RecordingTranscriptionChoice;
  },
): Promise<RecordingTranscriptVersion> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.purpose === "browser") {
      throw new RecordingConflictError(
        "Only meetings and dictations have transcripts",
        "not_a_meeting",
      );
    }
    if (recording.state === "capturing") {
      throw new RecordingConflictError("This recording is still capturing", "still_capturing");
    }
    if (await recordingWasImported(tx, recording)) throw importedRecordingNoAudioError();
    if (recording.errorCode === RECORDING_NO_AUDIO_RECEIVED) {
      throw new RecordingConflictError(
        "No audio from this meeting reached the server, so there is nothing to transcribe",
        RECORDING_NO_AUDIO_RECEIVED,
      );
    }
    if (recording.audioDeletedAt) throw recordingAudioDeletedError();
    // NOWAIT: a worker updating its version (finishing, saving, failing)
    // locks the row and then the recording, so waiting here could deadlock.
    const pending = await tx
      .select({
        id: schema.recordingTranscriptVersions.id,
        requestedBySubjectId: schema.recordingTranscriptVersions.requestedBySubjectId,
        finishingAt: schema.recordingTranscriptVersions.finishingAt,
      })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
          inArray(schema.recordingTranscriptVersions.state, ["queued", "processing"]),
        ),
      )
      .for("update", { noWait: true })
      .catch((error: unknown) => {
        if (nestedPostgresSqlState(error) !== "55P03") throw error;
        throw transcriptBeingSavedError();
      });
    for (const version of pending) {
      if (
        recording.purpose === "dictation" ||
        (input.subjectId !== recording.ownerSubjectId &&
          input.subjectId !== version.requestedBySubjectId)
      ) {
        throw new RecordingConflictError(
          "A transcript for this recording is already being made",
          "transcript_pending",
        );
      }
      // Charged or about to be: replacing it would throw a paid transcript away.
      if (version.finishingAt) throw transcriptBeingSavedError();
    }
    const superseded = await tx
      .update(schema.recordingTranscriptVersions)
      .set({
        state: "failed",
        errorCode: RECORDING_TRANSCRIPT_SUPERSEDED,
        processingOwner: null,
        processingStartedAt: null,
        completedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
          inArray(schema.recordingTranscriptVersions.state, ["queued", "processing"]),
        ),
      )
      .returning();
    for (const replaced of superseded) {
      await deletePieceResults(tx, input.workspaceId, replaced.id);
      await insertEvent(tx, recording, "recording.transcript.failed", {
        versionId: replaced.id,
        versionNumber: replaced.versionNumber,
        providerId: replaced.providerId,
        model: replaced.model,
        errorCode: replaced.errorCode,
      });
    }
    const [last] = await tx
      .select({ versionNumber: schema.recordingTranscriptVersions.versionNumber })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
        ),
      )
      .orderBy(desc(schema.recordingTranscriptVersions.versionNumber))
      .limit(1);
    const [version] = await tx
      .insert(schema.recordingTranscriptVersions)
      .values({
        id: input.versionId,
        accountId: recording.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        versionNumber: (last?.versionNumber ?? 0) + 1,
        providerId: input.transcription.providerId,
        model: input.transcription.model,
        options: input.transcription.options,
        requestedBySubjectId: input.subjectId,
        creditAttribution: input.transcription.creditAttribution ?? null,
      })
      .returning();
    if (recording.state === "failed") {
      await tx
        .update(schema.recordings)
        .set({ state: "processing", updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, input.recordingId),
          ),
        );
    }
    return recordingTranscriptVersionView(version!);
  });
}

/** A transcript is just being charged and saved, so it can't be replaced. */
function transcriptBeingSavedError(): RecordingConflictError {
  return new RecordingConflictError(
    "The transcript being made is just being saved; try again in a moment",
    "transcript_pending",
  );
}

/**
 * Marks a version as being charged and saved, if this owner still holds its
 * lease; false when a newer version replaced it. From then on it is never
 * replaced, so a version that is charged is also kept.
 */
export async function beginRecordingTranscriptFinish(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const marked = await tx
      .update(schema.recordingTranscriptVersions)
      .set({ finishingAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .returning({ id: schema.recordingTranscriptVersions.id });
    return marked.length > 0;
  });
}

/** Refuses transcribing a meeting imported as text again: it has no audio. */
export function importedRecordingNoAudioError(): RecordingConflictError {
  return new RecordingConflictError(
    "This meeting was imported as text, so it has no audio to transcribe again.",
    "no_audio",
  );
}

/** Refuses transcribing a meeting again once its audio was deleted. */
export function recordingAudioDeletedError(): RecordingConflictError {
  return new RecordingConflictError(
    "This meeting's audio was deleted, so it can't be transcribed again.",
    "audio_deleted",
  );
}

/** Whether a meeting was imported as text: its transcript is an import, and it has no audio. */
async function recordingWasImported(tx: Database, recording: RecordingRow): Promise<boolean> {
  const [imported] = await tx
    .select({ id: schema.recordingTranscriptVersions.id })
    .from(schema.recordingTranscriptVersions)
    .where(
      and(
        eq(schema.recordingTranscriptVersions.workspaceId, recording.workspaceId),
        eq(schema.recordingTranscriptVersions.recordingId, recording.id),
        eq(schema.recordingTranscriptVersions.providerId, RECORDING_IMPORT_PROVIDER_ID),
        eq(schema.recordingTranscriptVersions.model, RECORDING_IMPORT_MODEL),
      ),
    )
    .limit(1);
  return imported !== undefined;
}

export type ImportRecordingTranscriptInput = RecordingActor & {
  accountId: string;
  recordingId: string;
  /** The id of the meeting's one transcript version. */
  versionId: string;
  /** Without one the meeting is named after when it started. */
  title?: string | undefined;
  startedAt?: Date | undefined;
  visibility: RecordingVisibility;
  externalRef?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  language?: string | undefined;
  /** In start order, each with its end (importedRecordingTranscriptSegments). */
  segments: readonly ImportedRecordingTranscriptSegment[];
};

/**
 * Make a meeting from a transcript that already exists, in one transaction:
 * a ready meeting with no tracks, one complete current transcript version
 * marked as imported, its segments, one speaker per distinct name (named as
 * given, as a person would), and `recording.started` and
 * `recording.transcript.ready`. Importing the same id again returns it
 * unchanged; an id another recording uses is a conflict.
 */
export async function importRecordingTranscript(
  db: Database,
  input: ImportRecordingTranscriptInput,
): Promise<{ recording: Recording; version: RecordingTranscriptVersion; created: boolean }> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const startedAt = input.startedAt ?? new Date();
    const durationMilliseconds = input.segments.reduce(
      (longest, segment) => Math.max(longest, segment.endMilliseconds),
      0,
    );
    const options = input.language ? { language: input.language } : {};
    const inserted = await tx
      .insert(schema.recordings)
      .values({
        id: input.recordingId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.subjectId,
        purpose: "meeting",
        visibility: toVisibility(input.visibility),
        title: input.title ?? defaultTitle(startedAt),
        titleSource: input.title === undefined ? "default" : "person",
        state: "ready",
        startedAt,
        captureEndedAt: new Date(startedAt.getTime() + durationMilliseconds),
        durationMilliseconds,
        externalRef: input.externalRef ?? null,
        metadata: input.metadata ?? {},
        transcription: options,
      })
      .onConflictDoNothing({ target: schema.recordings.id })
      .returning();
    const created = inserted.length > 0;
    if (created) {
      const recording = inserted[0]!;
      const labels = new Map<string, string>();
      const segments = input.segments.map((segment) => {
        let speakerLabel: string | null = null;
        if (segment.speaker) {
          speakerLabel =
            labels.get(segment.speaker) ?? recordingImportedSpeakerLabel(labels.size + 1);
          labels.set(segment.speaker, speakerLabel);
        }
        return {
          startMilliseconds: segment.startMilliseconds,
          endMilliseconds: segment.endMilliseconds,
          trackNumber: null,
          speakerLabel,
          text: segment.text,
        };
      });
      const languages = input.language ? [input.language] : [];
      const [version] = await tx
        .insert(schema.recordingTranscriptVersions)
        .values({
          id: input.versionId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          recordingId: recording.id,
          versionNumber: 1,
          providerId: RECORDING_IMPORT_PROVIDER_ID,
          model: RECORDING_IMPORT_MODEL,
          options,
          state: "complete",
          isCurrent: true,
          languages,
          diarized: false,
          diarization: "none",
          audioMilliseconds: durationMilliseconds,
          segmentCount: segments.length,
          costUsdMicros: null,
          requestedBySubjectId: input.subjectId,
          completedAt: sql`clock_timestamp()`,
        })
        .returning();
      await insertTranscriptSegments(tx, recording, version!.id, segments);
      // In batches, like the segments: every segment may name its own speaker.
      const named = [...labels];
      for (let offset = 0; offset < named.length; offset += 500) {
        await tx.insert(schema.recordingSpeakerAssignments).values(
          named.slice(offset, offset + 500).map(([displayName, speakerLabel]) => ({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            recordingId: recording.id,
            versionId: version!.id,
            speakerLabel,
            personId: null,
            displayName,
            source: "confirmed" as const,
            assignedBySubjectId: input.subjectId,
          })),
        );
      }
      await insertEvent(tx, recording, "recording.started", {
        startedAt: startedAt.toISOString(),
        trackCount: 0,
      });
      // Finished as soon as it starts, so whatever waits for a meeting to end
      // treats an imported one like a recorded one.
      await insertEvent(tx, recording, "recording.finished", {
        durationMilliseconds,
        versionId: version!.id,
      });
      await insertEvent(tx, recording, "recording.transcript.ready", {
        versionId: version!.id,
        versionNumber: version!.versionNumber,
        providerId: version!.providerId,
        model: version!.model,
        segmentCount: segments.length,
        languages,
        previousVersionId: null,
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
    // A reused id that belongs to another workspace or person is invisible here.
    if (!row || row.ownerSubjectId !== input.subjectId || row.state === "deleting") {
      throw new RecordingConflictError("This recording id is already used", "recording_id_taken");
    }
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    const [version] = await tx
      .select()
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, row.id),
          eq(schema.recordingTranscriptVersions.versionNumber, 1),
        ),
      );
    // The id is a recorded meeting's or a dictation's, not an imported one.
    if (row.purpose !== "meeting" || !version || !recordingTranscriptImported(version)) {
      throw new RecordingConflictError(
        "This recording id is already used by a recording that wasn't imported",
        "recording_id_taken",
      );
    }
    return { recording: recording!, version: recordingTranscriptVersionView(version), created };
  });
}

export async function listRecordingTranscriptVersions(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingTranscriptVersion[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select({ id: schema.recordings.id })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
          ne(schema.recordings.state, "deleting"),
        ),
      );
    if (!recording) throw new RecordingNotFoundError();
    const rows = await tx
      .select()
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, input.recordingId),
        ),
      )
      .orderBy(desc(schema.recordingTranscriptVersions.versionNumber));
    return rows.map(recordingTranscriptVersionView);
  });
}

/** Everything a transcription worker needs for one version. */
export type RecordingTranscriptionJob = {
  recording: Recording;
  version: RecordingTranscriptVersion;
  /** Who a deployment-funded transcript is billed to; null for versions made before 0962. */
  creditAttribution: CreditDebitAttribution | null;
  chunks: RecordingChunk[];
  processingOwner: string;
  /** How long the version waited before its first attempt; null on later attempts. */
  queuedMilliseconds: number | null;
  /**
   * Which attempt at this version this claim is, from 1. It counts every
   * claim, also those of a workflow started again, so each attempt can ask
   * the provider afresh under its own request identity.
   */
  attempt: number;
};

/**
 * Lease a queued version for processing. Returns null when the version is
 * finished, gone, or leased by a live attempt. The same processing owner
 * (one workflow) may take its own lease back after a crash.
 */
export async function claimRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & {
    versionId: string;
    processingOwner: string;
    leaseSeconds: number;
  },
): Promise<RecordingTranscriptionJob | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [claimed] = await tx
      .update(schema.recordingTranscriptVersions)
      .set({
        state: "processing",
        processingOwner: input.processingOwner,
        processingStartedAt: sql`clock_timestamp()`,
        attemptCount: sql`${schema.recordingTranscriptVersions.attemptCount} + 1`,
      })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          or(
            eq(schema.recordingTranscriptVersions.state, "queued"),
            and(
              eq(schema.recordingTranscriptVersions.state, "processing"),
              or(
                eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
                sql`${schema.recordingTranscriptVersions.processingStartedAt} < clock_timestamp() - make_interval(secs => ${input.leaseSeconds})`,
              ),
            ),
          ),
        ),
      )
      .returning();
    if (!claimed) return null;
    const [row] = await tx
      .select()
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, claimed.recordingId),
        ),
      );
    if (!row || row.state === "deleting") return null;
    const [recording] = await loadViews(tx, input.workspaceId, [row]);
    const chunks = await tx
      .select()
      .from(schema.recordingChunks)
      .where(
        and(
          eq(schema.recordingChunks.workspaceId, input.workspaceId),
          eq(schema.recordingChunks.recordingId, claimed.recordingId),
        ),
      )
      .orderBy(asc(schema.recordingChunks.trackNumber), asc(schema.recordingChunks.chunkNumber));
    return {
      recording: recording!,
      version: recordingTranscriptVersionView(claimed),
      creditAttribution: CreditDebitAttribution.safeParse(claimed.creditAttribution).data ?? null,
      chunks,
      processingOwner: input.processingOwner,
      queuedMilliseconds:
        claimed.attemptCount === 1 && claimed.processingStartedAt
          ? Math.max(0, claimed.processingStartedAt.getTime() - claimed.createdAt.getTime())
          : null,
      attempt: claimed.attemptCount,
    };
  });
}

/** Give a leased version back to the queue after a retryable failure. */
export async function releaseRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const released = await tx
      .update(schema.recordingTranscriptVersions)
      .set({ state: "queued", processingOwner: null, processingStartedAt: null })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .returning({ id: schema.recordingTranscriptVersions.id });
    return released.length > 0;
  });
}
