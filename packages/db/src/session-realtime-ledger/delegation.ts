import {
  LatencyMode,
  McpPersonalConnectionDelegations,
  ReasoningEffort,
} from "@opengeni/contracts";
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import type { Database, SessionActivityDatabase } from "../database";
import {
  LOSSLESS_CONTENT_CODEC_VERSION,
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
} from "../lossless-json";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import { withEffectiveSessionPolicy } from "../session-execution-policy";
import { submitHumanPromptInTransaction } from "../session-queue-commands/submit-prompt";
import { SessionRealtimeConflictError } from "../session-realtime";
import { callClockMetadata, realtimeEntryCallClockMs } from "../session-realtime-context";
import { renderRealtimeAgentInboxContext } from "../session-realtime-mirror";
import { callConnectionAccounts } from "../sessions/own-messages";
import { endSessionUnattendedDefaultInTransaction } from "../session-unattended";
import { type EntryRow, SESSION_REALTIME_LEDGER_MAX_OUTBOUND, boundedPayload } from "./rows";
import type {
  SessionRealtimeDelegationAdmission,
  SessionRealtimeInboundEntryInput,
  SyncSessionRealtimeLedgerInput,
} from "./types";

const SESSION_REALTIME_SOURCE_EVENT_IDS_MAX = 64;

function realtimeDelegationMetadata(metadata: Record<string, unknown>): {
  realtimeId: string;
  connectionEpoch: number;
  delegationItemId: string;
  ledgerEntryId: string;
} | null {
  const value = metadata.realtimeDelegation;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const delegation = value as Record<string, unknown>;
  if (
    typeof delegation.realtimeId !== "string" ||
    typeof delegation.connectionEpoch !== "number" ||
    !Number.isSafeInteger(delegation.connectionEpoch) ||
    delegation.connectionEpoch < 1 ||
    typeof delegation.delegationItemId !== "string" ||
    delegation.delegationItemId.length === 0 ||
    typeof delegation.ledgerEntryId !== "string"
  ) {
    return null;
  }
  return {
    realtimeId: delegation.realtimeId,
    connectionEpoch: delegation.connectionEpoch,
    delegationItemId: delegation.delegationItemId,
    ledgerEntryId: delegation.ledgerEntryId,
  };
}

/** True only for an exact provider-call-linked ordinary turn shape. */
export function isSessionRealtimeDelegationTurnMetadata(
  metadata: Record<string, unknown>,
): boolean {
  return realtimeDelegationMetadata(metadata) !== null;
}

export function deterministicUuid(seed: string): string {
  const bytes = createHash("sha256").update(seed, "utf8").digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function sourceEventProvenance(ids: readonly string[]): {
  identity: string;
  ids: string[];
  count: number;
  truncated: boolean;
} {
  const identity = createHash("sha256").update(ids.join(":"), "utf8").digest("hex");
  if (ids.length <= SESSION_REALTIME_SOURCE_EVENT_IDS_MAX) {
    return { identity, ids: [...ids], count: ids.length, truncated: false };
  }
  const half = SESSION_REALTIME_SOURCE_EVENT_IDS_MAX / 2;
  return {
    identity,
    ids: [...ids.slice(0, half), ...ids.slice(-half)],
    count: ids.length,
    truncated: true,
  };
}

export function delegationCallFailure(
  input: SessionRealtimeInboundEntryInput,
): { code: "invalid_delegation_call"; message: string } | null {
  if (!input.delegationItemId?.trim()) {
    return {
      code: "invalid_delegation_call",
      message: "Realtime delegation call is missing its provider item identity",
    };
  }
  if (!input.text?.trim()) {
    return {
      code: "invalid_delegation_call",
      message: "Realtime delegation call is missing ordinary work instructions",
    };
  }
  return null;
}

export async function delegationModelContextMatches(
  db: Database,
  row: EntryRow,
  modelContext: string | null,
): Promise<boolean> {
  if (row.kind !== "delegation_call" || row.turnId === null) return true;
  const [turn] = await db
    .select({ modelContext: schema.sessionTurns.modelContext })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, row.workspaceId),
        eq(schema.sessionTurns.sessionId, row.sessionId),
        eq(schema.sessionTurns.id, row.turnId),
      ),
    )
    .limit(1);
  return turn?.modelContext === modelContext;
}

