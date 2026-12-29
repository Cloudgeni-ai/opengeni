import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import {
  SessionRealtimeConflictError,
  assertSessionRealtimeOwnerInTransaction,
} from "../session-realtime";
import { assertBoundedString, assertConnectionEpoch, mapVoiceEntry } from "./rows";
import type {
  ActivateSessionRealtimeConnectionInput,
  ActivateSessionRealtimeConnectionResult,
  ClaimSessionRealtimeConnectionInput,
  ClaimSessionRealtimeConnectionResult,
  CompleteSessionRealtimeConnectionInput,
  CompleteSessionRealtimeConnectionResult,
  FailSessionRealtimeConnectionInput,
  FailSessionRealtimeConnectionResult,
  SessionRealtimeConnection,
  SessionRealtimeConnectionPromotionMode,
  SessionRealtimeConnectionState,
  SessionRealtimeLedgerEntry,
} from "./types";

export const SESSION_REALTIME_STARTUP_MAX_ENTRIES = 100;

type ConnectionRow = typeof schema.sessionRealtimeConnections.$inferSelect;

function mapConnection(row: ConnectionRow): SessionRealtimeConnection {
  return {
    id: row.id,
    realtimeId: row.realtimeId,
    operationId: row.operationId,
    connectionEpoch: row.connectionEpoch,
    startupFenceSequence: row.startupFenceSequence,
    promotionMode: row.promotionMode as SessionRealtimeConnectionPromotionMode,
    state: row.state as SessionRealtimeConnectionState,
    sdpAnswer: row.sdpAnswer,
    failureCode: row.failureCode,
    providerSessionId: row.providerSessionId,
    startupEventId: row.startupEventId,
    startupAcknowledgedAt: row.startupAcknowledgedAt?.toISOString() ?? null,
    negotiatedAt: row.negotiatedAt?.toISOString() ?? null,
    closedAt: row.closedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function claimSessionRealtimeConnectionInTransaction(
  db: Database,
  input: ClaimSessionRealtimeConnectionInput,
): Promise<ClaimSessionRealtimeConnectionResult> {
  assertConnectionEpoch(input.expectedConnectionEpoch);
  const promotionMode = input.promotionMode ?? "staged";
  let staleRotationError: SessionRealtimeConflictError | null = null;
  let mode;
  try {
    mode = await assertSessionRealtimeOwnerInTransaction(db, input);
  } catch (error) {
    if (
      !input.rotate ||
      !(error instanceof SessionRealtimeConflictError) ||
      error.code !== "REALTIME_VERSION_CHANGED"
    ) {
      throw error;
    }
    staleRotationError = error;
    mode = await assertSessionRealtimeOwnerInTransaction(db, {
      ...input,
      expectedVersion: input.expectedVersion + 1,
    });
  }
  const [existing] = await db
    .select()
    .from(schema.sessionRealtimeConnections)
    .where(
      and(
        eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeConnections.operationId, input.operationId),
      ),
    )
    .limit(1);
  if (existing) {
    if (
      existing.promotionMode !== promotionMode ||
      (input.rotate && existing.connectionEpoch <= input.expectedConnectionEpoch) ||
      (!input.rotate && existing.connectionEpoch !== input.expectedConnectionEpoch)
    ) {
      throw new SessionRealtimeConflictError(
        "REALTIME_CONNECTION_CHANGED",
        "Realtime connection operation was already used with different input",
      );
    }
    return {
      connection: mapConnection(existing),
      startupEntries: await startupEntriesForConnection(db, existing),
      mode,
      modeVersion: mode.version,
      replay: true,
    };
  }
  if (staleRotationError) throw staleRotationError;
  if (mode.state === "preparing" && (promotionMode !== "staged" || input.rotate)) {
    throw new SessionRealtimeConflictError(
      "REALTIME_NOT_ACTIVE",
      "Ringing connections must wait for acceptance",
    );
  }
  if (mode.connectionEpoch !== input.expectedConnectionEpoch) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection epoch changed",
    );
  }

  const connections = await db
    .select()
    .from(schema.sessionRealtimeConnections)
    .where(eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId))
    .for("update");
  const now = input.now ?? new Date();
  const active = connections.find((connection) => connection.state === "active");
  const preparing = connections.find(
    (connection) => connection.state === "negotiating" || connection.state === "ready",
  );
  if (!input.rotate && (active || preparing)) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_ACTIVE",
      "Realtime mode already has an open provider connection",
    );
  }
  if (input.rotate) {
    if (promotionMode === "staged") {
      if (active?.promotionMode === "legacy" || preparing?.promotionMode === "legacy") {
        throw new SessionRealtimeConflictError(
          "REALTIME_CONNECTION_ACTIVE",
          "Legacy realtime connection must finish rotating before staged promotion",
        );
      }
      if (preparing) {
        await db
          .update(schema.sessionRealtimeConnections)
          .set({ state: "closed", closedAt: now, updatedAt: now })
          .where(eq(schema.sessionRealtimeConnections.id, preparing.id));
      }
    } else {
      await db
        .update(schema.sessionRealtimeConnections)
        .set({ state: "closed", closedAt: now, updatedAt: now })
        .where(
          and(
            eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
            inArray(schema.sessionRealtimeConnections.state, ["negotiating", "ready", "active"]),
          ),
        );
    }
  }

  const highestEpoch = connections.reduce(
    (maximum, connection) => Math.max(maximum, connection.connectionEpoch),
    input.expectedConnectionEpoch,
  );
  const targetEpoch = input.rotate ? highestEpoch + 1 : input.expectedConnectionEpoch;

  let modeVersion = mode.version;
  if (input.rotate && promotionMode === "legacy") {
    const [rotated] = await db
      .update(schema.sessionRealtimeModes)
      .set({
        connectionEpoch: targetEpoch,
        version: mode.version + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionRealtimeModes.id, input.realtimeId),
          eq(schema.sessionRealtimeModes.state, "active"),
          eq(schema.sessionRealtimeModes.version, mode.version),
          eq(schema.sessionRealtimeModes.connectionEpoch, input.expectedConnectionEpoch),
        ),
      )
      .returning({ version: schema.sessionRealtimeModes.version });
    if (!rotated) {
      throw new SessionRealtimeConflictError(
        "REALTIME_CONNECTION_CHANGED",
        "Realtime connection changed while rotating",
      );
    }
    modeVersion = rotated.version;
  }

  const [modeRow] = await db
    .select({ accountId: schema.sessionRealtimeModes.accountId })
    .from(schema.sessionRealtimeModes)
    .where(eq(schema.sessionRealtimeModes.id, input.realtimeId))
    .limit(1);
  if (!modeRow) throw new Error("Realtime mode disappeared while claiming connection");

  const startupEntries = await db
    .select()
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeEntries.direction, "provider_out"),
        isNull(schema.sessionRealtimeEntries.providerAckedAt),
      ),
    )
    .orderBy(asc(schema.sessionRealtimeEntries.sequence))
    .limit(SESSION_REALTIME_STARTUP_MAX_ENTRIES);
  const startupFenceSequence = startupEntries.at(-1)?.sequence ?? 0;

  const [connection] = await db
    .insert(schema.sessionRealtimeConnections)
    .values({
      accountId: modeRow.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      realtimeId: input.realtimeId,
      operationId: input.operationId,
      connectionEpoch: targetEpoch,
      startupFenceSequence,
      promotionMode,
      state: "negotiating",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!connection) throw new Error("Failed to claim realtime connection");
  return {
    connection: mapConnection(connection),
    startupEntries: startupEntries.map(mapVoiceEntry),
    mode,
    modeVersion,
    replay: false,
  };
}

