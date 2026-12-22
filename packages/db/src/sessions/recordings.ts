import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import {
  LOSSLESS_CONTENT_CODEC_VERSION,
  fromPostgresLosslessText,
  withLosslessContentWriteVersion,
} from "../lossless-json";

// ============================================================================
// Session recordings — the durable index for the "agent films itself proving
// the fix" loop. One row per recording; insert at start, update at
// finalize (available with the storage_key) or failure. Read-side feeds the
// list route + the signed-URL replay route (storage_key is the source of truth).
// ============================================================================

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

export async function updateSessionRecording(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    recordingId: string;
    state: SessionRecordingState;
    storageKey?: string | null;
    sizeBytes?: number | null;
    durationSeconds?: number | null;
    reason?: string | null;
    finalized?: boolean;
  },
): Promise<SessionRecordingRow | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const set: Partial<typeof schema.sessionRecordings.$inferInsert> = {
        state: input.state,
      };
      if (input.storageKey !== undefined) set.storageKey = input.storageKey;
      if (input.sizeBytes !== undefined) set.sizeBytes = input.sizeBytes;
      if (input.durationSeconds !== undefined) set.durationSeconds = input.durationSeconds;
      if (input.reason !== undefined) {
        set.reason = input.reason;
        set.reasonCodecVersion = LOSSLESS_CONTENT_CODEC_VERSION;
      }
      if (input.finalized || input.state === "available" || input.state === "failed") {
        set.finalizedAt = new Date();
      }
      const [row] = await scopedDb
        .update(schema.sessionRecordings)
        .set(set)
        .where(
          and(
            eq(schema.sessionRecordings.workspaceId, input.workspaceId),
            eq(schema.sessionRecordings.id, input.recordingId),
          ),
        )
        .returning();
      return row ? mapRecording(row) : null;
    },
  );
}

/**
 * Hard-delete a recording row. Used to DISCARD an on-turn recording that captured
 * NO computer-use activity (a plain text turn): the row was inserted at
 * `beginRecording` (state "recording") but the turn never drove the desktop, so it
 * is removed entirely rather than surfaced as a phantom recording or a failure. No
 * other table FK-references session_recordings, so the delete is self-contained.
 */
export async function deleteRecording(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    recordingId: string;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .delete(schema.sessionRecordings)
        .where(
          and(
            eq(schema.sessionRecordings.workspaceId, input.workspaceId),
            eq(schema.sessionRecordings.id, input.recordingId),
          ),
        );
    },
  );
}

/**
 * Close an attempt-owned recording that could not reach the atomic turn
 * settlement. The accepted recording.started event is the durable ownership
 * receipt: cleanup is allowed only for the exact turn generation and attempt
 * that created this recording id. No timeline event is emitted from this
 * hygiene path.
 */
export async function abandonRecordingForTurnAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
    recordingId: string;
    disposition: "failed" | "discard";
    reason: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const [recording] = await tx
          .select({ id: schema.sessionRecordings.id })
          .from(schema.sessionRecordings)
          .where(
            and(
              eq(schema.sessionRecordings.accountId, input.accountId),
              eq(schema.sessionRecordings.workspaceId, input.workspaceId),
              eq(schema.sessionRecordings.sessionId, input.sessionId),
              eq(schema.sessionRecordings.turnId, input.turnId),
              eq(schema.sessionRecordings.id, input.recordingId),
              eq(schema.sessionRecordings.mode, "on-turn"),
              inArray(schema.sessionRecordings.state, ["recording", "finalizing"]),
            ),
          )
          .for("update")
          .limit(1);
        if (!recording) return false;
        const [started] = await tx
          .select({ id: schema.sessionEvents.id })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, input.workspaceId),
              eq(schema.sessionEvents.sessionId, input.sessionId),
              eq(schema.sessionEvents.turnId, input.turnId),
              eq(schema.sessionEvents.turnGeneration, input.executionGeneration),
              eq(schema.sessionEvents.turnAttemptId, input.attemptId),
              eq(schema.sessionEvents.turnAssociation, "current"),
              eq(schema.sessionEvents.type, "recording.started"),
              eq(sql<string>`${schema.sessionEvents.payload} ->> 'recordingId'`, input.recordingId),
            ),
          )
          .limit(1);
        if (!started) return false;
        if (input.disposition === "discard") {
          await tx
            .delete(schema.sessionRecordings)
            .where(eq(schema.sessionRecordings.id, recording.id));
        } else {
          await tx
            .update(schema.sessionRecordings)
            .set(
              withLosslessContentWriteVersion(
                {
                  state: "failed",
                  reason: input.reason.slice(0, 2_000),
                  finalizedAt: new Date(),
                },
                "reason",
                "reasonCodecVersion",
              ),
            )
            .where(eq(schema.sessionRecordings.id, recording.id));
        }
        return true;
      }),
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

export async function listSessionRecordings(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionRecordingRow[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionRecordings)
      .where(
        and(
          eq(schema.sessionRecordings.workspaceId, workspaceId),
          eq(schema.sessionRecordings.sessionId, sessionId),
        ),
      )
      .orderBy(desc(schema.sessionRecordings.createdAt));
    return rows.map(mapRecording);
  });
}
