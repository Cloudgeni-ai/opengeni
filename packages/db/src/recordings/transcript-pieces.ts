import type { RecordingTranscriptVersion } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import {
  type RecordingActor,
  insertEvent,
  lockRecording,
  recordingTranscriptVersionView,
} from "./rows";

/** Record that a version cannot be made. The recording fails only if it has no transcript. */
/** One piece of one track a provider already transcribed for a version still being made. */
export type RecordingTranscriptPieceResult = {
  trackNumber: number;
  pieceIndex: number;
  /** SHA-256 of what was asked; a result is reused only for the same question. */
  requestKey: string;
  result: Record<string, unknown>;
};

/**
 * Whether this owner still holds a version's lease: it is processing and
 * nobody replaced it. A worker that lost it stops instead of paying for
 * pieces it can never save.
 */
export async function recordingTranscriptVersionLeaseHeld(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [held] = await tx
      .select({ id: schema.recordingTranscriptVersions.id })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      );
    return held !== undefined;
  });
}

/**
 * The pieces a version's earlier attempts already got back, so a retry
 * reuses them instead of asking and paying the provider again. Empty unless
 * the version is processing under this owner.
 */
export async function listRecordingTranscriptPieceResults(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string },
): Promise<RecordingTranscriptPieceResult[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    return await tx
      .select({
        trackNumber: schema.recordingTranscriptPieceResults.trackNumber,
        pieceIndex: schema.recordingTranscriptPieceResults.pieceIndex,
        requestKey: schema.recordingTranscriptPieceResults.requestKey,
        result: schema.recordingTranscriptPieceResults.result,
      })
      .from(schema.recordingTranscriptPieceResults)
      .innerJoin(
        schema.recordingTranscriptVersions,
        and(
          eq(
            schema.recordingTranscriptVersions.workspaceId,
            schema.recordingTranscriptPieceResults.workspaceId,
          ),
          eq(
            schema.recordingTranscriptVersions.id,
            schema.recordingTranscriptPieceResults.versionId,
          ),
        ),
      )
      .where(
        and(
          eq(schema.recordingTranscriptPieceResults.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptPieceResults.versionId, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      );
  });
}

/**
 * Keep a piece a provider transcribed, while the version is still being
 * made by this owner; a later answer for the same piece replaces it.
 * Returns whether it was kept.
 */
export async function saveRecordingTranscriptPieceResult(
  db: Database,
  input: RecordingActor & {
    versionId: string;
    processingOwner: string;
  } & RecordingTranscriptPieceResult,
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [version] = await tx
      .select({
        accountId: schema.recordingTranscriptVersions.accountId,
        recordingId: schema.recordingTranscriptVersions.recordingId,
      })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .for("share");
    if (!version) return false;
    await tx
      .insert(schema.recordingTranscriptPieceResults)
      .values({
        accountId: version.accountId,
        workspaceId: input.workspaceId,
        recordingId: version.recordingId,
        versionId: input.versionId,
        trackNumber: input.trackNumber,
        pieceIndex: input.pieceIndex,
        requestKey: input.requestKey,
        result: input.result,
      })
      .onConflictDoUpdate({
        target: [
          schema.recordingTranscriptPieceResults.versionId,
          schema.recordingTranscriptPieceResults.trackNumber,
          schema.recordingTranscriptPieceResults.pieceIndex,
        ],
        set: {
          requestKey: input.requestKey,
          result: input.result,
          createdAt: sql`clock_timestamp()`,
        },
      });
    return true;
  });
}

/** A finished version no longer needs the pieces kept for its retries. */
export async function deletePieceResults(tx: Database, workspaceId: string, versionId: string) {
  await tx
    .delete(schema.recordingTranscriptPieceResults)
    .where(
      and(
        eq(schema.recordingTranscriptPieceResults.workspaceId, workspaceId),
        eq(schema.recordingTranscriptPieceResults.versionId, versionId),
      ),
    );
}

export async function failRecordingTranscriptVersion(
  db: Database,
  input: RecordingActor & { versionId: string; processingOwner: string; errorCode: string },
): Promise<RecordingTranscriptVersion | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [failed] = await tx
      .update(schema.recordingTranscriptVersions)
      .set({
        state: "failed",
        errorCode: input.errorCode.slice(0, 128),
        processingOwner: null,
        processingStartedAt: null,
        completedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.id, input.versionId),
          eq(schema.recordingTranscriptVersions.state, "processing"),
          eq(schema.recordingTranscriptVersions.processingOwner, input.processingOwner),
        ),
      )
      .returning();
    if (!failed) return null;
    await deletePieceResults(tx, input.workspaceId, failed.id);
    const recording = await lockRecording(tx, input.workspaceId, failed.recordingId);
    const [current] = await tx
      .select({ id: schema.recordingTranscriptVersions.id })
      .from(schema.recordingTranscriptVersions)
      .where(
        and(
          eq(schema.recordingTranscriptVersions.workspaceId, input.workspaceId),
          eq(schema.recordingTranscriptVersions.recordingId, failed.recordingId),
          eq(schema.recordingTranscriptVersions.isCurrent, true),
        ),
      );
    let eventRecording = recording;
    if (!current) {
      const [updated] = await tx
        .update(schema.recordings)
        .set({ state: "failed", updatedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.recordings.workspaceId, input.workspaceId),
            eq(schema.recordings.id, failed.recordingId),
          ),
        )
        .returning();
      eventRecording = updated!;
    }
    await insertEvent(tx, eventRecording, "recording.transcript.failed", {
      versionId: failed.id,
      versionNumber: failed.versionNumber,
      providerId: failed.providerId,
      model: failed.model,
      errorCode: failed.errorCode,
    });
    return recordingTranscriptVersionView(failed);
  });
}