async function startupEntriesForConnection(
  db: Database,
  connection: ConnectionRow,
): Promise<SessionRealtimeLedgerEntry[]> {
  if (connection.startupFenceSequence === 0) return [];
  const rows = await db
    .select()
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, connection.realtimeId),
        eq(schema.sessionRealtimeEntries.direction, "provider_out"),
        isNull(schema.sessionRealtimeEntries.providerAckedAt),
        sql`${schema.sessionRealtimeEntries.sequence} <= ${connection.startupFenceSequence}`,
      ),
    )
    .orderBy(asc(schema.sessionRealtimeEntries.sequence))
    .limit(SESSION_REALTIME_STARTUP_MAX_ENTRIES);
  return rows.map(mapVoiceEntry);
}

async function lockConnectionFinalizationMode(
  db: Database,
  input: Pick<
    CompleteSessionRealtimeConnectionInput,
    "workspaceId" | "sessionId" | "realtimeId" | "connectionEpoch" | "now"
  >,
) {
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "share",
    sessionIds: [input.sessionId],
  });
  const [mode] = await db
    .select()
    .from(schema.sessionRealtimeModes)
    .where(
      and(
        eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
        eq(schema.sessionRealtimeModes.id, input.realtimeId),
      ),
    )
    .for("update")
    .limit(1);
  if (
    !mode ||
    !["active", "preparing"].includes(mode.state) ||
    mode.leaseExpiresAt <= (input.now ?? new Date())
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_NOT_ACTIVE",
      "Realtime mode is no longer active",
    );
  }
  if (mode.connectionEpoch > input.connectionEpoch) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection epoch changed before negotiation completed",
    );
  }
  return mode;
}