export async function appendDelegationFailure(
  db: Database,
  input: Pick<
    SyncSessionRealtimeLedgerInput,
    "workspaceId" | "sessionId" | "realtimeId" | "connectionEpoch"
  >,
  accountId: string,
  incoming: SessionRealtimeInboundEntryInput,
  failure: { code: string; message: string },
  sequence: number,
  now: Date,
): Promise<void> {
  await db.insert(schema.sessionRealtimeEntries).values({
    accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    realtimeId: input.realtimeId,
    operationId: crypto.randomUUID(),
    connectionEpoch: input.connectionEpoch,
    sequence,
    direction: "provider_out",
    kind: "error",
    delegationItemId: incoming.delegationItemId ?? null,
    text: failure.message,
    textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
    payload: {
      code: failure.code,
      callOperationId: incoming.operationId,
    },
    payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
    createdAt: now,
    updatedAt: now,
  });
}

export async function admitRealtimeDelegationInTransaction(
  db: SessionActivityDatabase,
  input: Pick<
    SyncSessionRealtimeLedgerInput,
    | "workspaceId"
    | "sessionId"
    | "realtimeId"
    | "connectionEpoch"
    | "ownerSubjectId"
    | "ownerSubjectLabel"
  >,
  accountId: string,
  incoming: SessionRealtimeInboundEntryInput,
  entryId: string,
  modelContext: string | null,
  admission: Exclude<SessionRealtimeDelegationAdmission, { refusal: string }> | undefined,
): Promise<{ turnId: string; eventIds: string[]; wakeRevision: number }> {
  const [session] = await db
    .select()
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  if (!session || session.accountId !== accountId || session.status === "cancelled") {
    throw new SessionRealtimeConflictError("REALTIME_NOT_FOUND", "Session not found");
  }
  const [policy] = await withEffectiveSessionPolicy(db, input.workspaceId, [session]);
  if (!policy) throw new Error("Realtime delegation session disappeared");
  const [mode] = await db
    .select()
    .from(schema.sessionRealtimeModes)
    .where(
      and(
        eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
        eq(schema.sessionRealtimeModes.id, input.realtimeId),
        eq(schema.sessionRealtimeModes.ownerSubjectId, input.ownerSubjectId),
      ),
    )
    .limit(1);
  if (!mode) throw new Error("Realtime delegation authority snapshot disappeared");
  const provenance = {
    source: "realtime_provider_delegation",
    realtimeId: input.realtimeId,
    connectionEpoch: input.connectionEpoch,
    delegationItemId: incoming.delegationItemId!,
    ledgerEntryId: entryId,
  };
  // Some providers (Azure Live) delegate without echoing the user's words. The
  // work instructions in `incoming.text` still carry the transcript delta, so a
  // missing echo only changes the display label; it must never fail the sync
  // batch, which the browser would retry forever.
  const rawInputTranscript = incoming.payload?.inputTranscript;
  const inputTranscript =
    typeof rawInputTranscript === "string" && rawInputTranscript.trim().length > 0
      ? rawInputTranscript
      : "Voice request";
  const accounts = await callConnectionAccounts(
    {
      db,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      subjectId: input.ownerSubjectId,
      realtimeId: input.realtimeId,
    },
    {
      personalConnectionDelegations: McpPersonalConnectionDelegations.parse(
        mode.personalConnectionDelegations,
      ),
      mcpAccountBindings: parseAcceptedMcpAccountBindings(mode.mcpAccountBindings),
      connectionAccountIntent: parseConnectionAccountIntent(mode.connectionAccountIntent),
    },
  );
  const admitted = await submitHumanPromptInTransaction(db, {
    accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: input.ownerSubjectId,
    subjectLabel: input.ownerSubjectLabel?.trim() || "Realtime",
    actor: {
      type: "human",
      subjectId: input.ownerSubjectId,
    },
    operationKey: incoming.operationId,
    delivery: "steer",
    text: incoming.text!,
    modelContext,
    messagePresentation: {
      kind: "realtime_voice",
      text: inputTranscript,
      context: incoming.text!,
    },
    mirrorToRealtime: false,
    resources: [],
    model: admission?.selection.model ?? policy.model,
    reasoningEffort:
      admission?.selection.reasoningEffort ?? ReasoningEffort.parse(policy.reasoningEffort),
    latencyMode: admission?.selection.latencyMode ?? LatencyMode.parse(policy.latencyMode),
    ...(admission
      ? {
          turnExecutionPolicy: admission.turnExecutionPolicy,
          // Admitted against the run limit, so it counts toward it.
          recordAgentRunUsage: true,
          billingOrigin: admission.billingOrigin,
          ...(admission.beforeFreshPromptCommit
            ? { beforeFreshPromptCommit: admission.beforeFreshPromptCommit }
            : {}),
          ...(admission.captureTurnAuthority
            ? { captureTurnAuthority: admission.captureTurnAuthority }
            : {}),
        }
      : {}),
    reasoningEffortFallback: ReasoningEffort.parse(session.reasoningEffort),
    turnMetadata: {
      realtimeDelegation: {
        ...provenance,
        inputTranscript,
        // Where on the call's clock the caller asked, as their client stamped it.
        ...callClockMetadata([realtimeEntryCallClockMs(incoming.payload)]),
      },
    },
    source: "api",
    surface: "voice",
    ...accounts,
  });
  // The call's owner is talking: an automation's unattended default ends, as
  // when a person writes in the chat; an explicit choice stays. After the
  // admission, which already holds the session row in the canonical lock order.
  await endSessionUnattendedDefaultInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  return {
    turnId: admitted.turnId,
    eventIds: admitted.eventIds,
    wakeRevision: admitted.wakeRevision,
  };
}

