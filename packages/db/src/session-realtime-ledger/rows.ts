import { spokenLinkText } from "@opengeni/contracts/spoken-text";
import type * as schema from "../schema";
import { fromPostgresLosslessJson, fromPostgresLosslessText } from "../lossless-json";
import { SessionRealtimeConflictError } from "../session-realtime";
import type {
  SessionRealtimeLedgerDirection,
  SessionRealtimeLedgerEntry,
  SessionRealtimeLedgerKind,
} from "./types";

export const SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES = 131_072;

export const SESSION_REALTIME_LEDGER_MAX_PAYLOAD_BYTES = 131_072;

export const SESSION_REALTIME_LEDGER_MAX_OUTBOUND = 100;

export type EntryRow = typeof schema.sessionRealtimeEntries.$inferSelect;

export function mapEntry(row: EntryRow): SessionRealtimeLedgerEntry {
  return {
    id: row.id,
    realtimeId: row.realtimeId,
    operationId: row.operationId,
    connectionEpoch: row.connectionEpoch,
    sequence: row.sequence,
    direction: row.direction as SessionRealtimeLedgerDirection,
    kind: row.kind as SessionRealtimeLedgerKind,
    role: row.role as "user" | "assistant" | null,
    providerEventId: row.providerEventId,
    delegationItemId: row.delegationItemId,
    sourceUpdateId: row.sourceUpdateId,
    historyItemId: row.historyItemId,
    turnId: row.turnId,
    text: row.text === null ? null : fromPostgresLosslessText(row.text, row.textCodecVersion),
    payload: fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
    clientAckedAt: row.clientAckedAt?.toISOString() ?? null,
    providerAckedAt: row.providerAckedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * An entry as the realtime voice gets it. Everything a voice hears during a
 * call leaves the ledger here: results, progress, questions, approvals and
 * messages. The stored row keeps its links.
 */
export function mapVoiceEntry(row: EntryRow): SessionRealtimeLedgerEntry {
  const entry = mapEntry(row);
  return entry.text === null ? entry : { ...entry, text: spokenLinkText(entry.text) };
}

export function assertConnectionEpoch(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection epoch is invalid",
    );
  }
}

export function assertBoundedString(
  value: string | null | undefined,
  maximum: number,
  label: string,
): void {
  if (value !== null && value !== undefined && Buffer.byteLength(value, "utf8") > maximum) {
    throw new Error(`${label} exceeds the durable realtime ledger limit`);
  }
}

export function boundedPayload(
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const payload = input ?? {};
  if (
    Buffer.byteLength(JSON.stringify(payload), "utf8") > SESSION_REALTIME_LEDGER_MAX_PAYLOAD_BYTES
  ) {
    throw new Error("Realtime payload exceeds the durable ledger limit");
  }
  return payload;
}
