import { isNoReplyText } from "@opengeni/contracts/no-reply";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { LOSSLESS_CONTENT_CODEC_VERSION } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { SessionRealtimeConflictError } from "../session-realtime";
import { mirrorSessionRealtimeContextInTransaction } from "../session-realtime-mirror";
import { deterministicUuid, sourceEventProvenance } from "./delegation";
import {
  SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES,
  assertBoundedString,
  assertConnectionEpoch,
  boundedPayload,
  mapEntry,
} from "./rows";
import { nextLedgerSequence } from "./sync";
import type {
  AppendSessionRealtimeOutboundInput,
  AppendSessionRealtimeOutboundResult,
  ProjectSessionRealtimeDelegationProgressInput,
  SessionRealtimeLedgerEntry,
} from "./types";

export type ProjectSessionRealtimeDelegationProgressResult = {
  entries: SessionRealtimeLedgerEntry[];
};

function utf8Chunks(value: string, maximumBytes: number): string[] {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maximumBytes) return [value];
  const chunks: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + maximumBytes, bytes.length);
    if (end < bytes.length) {
      while (end > start && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    }
    if (end === start) throw new Error("Realtime progress chunk boundary is invalid");
    chunks.push(bytes.subarray(start, end).toString("utf8"));
    start = end;
  }
  return chunks;
}

export async function appendSessionRealtimeOutboundInTransaction(
  db: Database,
  input: AppendSessionRealtimeOutboundInput,
): Promise<AppendSessionRealtimeOutboundResult> {
  assertConnectionEpoch(input.connectionEpoch);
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
    mode.state !== "active" ||
    mode.connectionEpoch !== input.connectionEpoch ||
    mode.leaseExpiresAt <= (input.now ?? new Date())
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection changed before outbound delivery",
    );
  }
  const [activeConnection] = await db
    .select({ id: schema.sessionRealtimeConnections.id })
    .from(schema.sessionRealtimeConnections)
    .where(
      and(
        eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeConnections.connectionEpoch, input.connectionEpoch),
        eq(schema.sessionRealtimeConnections.state, "active"),
      ),
    )
    .limit(1);
  if (!activeConnection) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_NOT_FOUND",
      "Active realtime connection not found",
    );
  }
  const [existing] = await db
    .select()
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeEntries.operationId, input.operationId),
      ),
    )
    .limit(1);
  if (existing) return { entry: mapEntry(existing), replay: true };
  const text = input.text ?? null;
  assertBoundedString(text, SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES, "Realtime text");
  const payload = boundedPayload(input.payload);
  const nextSequence = await nextLedgerSequence(db, input.realtimeId);
  const now = input.now ?? new Date();
  const [entry] = await db
    .insert(schema.sessionRealtimeEntries)
    .values({
      accountId: mode.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      realtimeId: input.realtimeId,
      operationId: input.operationId,
      connectionEpoch: input.connectionEpoch,
      sequence: Number(nextSequence),
      direction: "provider_out",
      kind: input.kind,
      delegationItemId: input.delegationItemId,
      text,
      textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      payload,
      payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!entry) throw new Error("Failed to append realtime outbound entry");
  return { entry: mapEntry(entry), replay: false };
}

/**
 * Under the caller's canonical session/turn fence, mirror the agent's
 * completed working notes into the active delegation's durable provider-out
 * stream. One append batch becomes one or more bounded progress rows,
 * preserving the ordinary event order without making the browser's live SSE
 * authoritative.
 *
 * Whole messages, never streaming deltas: every progress row reaches the
 * voice model as its own context item, so deltas arrived as word fragments
 * ("You pic", "ked up, so…"). A final answer is not progress either: the
 * turn's terminal result relays it once.
 */