/** Turn states in which a delegated turn is still doing its work. */
const REALTIME_DELEGATION_WORKING_TURN_STATUSES = [
  "queued",
  "running",
  "requires_action",
  "recovering",
  "waiting_capacity",
] as const;

/**
 * The turn a delegation repeats, or null when it is a request of its own.
 *
 * A delegation repeats the conversation's latest delegation when that one
 * started a turn that is still working, the relayed input is byte-identical,
 * the model context is the turn's own, and the person has said nothing since
 * (a user transcript that a delegation already covers is not new speech).
 * Admitting it as a Steer would supersede that turn before it could answer;
 * a voice that heard nothing back then delegated the same words again, and
 * the work restarted each time. Exact equality only: different words, new
 * speech, another model context, another picked model, effort or speed, or
 * finished work admit a new turn as before.
 */
export async function repeatedRealtimeDelegationTurnId(
  db: Database,
  input: Pick<SyncSessionRealtimeLedgerInput, "workspaceId" | "sessionId" | "realtimeId">,
  incoming: SessionRealtimeInboundEntryInput,
  modelContext: string | null,
  sequence: number,
  selection: SessionRealtimeDelegationAdmission["selection"] | undefined,
): Promise<{ turnId: string; callId: string } | null> {
  const inputTranscript = incoming.payload?.inputTranscript;
  if (typeof inputTranscript !== "string" || inputTranscript.trim().length === 0) return null;
  const [previous] = await db
    .select({
      id: schema.sessionRealtimeEntries.id,
      sequence: schema.sessionRealtimeEntries.sequence,
      turnId: schema.sessionRealtimeEntries.turnId,
      payload: schema.sessionRealtimeEntries.payload,
      payloadCodecVersion: schema.sessionRealtimeEntries.payloadCodecVersion,
    })
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeEntries.direction, "provider_in"),
        eq(schema.sessionRealtimeEntries.kind, "delegation_call"),
        lt(schema.sessionRealtimeEntries.sequence, sequence),
      ),
    )
    .orderBy(desc(schema.sessionRealtimeEntries.sequence))
    .limit(1);
  if (!previous?.turnId) return null;
  const previousPayload = fromPostgresLosslessJson(previous.payload, previous.payloadCodecVersion);
  if (previousPayload.inputTranscript !== inputTranscript) return null;
  const [speech] = await db
    .select({ id: schema.sessionRealtimeEntries.id })
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeEntries.kind, "user_transcript"),
        gt(schema.sessionRealtimeEntries.sequence, previous.sequence),
        lt(schema.sessionRealtimeEntries.sequence, sequence),
        isNull(sql`${schema.sessionRealtimeEntries.payload} ->> 'coveredByDelegationItemId'`),
      ),
    )
    .limit(1);
  if (speech) return null;
  // Locked: settlement updates this row before it routes the turn's result
  // through its call, so the result reaches whichever call holds the link.
  const [turn] = await db
    .select({
      status: schema.sessionTurns.status,
      modelContext: schema.sessionTurns.modelContext,
      model: schema.sessionTurns.model,
      reasoningEffort: schema.sessionTurns.reasoningEffort,
      latencyMode: schema.sessionTurns.latencyMode,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, previous.turnId),
      ),
    )
    .for("update")
    .limit(1);
  if (
    !turn ||
    turn.modelContext !== modelContext ||
    (selection &&
      (turn.model !== selection.model ||
        turn.reasoningEffort !== selection.reasoningEffort ||
        turn.latencyMode !== selection.latencyMode)) ||
    !(REALTIME_DELEGATION_WORKING_TURN_STATUSES as readonly string[]).includes(turn.status)
  ) {
    return null;
  }
  return { turnId: previous.turnId, callId: previous.id };
}

