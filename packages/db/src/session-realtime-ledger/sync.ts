import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  withSessionActivitySavepoint,
  type Database,
  type SessionActivityDatabase,
} from "../database";
import {
  LOSSLESS_CONTENT_CODEC_VERSION,
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
} from "../lossless-json";
import { lockWorkspaceInferenceControlForAdmission } from "../session-control/admission-lock";
import {
  SessionRealtimeConflictError,
  assertSessionRealtimeOwnerInTransaction,
} from "../session-realtime";
import { materializeRealtimeWorkWait } from "../session-realtime-work-wait";
import {
  realtimeDelegationRefusalText,
  realtimeVoiceMayNameModel,
} from "../session-realtime-work-wording";
import {
  admitRealtimeDelegationInTransaction,
  appendDelegationFailure,
  delegationCallFailure,
  delegationModelContextMatches,
  materializeRealtimeUpdates,
  repeatedRealtimeDelegationTurnId,
} from "./delegation";
import {
  type EntryRow,
  SESSION_REALTIME_LEDGER_MAX_OUTBOUND,
  SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES,
  assertBoundedString,
  assertConnectionEpoch,
  boundedPayload,
  mapEntry,
  mapVoiceEntry,
} from "./rows";
import {
  SessionRealtimeDelegationRefusedError,
  type SessionRealtimeInboundEntryInput,
  type SyncSessionRealtimeLedgerHooks,
  type SyncSessionRealtimeLedgerInput,
  type SyncSessionRealtimeLedgerResult,
} from "./types";

export const SESSION_REALTIME_LEDGER_MAX_BATCH = 64;

function expectedRole(input: SessionRealtimeInboundEntryInput): "user" | "assistant" | null {
  if (input.kind === "user_transcript") {
    if (input.role !== undefined && input.role !== "user") {
      throw new Error("User transcript must use the user role");
    }
    return "user";
  }
  if (input.kind === "assistant_transcript") {
    if (input.role !== undefined && input.role !== "assistant") {
      throw new Error("Assistant transcript must use the assistant role");
    }
    return "assistant";
  }
  const role = input.role ?? null;
  if (!["user_transcript", "assistant_transcript"].includes(input.kind) && role !== null) {
    throw new Error("Only realtime transcripts may carry a role");
  }
  return null;
}

export async function nextLedgerSequence(db: Database, realtimeId: string): Promise<number> {
  const [row] = await db
    .select({
      next: sql<number>`coalesce(max(${schema.sessionRealtimeEntries.sequence}), 0) + 1`,
    })
    .from(schema.sessionRealtimeEntries)
    .where(eq(schema.sessionRealtimeEntries.realtimeId, realtimeId));
  return Number(row?.next ?? 1);
}

async function validateActiveConnection(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    realtimeId: string;
    connectionId: string;
    connectionEpoch: number;
  },
) {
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
      "Realtime connection not found",
    );
  }
  if (connection.connectionEpoch !== input.connectionEpoch || connection.state !== "active") {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection is no longer active",
    );
  }
  return connection;
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
    );
  }
  return value;
}

function normalizedModelContext(input: SessionRealtimeInboundEntryInput): string | null {
  const value = input.modelContext?.trim();
  if (!value) {
    if (input.modelContext !== undefined) {
      throw new Error("Realtime modelContext must not be empty");
    }
    return null;
  }
  if (value.length > 32_768) {
    throw new Error("Realtime modelContext exceeds the server limit");
  }
  if (
    input.kind !== "delegation_call" &&
    input.kind !== "user_transcript" &&
    input.kind !== "assistant_transcript"
  ) {
    throw new Error("Realtime modelContext requires a delegation or finalized transcript");
  }
  return value;
}

function inboundReplayMatches(
  row: EntryRow,
  input: SessionRealtimeInboundEntryInput,
  role: "user" | "assistant" | null,
  text: string | null,
  payload: Record<string, unknown>,
  modelContext: string | null,
): boolean {
  const storedText =
    row.text === null ? null : fromPostgresLosslessText(row.text, row.textCodecVersion);
  const storedPayload = fromPostgresLosslessJson(row.payload, row.payloadCodecVersion);
  return (
    row.direction === "provider_in" &&
    row.kind === input.kind &&
    row.role === role &&
    row.providerEventId === (input.providerEventId ?? null) &&
    row.delegationItemId === (input.delegationItemId ?? null) &&
    row.sourceUpdateId === null &&
    storedText === text &&
    row.modelContext === modelContext &&
    JSON.stringify(canonicalJsonValue(storedPayload)) ===
      JSON.stringify(canonicalJsonValue(payload))
  );
}

function assertAck(value: number | null | undefined, maximum: number): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new SessionRealtimeConflictError(
      "REALTIME_ACK_INVALID",
      "Realtime acknowledgment is outside the durable ledger",
    );
  }
  return value;
}