export async function completeSessionRealtimeConnectionInTransaction(
  db: Database,
  input: CompleteSessionRealtimeConnectionInput,
): Promise<CompleteSessionRealtimeConnectionResult> {
  assertConnectionEpoch(input.connectionEpoch);
  assertBoundedString(input.sdpAnswer, 1_048_576, "Realtime SDP answer");
  if (input.sdpAnswer.length === 0) throw new Error("Realtime SDP answer is empty");
  await lockConnectionFinalizationMode(db, input);
  const [connection] = await db
    .select()
    .from(schema.sessionRealtimeConnections)
    .where(
      and(
        eq(schema.sessionRealtimeConnections.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeConnections.sessionId, input.sessionId),
        eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeConnections.id, input.connectionId),
      ),
    )
    .for("update")
    .limit(1);
  if (!connection) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_NOT_FOUND",
      "Realtime connection claim not found",
    );
  }
  if (
    connection.operationId !== input.operationId ||
    connection.connectionEpoch !== input.connectionEpoch
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection claim changed",
    );
  }
  if (connection.state === "ready" || connection.state === "active") {
    if (connection.sdpAnswer !== input.sdpAnswer) {
      throw new SessionRealtimeConflictError(
        "REALTIME_CONNECTION_STATE_CHANGED",
        "Realtime connection was already completed with another answer",
      );
    }
    return { connection: mapConnection(connection), replay: true };
  }
  if (connection.state !== "negotiating") {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection is no longer current",
    );
  }
  const now = input.now ?? new Date();
  const completedState = connection.promotionMode === "legacy" ? "active" : "ready";
  const [completed] = await db
    .update(schema.sessionRealtimeConnections)
    .set({
      state: completedState,
      sdpAnswer: input.sdpAnswer,
      negotiatedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionRealtimeConnections.id, input.connectionId),
        eq(schema.sessionRealtimeConnections.state, "negotiating"),
      ),
    )
    .returning();
  if (!completed) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_STATE_CHANGED",
      "Realtime connection changed while negotiation completed",
    );
  }
  return { connection: mapConnection(completed), replay: false };
}