export async function projectSessionRealtimeDelegationProgressInTransaction(
  db: Database,
  input: ProjectSessionRealtimeDelegationProgressInput,
): Promise<ProjectSessionRealtimeDelegationProgressResult> {
  const progressEvents = input.events.flatMap((event) => {
    if (
      event.type !== "agent.message.completed" ||
      !event.payload ||
      typeof event.payload !== "object" ||
      Array.isArray(event.payload)
    ) {
      return [];
    }
    const payload = event.payload as Record<string, unknown>;
    if (payload.phase === "final_answer") return [];
    const text = payload.text;
    return typeof text === "string" && text.trim().length > 0 && !isNoReplyText(text)
      ? [{ ...event, text }]
      : [];
  });
  if (progressEvents.length === 0) return { entries: [] };

  const [call] = await db
    .select()
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.accountId, input.accountId),
        eq(schema.sessionRealtimeEntries.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeEntries.sessionId, input.sessionId),
        eq(schema.sessionRealtimeEntries.turnId, input.turnId),
        eq(schema.sessionRealtimeEntries.direction, "provider_in"),
        eq(schema.sessionRealtimeEntries.kind, "delegation_call"),
      ),
    )
    .for("update")
    .limit(1);
  // Clients join the progress rows they receive in one sync without a
  // separator, so each note carries its own line end.
  const text = progressEvents.map((event) => `${event.text}\n`).join("");
  const source = sourceEventProvenance(progressEvents.map((event) => event.id));
  const sourceEventIds = source.ids;
  const sourceEventSequences = progressEvents.map((event) => event.sequence);
  const now = input.now ?? new Date();
  if (!call) {
    const mirrored = await mirrorSessionRealtimeContextInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sourceKind: "assistant_progress",
      sourceId: source.identity,
      turnId: input.turnId,
      channel: "commentary",
      text,
      payload: {
        route: "session_context",
        status: "running",
        sourceEventIds,
        sourceEventCount: source.count,
        sourceEventIdsTruncated: source.truncated,
        firstSourceEventSequence: sourceEventSequences[0],
        lastSourceEventSequence: sourceEventSequences.at(-1),
      },
      now,
    });
    return { entries: mirrored ? [mapEntry(mirrored.entry)] : [] };
  }
  if (!call.delegationItemId) {
    throw new Error(`Delegation turn ${input.turnId} has no provider item identity`);
  }

  const [mode] = await db
    .select({
      connectionEpoch: schema.sessionRealtimeModes.connectionEpoch,
      state: schema.sessionRealtimeModes.state,
      leaseExpiresAt: schema.sessionRealtimeModes.leaseExpiresAt,
    })
    .from(schema.sessionRealtimeModes)
    .where(
      and(
        eq(schema.sessionRealtimeModes.id, call.realtimeId),
        eq(schema.sessionRealtimeModes.accountId, input.accountId),
        eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
      ),
    )
    .limit(1);
  if (!mode) {
    throw new Error(`Delegation turn ${input.turnId} lost its realtime mode ownership`);
  }
  if (mode.state !== "active" || mode.leaseExpiresAt <= now) {
    const mirrored = await mirrorSessionRealtimeContextInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sourceKind: "assistant_progress",
      sourceId: source.identity,
      turnId: input.turnId,
      channel: "commentary",
      text,
      payload: {
        route: "session_context",
        status: "running",
        priorRealtimeId: call.realtimeId,
        sourceEventIds,
        sourceEventCount: source.count,
        sourceEventIdsTruncated: source.truncated,
        firstSourceEventSequence: sourceEventSequences[0],
        lastSourceEventSequence: sourceEventSequences.at(-1),
      },
      now,
    });
    return { entries: mirrored ? [mapEntry(mirrored.entry)] : [] };
  }

  const chunks = utf8Chunks(text, SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES);
  const operationSeed = source.identity;
  let nextSequence = await nextLedgerSequence(db, call.realtimeId);
  const inserted = await db
    .insert(schema.sessionRealtimeEntries)
    .values(
      chunks.map((chunk, chunkIndex) => ({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: call.realtimeId,
        operationId: deterministicUuid(
          `opengeni:session-realtime-delegation-progress:${input.turnId}:${operationSeed}:${chunkIndex}`,
        ),
        connectionEpoch: mode.connectionEpoch,
        sequence: nextSequence++,
        direction: "provider_out" as const,
        kind: "delegation_progress" as const,
        delegationItemId: call.delegationItemId,
        turnId: input.turnId,
        text: chunk,
        textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
        payload: boundedPayload({
          route: "delegation_context",
          channel: "commentary",
          status: "running",
          turnId: input.turnId,
          callOperationId: call.operationId,
          callLedgerEntryId: call.id,
          sourceEventIds,
          sourceEventCount: source.count,
          sourceEventIdsTruncated: source.truncated,
          firstSourceEventSequence: sourceEventSequences[0],
          lastSourceEventSequence: sourceEventSequences.at(-1),
          chunkIndex,
          chunkCount: chunks.length,
        }),
        payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .returning();
  return { entries: inserted.map(mapEntry) };
}