export async function materializeRealtimeUpdates(
  db: Database,
  input: Pick<
    SyncSessionRealtimeLedgerInput,
    "workspaceId" | "sessionId" | "realtimeId" | "connectionEpoch"
  >,
  accountId: string,
  allocateSequence: () => number,
  now: Date,
): Promise<void> {
  const rows = await db
    .select({ update: schema.sessionSystemUpdates })
    .from(schema.sessionSystemUpdates)
    .leftJoin(
      schema.sessionRealtimeEntries,
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeEntries.sourceUpdateId, schema.sessionSystemUpdates.id),
      ),
    )
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
        inArray(schema.sessionSystemUpdates.state, ["pending", "deferred"]),
        inArray(schema.sessionSystemUpdates.kind, ["agent_message", "child_terminal_result"]),
        isNull(schema.sessionRealtimeEntries.id),
      ),
    )
    .orderBy(asc(schema.sessionSystemUpdates.createdAt), asc(schema.sessionSystemUpdates.id))
    .limit(SESSION_REALTIME_LEDGER_MAX_OUTBOUND);
  const updates = rows.map(({ update }) => ({
    ...update,
    summary: fromPostgresLosslessText(update.summary, update.summaryCodecVersion),
    payload: fromPostgresLosslessJson(update.payload, update.payloadCodecVersion),
  }));
  if (updates.length === 0) return;
  await db.insert(schema.sessionRealtimeEntries).values(
    updates.map((update) => ({
      accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      realtimeId: input.realtimeId,
      operationId: update.id,
      connectionEpoch: input.connectionEpoch,
      sequence: allocateSequence(),
      direction: "provider_out",
      kind: "session_update",
      sourceUpdateId: update.id,
      text: renderRealtimeAgentInboxContext({
        kind: update.kind === "child_terminal_result" ? "child_terminal_result" : "agent_message",
        text: update.summary,
      }),
      textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      payload: boundedPayload({
        // Silent context: it never invites the voice to speak.
        channel: null,
        updateId: update.id,
        kind: update.kind,
        classification: update.classification,
        sourceId: update.sourceId,
        summary: update.summary,
        payload: update.payload,
        lineage: update.lineage,
      }),
      payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      createdAt: now,
      updatedAt: now,
    })),
  );
}