export async function activateSessionRealtimeConnectionInTransaction(
  db: Database,
  input: ActivateSessionRealtimeConnectionInput,
): Promise<ActivateSessionRealtimeConnectionResult> {
  assertConnectionEpoch(input.connectionEpoch);
  assertConnectionEpoch(input.expectedConnectionEpoch);
  let mode;
  try {
    mode = await assertSessionRealtimeOwnerInTransaction(db, input);
  } catch (error) {
    if (
      !(error instanceof SessionRealtimeConflictError) ||
      error.code !== "REALTIME_VERSION_CHANGED"
    ) {
      throw error;
    }
    mode = await assertSessionRealtimeOwnerInTransaction(db, {
      ...input,
      expectedVersion: input.expectedVersion + 1,
    });
  }
  if (mode.state !== "active") {
    throw new SessionRealtimeConflictError(
      "REALTIME_NOT_ACTIVE",
      "Incoming call has not been accepted",
    );
  }

  const [connection] = await db
    .select()
    .from(schema.sessionRealtimeConnections)
    .where(
      and(
        eq(schema.sessionRealtimeConnections.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeConnections.sessionId, input.sessionId),
        eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeConnections.id, input.connectionId),
      ),
    )
    .for("update")
    .limit(1);
  if (!connection) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_NOT_FOUND",
      "Realtime connection claim not found",
    );
  }
  if (
    connection.operationId !== input.operationId ||
    connection.connectionEpoch !== input.connectionEpoch
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection claim changed",
    );
  }
  if (connection.state === "active") {
    if (mode.connectionEpoch !== connection.connectionEpoch) {
      throw new SessionRealtimeConflictError(
        "REALTIME_CONNECTION_CHANGED",
        "Realtime connection is no longer current",
      );
    }
    return {
      connection: mapConnection(connection),
      mode,
      replay: true,
    };
  }
  if (
    connection.promotionMode !== "staged" ||
    connection.state !== "ready" ||
    mode.connectionEpoch !== input.expectedConnectionEpoch ||
    connection.connectionEpoch < mode.connectionEpoch
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime replacement is no longer ready for activation",
    );
  }

  const now = input.now ?? new Date();
  await db
    .update(schema.sessionRealtimeConnections)
    .set({ state: "closed", closedAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeConnections.state, "active"),
      ),
    );
  const [activated] = await db
    .update(schema.sessionRealtimeConnections)
    .set({ state: "active", updatedAt: now })
    .where(
      and(
        eq(schema.sessionRealtimeConnections.id, connection.id),
        eq(schema.sessionRealtimeConnections.state, "ready"),
      ),
    )
    .returning();
  if (!activated) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_STATE_CHANGED",
      "Realtime replacement changed while activating",
    );
  }

  let modeVersion = mode.version;
  if (mode.connectionEpoch !== connection.connectionEpoch) {
    const [promoted] = await db
      .update(schema.sessionRealtimeModes)
      .set({
        connectionEpoch: connection.connectionEpoch,
        version: mode.version + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionRealtimeModes.id, input.realtimeId),
          eq(schema.sessionRealtimeModes.state, "active"),
          eq(schema.sessionRealtimeModes.version, mode.version),
          eq(schema.sessionRealtimeModes.connectionEpoch, input.expectedConnectionEpoch),
        ),
      )
      .returning({ version: schema.sessionRealtimeModes.version });
    if (!promoted) {
      throw new SessionRealtimeConflictError(
        "REALTIME_CONNECTION_CHANGED",
        "Realtime connection changed while activating replacement",
      );
    }
    modeVersion = promoted.version;
  }
  return {
    connection: mapConnection(activated),
    mode: {
      ...mode,
      version: modeVersion,
      connectionEpoch: connection.connectionEpoch,
    },
    replay: false,
  };
}

export async function failSessionRealtimeConnectionInTransaction(
  db: Database,
  input: FailSessionRealtimeConnectionInput,
): Promise<FailSessionRealtimeConnectionResult> {
  assertConnectionEpoch(input.connectionEpoch);
  assertBoundedString(input.failureCode, 128, "Realtime connection failure code");
  if (!/^[a-z0-9_.:-]+$/i.test(input.failureCode)) {
    throw new Error("Realtime connection failure code is invalid");
  }
  await lockConnectionFinalizationMode(db, input);
  const [connection] = await db
    .select()
    .from(schema.sessionRealtimeConnections)
    .where(
      and(
        eq(schema.sessionRealtimeConnections.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeConnections.sessionId, input.sessionId),
        eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeConnections.id, input.connectionId),
      ),
    )
    .for("update")
    .limit(1);
  if (!connection) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_NOT_FOUND",
      "Realtime connection claim not found",
    );
  }
  if (
    connection.operationId !== input.operationId ||
    connection.connectionEpoch !== input.connectionEpoch
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection claim changed",
    );
  }
  if (connection.state === "failed") {
    if (connection.failureCode !== input.failureCode) {
      throw new SessionRealtimeConflictError(
        "REALTIME_CONNECTION_STATE_CHANGED",
        "Realtime connection was already failed with another code",
      );
    }
    return { connection: mapConnection(connection), replay: true };
  }
  if (connection.state !== "negotiating") {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection is no longer negotiating",
    );
  }
  const now = input.now ?? new Date();
  const [failed] = await db
    .update(schema.sessionRealtimeConnections)
    .set({
      state: "failed",
      failureCode: input.failureCode,
      closedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionRealtimeConnections.id, input.connectionId),
        eq(schema.sessionRealtimeConnections.state, "negotiating"),
      ),
    )
    .returning();
  if (!failed) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_STATE_CHANGED",
      "Realtime connection changed while negotiation failed",
    );
  }
  return { connection: mapConnection(failed), replay: false };
}
