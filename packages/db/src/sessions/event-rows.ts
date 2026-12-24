import type { SessionEvent, SessionEventType } from "@opengeni/contracts";
import type * as schema from "../schema";
import { fromPostgresLosslessJson } from "../lossless-json";
import type { SessionEventProjectionRow } from "./event-projection";

export function mapEvent(
  row: Pick<
    typeof schema.sessionEvents.$inferSelect,
    | "id"
    | "workspaceId"
    | "sessionId"
    | "sequence"
    | "type"
    | "payload"
    | "payloadCodecVersion"
    | "occurredAt"
    | "clientEventId"
    | "turnId"
    | "turnGeneration"
    | "turnAttemptId"
    | "turnAssociation"
    | "duplicateOfEventId"
    | "duplicateReason"
  >,
): SessionEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    sequence: row.sequence,
    type: row.type as SessionEventType,
    payload: fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
    occurredAt: row.occurredAt.toISOString(),
    clientEventId: row.clientEventId,
    turnId: row.turnId,
    turnGeneration: row.turnGeneration,
    turnAttemptId: row.turnAttemptId,
    turnAssociation: row.turnAssociation as SessionEvent["turnAssociation"],
    duplicateOfEventId: row.duplicateOfEventId,
    duplicateReason: row.duplicateReason,
  };
}

export function mapProjectedEvent(row: SessionEventProjectionRow): SessionEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    sequence: row.sequence,
    type: row.type as SessionEventType,
    payload: fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
    occurredAt:
      row.occurredAt instanceof Date
        ? row.occurredAt.toISOString()
        : new Date(row.occurredAt).toISOString(),
    clientEventId: row.clientEventId,
    turnId: row.turnId,
    turnGeneration: row.turnGeneration,
    turnAttemptId: row.turnAttemptId,
    turnAssociation: row.turnAssociation as SessionEvent["turnAssociation"],
    duplicateOfEventId: row.duplicateOfEventId,
    duplicateReason: row.duplicateReason,
  };
}

export function utf8JsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