function assertProviderAckSequences(values: number[] | undefined, maximum: number): number[] {
  if (!values || values.length === 0) return [];
  if (values.length > SESSION_REALTIME_LEDGER_MAX_OUTBOUND) {
    throw new SessionRealtimeConflictError(
      "REALTIME_ACK_INVALID",
      "Realtime provider acknowledgment batch exceeds the server limit",
    );
  }
  const unique = [...new Set(values)].sort((left, right) => left - right);
  if (
    unique.length !== values.length ||
    unique.some((value) => !Number.isSafeInteger(value) || value < 1 || value > maximum)
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_ACK_INVALID",
      "Realtime provider acknowledgment is outside the durable ledger",
    );
  }
  return unique;
}

export async function syncSessionRealtimeLedgerInTransaction(
  db: SessionActivityDatabase,
  input: SyncSessionRealtimeLedgerInput,
  hooks: SyncSessionRealtimeLedgerHooks = {},
): Promise<SyncSessionRealtimeLedgerResult> {
  assertConnectionEpoch(input.connectionEpoch);
  if ((input.entries?.length ?? 0) > SESSION_REALTIME_LEDGER_MAX_BATCH) {
    throw new Error("Realtime ledger batch exceeds the server limit");
  }
  // Realtime sync may admit canonical Steer work. Preserve the global lock
  // order before owner proof locks the session row. The prefix is shared while
  // the session branch is active; the delegation Steer below re-enters the same
  // admission helper and observes this already-held prefix.
  const controlLock = await lockWorkspaceInferenceControlForAdmission(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    resumePausedBranch: true,
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  const mode = await assertSessionRealtimeOwnerInTransaction(db, input);
  if (mode.connectionEpoch !== input.connectionEpoch) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection epoch changed",
    );
  }
  const connection = await validateActiveConnection(db, input);
  if (connection.id !== input.connectionId) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection changed",
    );
  }

  const [modeRow] = await db
    .select({ accountId: schema.sessionRealtimeModes.accountId })
    .from(schema.sessionRealtimeModes)
    .where(eq(schema.sessionRealtimeModes.id, input.realtimeId))
    .limit(1);
  if (!modeRow) throw new Error("Realtime mode disappeared while syncing ledger");
  // What this call hands to the chat, now or when it ends, keeps the limit.
  if (input.limitedCredential)
    await db
      .update(schema.sessionRealtimeModes)
      .set({ limitedCredential: true })
      .where(eq(schema.sessionRealtimeModes.id, input.realtimeId));

  let nextSequence = await nextLedgerSequence(db, input.realtimeId);
  let providerStartedAt = connection.startupAcknowledgedAt
    ? new Date(connection.startupAcknowledgedAt)
    : null;
  const eventIds: string[] = [];
  let workflowWakeRevision: number | null = null;
  const now = input.now ?? new Date();
  if (input.providerStarted) {
    assertBoundedString(
      input.providerStarted.providerSessionId,
      1024,
      "Realtime provider session id",
    );
    assertBoundedString(input.providerStarted.providerEventId, 1024, "Realtime startup event id");
    if (connection.startupAcknowledgedAt) {
      if (
        connection.providerSessionId !== input.providerStarted.providerSessionId ||
        connection.startupEventId !== (input.providerStarted.providerEventId ?? null)
      ) {
        throw new SessionRealtimeConflictError(
          "REALTIME_CONNECTION_STATE_CHANGED",
          "Realtime provider startup was already acknowledged with different proof",
        );
      }
    } else {
      const [acknowledged] = await db
        .update(schema.sessionRealtimeConnections)
        .set({
          providerSessionId: input.providerStarted.providerSessionId,
          startupEventId: input.providerStarted.providerEventId ?? null,
          startupAcknowledgedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessionRealtimeConnections.id, connection.id),
            isNull(schema.sessionRealtimeConnections.startupAcknowledgedAt),
          ),
        )
        .returning({ id: schema.sessionRealtimeConnections.id });
      if (!acknowledged) {
        throw new SessionRealtimeConflictError(
          "REALTIME_CONNECTION_STATE_CHANGED",
          "Realtime provider startup changed while acknowledging it",
        );
      }
    }
    providerStartedAt ??= now;
  }
  const { delegationAdmission } = hooks;
  const accepted: SyncSessionRealtimeLedgerResult["accepted"] = [];
  for (const incoming of input.entries ?? []) {
    if (incoming.kind === "delegation_call" && !providerStartedAt) {
      throw new SessionRealtimeConflictError(
        "REALTIME_PROVIDER_NOT_STARTED",
        "Realtime provider startup proof is required before delegation",
      );
    }
    const payload = boundedPayload(incoming.payload);
    const role = expectedRole(incoming);
    const text = incoming.text ?? null;
    const modelContext = normalizedModelContext(incoming);
    assertBoundedString(text, SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES, "Realtime text");
    if (
      (incoming.kind === "user_transcript" || incoming.kind === "assistant_transcript") &&
      !text
    ) {
      throw new Error("Finalized realtime transcript text is required");
    }
    if (incoming.kind === "user_transcript" || incoming.kind === "assistant_transcript") {
      const turnId = payload.turnId;
      if (typeof turnId !== "string" || turnId.length === 0) {
        throw new Error("Finalized realtime transcript turn id is required");
      }
      assertBoundedString(turnId, 1_024, "Realtime transcript turn id");
    }
    const [existing] = await db
      .select()
      .from(schema.sessionRealtimeEntries)
      .where(
        and(
          eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
          incoming.kind === "delegation_call" && incoming.delegationItemId
            ? or(
                eq(schema.sessionRealtimeEntries.operationId, incoming.operationId),
                and(
                  eq(schema.sessionRealtimeEntries.kind, "delegation_call"),
                  eq(schema.sessionRealtimeEntries.delegationItemId, incoming.delegationItemId),
                ),
              )
            : eq(schema.sessionRealtimeEntries.operationId, incoming.operationId),
        ),
      )
      .limit(1);
    if (existing) {
      if (
        !inboundReplayMatches(existing, incoming, role, text, payload, modelContext) ||
        !(await delegationModelContextMatches(db, existing, modelContext))
      ) {
        throw new SessionRealtimeConflictError(
          incoming.kind === "delegation_call"
            ? "REALTIME_DELEGATION_CHANGED"
            : "REALTIME_ENTRY_CHANGED",
          "Realtime ledger operation was already used with different input",
        );
      }
      accepted.push({ entry: mapEntry(existing), replay: true });
      continue;
    }
    let [entry] = await db
      .insert(schema.sessionRealtimeEntries)
      .values({
        accountId: modeRow.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: input.realtimeId,
        operationId: incoming.operationId,
        connectionEpoch: input.connectionEpoch,
        sequence: nextSequence++,
        direction: "provider_in",
        kind: incoming.kind,
        role,
        providerEventId: incoming.providerEventId ?? null,
        delegationItemId: incoming.delegationItemId ?? null,
        historyItemId: null,
        text,
        textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
        payload,
        payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
        modelContext,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!entry) throw new Error("Failed to append realtime ledger entry");
    if (incoming.kind === "delegation_call") {
      const failure = delegationCallFailure(incoming);
      if (failure) {
        await appendDelegationFailure(
          db,
          input,
          modeRow.accountId,
          incoming,
          failure,
          nextSequence++,
          now,
        );
      } else {
        const repeated = await repeatedRealtimeDelegationTurnId(
          db,
          input,
          incoming,
          modelContext,
          entry.sequence,
          delegationAdmission?.selection,
        );
        if (repeated) {
          // The running turn now answers through this newest call, as the
          // provider routes a handoff's output to its latest handoff. One
          // call per turn: the earlier call gives its link up first.
          await db
            .update(schema.sessionRealtimeEntries)
            .set({ turnId: null, updatedAt: now })
            .where(eq(schema.sessionRealtimeEntries.id, repeated.callId));
          const [linked] = await db
            .update(schema.sessionRealtimeEntries)
            .set({ turnId: repeated.turnId, updatedAt: now })
            .where(eq(schema.sessionRealtimeEntries.id, entry.id))
            .returning();
          if (!linked) throw new Error("Failed to bind a repeated realtime delegation");
          entry = linked;
        } else {
          const callEntryId = entry.id;
          let refusal =
            delegationAdmission && "refusal" in delegationAdmission
              ? delegationAdmission.refusal
              : null;
          let admission: Awaited<ReturnType<typeof admitRealtimeDelegationInTransaction>> | null =
            null;
          if (refusal === null) {
            const policy =
              delegationAdmission && "refusal" in delegationAdmission
                ? undefined
                : delegationAdmission;
            const admit = (scoped: SessionActivityDatabase) =>
              admitRealtimeDelegationInTransaction(
                scoped,
                input,
                modeRow.accountId,
                incoming,
                callEntryId,
                modelContext,
                policy,
              );
            try {
              // A refusal inside the admission undoes only this delegation, so
              // the call stays recorded and the voice hears why.
              admission = policy ? await withSessionActivitySavepoint(db, admit) : await admit(db);
            } catch (error) {
              if (!(error instanceof SessionRealtimeDelegationRefusedError)) throw error;
              refusal = error.message;
            }
          }
          if (!admission) {
            await appendDelegationFailure(
              db,
              input,
              modeRow.accountId,
              incoming,
              {
                code: "delegation_refused",
                message: realtimeDelegationRefusalText(
                  refusal ?? "",
                  await realtimeVoiceMayNameModel(db, input),
                ),
              },
              nextSequence++,
              now,
            );
          } else {
            // Human prompt admission can mirror a provider-out context row into this
            // ledger. Continue after that canonical append instead of reusing its
            // sequence for the next provider-in entry in this batch.
            nextSequence = await nextLedgerSequence(db, input.realtimeId);
            const [linked] = await db
              .update(schema.sessionRealtimeEntries)
              .set({ turnId: admission.turnId, updatedAt: now })
              .where(eq(schema.sessionRealtimeEntries.id, entry.id))
              .returning();
            if (!linked) throw new Error("Failed to link realtime delegation turn");
            entry = linked;
            eventIds.push(...admission.eventIds);
            workflowWakeRevision = Math.max(workflowWakeRevision ?? 0, admission.wakeRevision);
            await hooks.afterDelegationAdmission?.({ entryId: entry.id, turnId: admission.turnId });
          }
        }
      }
    }
    accepted.push({ entry: mapEntry(entry), replay: false });
  }

  await materializeRealtimeUpdates(db, input, modeRow.accountId, () => nextSequence++, now);
  const maximum = nextSequence - 1;
  const clientAck = assertAck(input.clientAckThroughSequence, maximum);
  if (clientAck !== null && clientAck > 0) {
    await db
      .update(schema.sessionRealtimeEntries)
      .set({ clientAckedAt: now, updatedAt: now })
      .where(
        and(
          eq(schema.sessionRealtimeEntries.workspaceId, input.workspaceId),
          eq(schema.sessionRealtimeEntries.sessionId, input.sessionId),
          eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
          eq(schema.sessionRealtimeEntries.direction, "provider_out"),
          isNull(schema.sessionRealtimeEntries.clientAckedAt),
          sql`${schema.sessionRealtimeEntries.sequence} <= ${clientAck}`,
        ),
      );
  }
  const providerAckSequences = assertProviderAckSequences(input.providerAckSequences, maximum);
  if (providerAckSequences.length > 0) {
    const ackable = await db
      .select({
        id: schema.sessionRealtimeEntries.id,
        sequence: schema.sessionRealtimeEntries.sequence,
      })
      .from(schema.sessionRealtimeEntries)
      .where(
        and(
          eq(schema.sessionRealtimeEntries.workspaceId, input.workspaceId),
          eq(schema.sessionRealtimeEntries.sessionId, input.sessionId),
          eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
          eq(schema.sessionRealtimeEntries.direction, "provider_out"),
          inArray(schema.sessionRealtimeEntries.sequence, providerAckSequences),
          sql`${schema.sessionRealtimeEntries.clientAckedAt} is not null`,
        ),
      )
      .for("update");
    if (
      ackable.length !== providerAckSequences.length ||
      ackable.some((entry) => !providerAckSequences.includes(entry.sequence))
    ) {
      throw new SessionRealtimeConflictError(
        "REALTIME_ACK_INVALID",
        "Realtime provider acknowledgment does not match client-received outbound entries",
      );
    }
    await db
      .update(schema.sessionRealtimeEntries)
      .set({ providerAckedAt: now, updatedAt: now })
      .where(
        and(
          eq(schema.sessionRealtimeEntries.workspaceId, input.workspaceId),
          eq(schema.sessionRealtimeEntries.sessionId, input.sessionId),
          eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
          inArray(
            schema.sessionRealtimeEntries.id,
            ackable.map((entry) => entry.id),
          ),
          isNull(schema.sessionRealtimeEntries.providerAckedAt),
        ),
      );
  }
  // After this sync's acknowledgments: a notice they settle is known, not lost.
  await materializeRealtimeWorkWait(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    accountId: modeRow.accountId,
    realtimeId: input.realtimeId,
    connectionEpoch: input.connectionEpoch,
    providerStartedAt,
    // The admission keeps the shared lock exactly when nothing is paused.
    mayBePaused: controlLock.mode === "update",
    allocateSequence: () => nextSequence++,
    now,
  });
  const outbound = await db
    .select()
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeEntries.sessionId, input.sessionId),
        eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeEntries.direction, "provider_out"),
        isNull(schema.sessionRealtimeEntries.providerAckedAt),
      ),
    )
    .orderBy(
      sql`case when ${schema.sessionRealtimeEntries.clientAckedAt} is null then 0 else 1 end`,
      asc(schema.sessionRealtimeEntries.sequence),
    )
    .limit(SESSION_REALTIME_LEDGER_MAX_OUTBOUND);
  return {
    accepted,
    outbound: outbound.map(mapVoiceEntry),
    eventIds,
    workflowWakeRevision,
  };
}
