/** Setup writes and row reads for files, media and recordings, for tests that check what the product stored. */
import { and, eq } from "drizzle-orm";
import * as schema from "../../src/schema";
import { withRlsContext, withWorkspaceRls, type Database } from "../../src/database";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../../src/lossless-json";
import { markVideoGenerationAcceptedInTransaction } from "../../src/video-generation";

export async function getWorkspaceScreenshotQuota(
  db: Database,
  workspaceId: string,
): Promise<{ reservedBytes: number; readyBytes: number } | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        reservedBytes: schema.workspaceScreenshotQuotas.reservedBytes,
        readyBytes: schema.workspaceScreenshotQuotas.readyBytes,
      })
      .from(schema.workspaceScreenshotQuotas)
      .where(eq(schema.workspaceScreenshotQuotas.workspaceId, workspaceId))
      .limit(1);
    return row ?? null;
  });
}

export async function markFileUploadFailed(
  db: Database,
  workspaceId: string,
  uploadId: string,
  fileId: string,
  uploadStatus: "failed" | "expired" = "failed",
): Promise<void> {
  const now = new Date();
  await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        await tx
          .update(schema.fileUploads)
          .set({ status: uploadStatus, updatedAt: now })
          .where(
            and(
              eq(schema.fileUploads.workspaceId, workspaceId),
              eq(schema.fileUploads.id, uploadId),
            ),
          );
        await tx
          .update(schema.files)
          .set({ status: "failed", updatedAt: now })
          .where(and(eq(schema.files.workspaceId, workspaceId), eq(schema.files.id, fileId)));
      }),
  );
}

export async function getImageGenerationOperation(
  db: Database,
  workspaceId: string,
  operationId: string,
) {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.imageGenerationOperations)
      .where(
        and(
          eq(schema.imageGenerationOperations.workspaceId, workspaceId),
          eq(schema.imageGenerationOperations.id, operationId),
        ),
      )
      .limit(1);
    return row ? row : null;
  });
}

/** Accept a stored video generation the way the live settlement does, in one transaction. */
export async function markVideoGenerationAccepted(
  db: Database,
  input: { accountId: string; workspaceId: string; operationId: string },
) {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const [operation] = await tx
          .select()
          .from(schema.videoGenerationOperations)
          .where(
            and(
              eq(schema.videoGenerationOperations.workspaceId, input.workspaceId),
              eq(schema.videoGenerationOperations.id, input.operationId),
            ),
          )
          .for("update")
          .limit(1);
        if (!operation) throw new Error(`Video generation not found: ${input.operationId}`);
        return await markVideoGenerationAcceptedInTransaction(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          operation,
        });
      }),
  );
}

export type SessionRecordingState = (typeof schema.sessionRecordingStateValues)[number];

export type SessionRecordingMode = (typeof schema.sessionRecordingModeValues)[number];

export type SessionRecordingCodec = (typeof schema.sessionRecordingCodecValues)[number];

export type SessionRecordingRow = {
  id: string;
  workspaceId: string;
  sessionId: string;
  turnId: string | null;
  state: SessionRecordingState;
  mode: SessionRecordingMode;
  codec: SessionRecordingCodec;
  storageKey: string | null;
  sizeBytes: number | null;
  durationSeconds: number | null;
  width: number;
  height: number;
  reason: string | null;
  createdAt: Date;
  finalizedAt: Date | null;
};

function mapRecording(row: typeof schema.sessionRecordings.$inferSelect): SessionRecordingRow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    state: row.state,
    mode: row.mode,
    codec: row.codec,
    storageKey: row.storageKey,
    sizeBytes: row.sizeBytes === null || row.sizeBytes === undefined ? null : Number(row.sizeBytes),
    durationSeconds:
      row.durationSeconds === null || row.durationSeconds === undefined
        ? null
        : Number(row.durationSeconds),
    width: row.width,
    height: row.height,
    reason:
      row.reason === null ? null : fromPostgresLosslessText(row.reason, row.reasonCodecVersion),
    createdAt: row.createdAt,
    finalizedAt: row.finalizedAt,
  };
}

export async function insertRecording(
  db: Database,
  input: {
    id: string;
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId?: string | null;
    mode: SessionRecordingMode;
    codec: SessionRecordingCodec;
    width: number;
    height: number;
    reason?: string | null;
  },
): Promise<SessionRecordingRow> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.sessionRecordings)
        .values(
          withLosslessContentWriteVersion(
            {
              id: input.id,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: input.turnId ?? null,
              state: "recording",
              mode: input.mode,
              codec: input.codec,
              width: input.width,
              height: input.height,
              reason: input.reason ?? null,
            },
            "reason",
            "reasonCodecVersion",
          ),
        )
        .returning();
      return mapRecording(row!);
    },
  );
}

export async function getSessionRecording(
  db: Database,
  workspaceId: string,
  recordingId: string,
): Promise<SessionRecordingRow | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionRecordings)
      .where(
        and(
          eq(schema.sessionRecordings.workspaceId, workspaceId),
          eq(schema.sessionRecordings.id, recordingId),
        ),
      )
      .limit(1);
    return row ? mapRecording(row) : null;
  });
}
