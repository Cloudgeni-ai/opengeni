import { createHash, timingSafeEqual } from "node:crypto";

import type {
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
  SessionEventType,
  SessionRealtimeEndReason,
  SessionRealtimeMode,
  SessionRealtimeModel,
} from "@opengeni/contracts";
import { McpPersonalConnectionDelegations } from "@opengeni/contracts";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "./mcp-account-bindings";
import { and, asc, eq, gt, inArray, isNull, or } from "drizzle-orm";

import type { Database, SessionActivityDatabase } from "./database";
import { LOSSLESS_CONTENT_CODEC_VERSION } from "./lossless-json";
import { flushSessionRealtimeTranscriptTailInTransaction } from "./session-realtime-context";
import { evaluateSessionControl } from "./session-control/effective-control";
import {
  lockSessionEventWriteRows,
  type SequencedSessionRow,
  selectSequencedSessionRows,
} from "./session-control/write-lock";
import { registerSessionWorkflowWakeInTransaction } from "./session-control/wakes";
import {
  loadPendingRealtimeToolApprovalsInTransaction,
  mirrorSessionRealtimeContextInTransaction,
  mirrorRealtimeToolApprovalRequestsInTransaction,
  renderRealtimeAgentCallContext,
  renderRealtimeHumanInputRequestContext,
} from "./session-realtime-mirror";
import { claimAnsweredAgentCallForRealtimeInTransaction } from "./agent-calls";
import { endSessionRealtimePreparationsInTransaction } from "./session-realtime-preparation";
import * as schema from "./schema";
import type { TurnAppActionGrant } from "./session-admin-access";

export { sessionRealtimeIsActiveInTransaction } from "./session-realtime-state";

export const SESSION_REALTIME_LEASE_MS = 30_000;
const SESSION_REALTIME_MIN_LEASE_MS = 5_000;
const SESSION_REALTIME_MAX_LEASE_MS = 120_000;

export type SessionRealtimeConflictCode =
  | "SESSION_CANCELLED"
  | "CONTROL_NOT_ACTIVE"
  | "REALTIME_ACTIVE"
  | "REALTIME_NOT_FOUND"
  | "REALTIME_NOT_ACTIVE"
  | "REALTIME_OWNER_MISMATCH"
  | "REALTIME_VERSION_CHANGED"
  | "REALTIME_CONNECTION_CHANGED"
  | "REALTIME_CONNECTION_ACTIVE"
  | "REALTIME_CONNECTION_NOT_FOUND"
  | "REALTIME_CONNECTION_STATE_CHANGED"
  | "REALTIME_PROVIDER_NOT_STARTED"
  | "REALTIME_DELEGATION_CHANGED"
  | "REALTIME_ENTRY_CHANGED"
  | "REALTIME_ACK_INVALID";

export class SessionRealtimeConflictError extends Error {
  readonly name = "SessionRealtimeConflictError";

  constructor(
    readonly code: SessionRealtimeConflictCode,
    message: string,
  ) {
    super(message);
  }
}

type RealtimeRow = typeof schema.sessionRealtimeModes.$inferSelect;
type SessionRow = SequencedSessionRow;

export type BeginSessionRealtimeInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  operationId: string;
  ownerSubjectId: string;
  browserInstanceId: string;
  ownerKey: string;
  model: SessionRealtimeModel;
  incomingCall?: { callId: string; device: string; answered?: boolean | undefined } | undefined;
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  /** The voice owner's account intent, carried by the turns this lease admits. */
  connectionAccountIntent?: ConnectionAccountIntent | null;
  /** The caller uses a credential limited to selected workspaces. */
  limitedCredential?: boolean | undefined;
  now?: Date;
  leaseMs?: number;
};

export type RenewSessionRealtimeInput = {
  workspaceId: string;
  sessionId: string;
  realtimeId: string;
  ownerSubjectId: string;
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  now?: Date;
  leaseMs?: number;
  /**
   * False keeps the current lease unchanged (owner still proven). Used when a
   * deployment-funded call ran out of credits: the client drains and ends
   * inside the remaining lease, and an ignoring client lapses on its own.
   */
  extendLease?: boolean;
  /**
   * Whether the owner reports sharing live video now. The server stamps each
   * change with its own time; omitted keeps the record unchanged.
   */
  videoActive?: boolean | undefined;
};

/** Most video intervals one realtime mode records; older ones merge, never drop. */
export const SESSION_REALTIME_MAX_VIDEO_INTERVALS = 64;

/**
 * The video record after one owner report, in server time. Turning video on
 * opens an interval unless one is open; turning it off closes the open one.
 * Past the limit the two oldest intervals merge, so video time is never lost
 * from the bill (it can only grow).
 */
export function nextSessionRealtimeVideoIntervals(
  current: readonly schema.SessionRealtimeVideoInterval[] | null,
  videoActive: boolean | undefined,
  now: Date,
): schema.SessionRealtimeVideoInterval[] | null {
  if (videoActive === undefined) return current ? [...current] : null;
  const intervals = [...(current ?? [])];
  const last = intervals.at(-1);
  const open = last !== undefined && last.to === null;
  if (videoActive) {
    if (open) return intervals;
    intervals.push({ from: now.toISOString(), to: null });
    while (intervals.length > SESSION_REALTIME_MAX_VIDEO_INTERVALS) {
      const [first, second, ...rest] = intervals;
      intervals.splice(0, intervals.length, { from: first!.from, to: second!.to }, ...rest);
    }
    return intervals;
  }
  if (!open) return current ? intervals : null;
  intervals[intervals.length - 1] = { from: last.from, to: now.toISOString() };
  return intervals;
}

function videoIntervalsChanged(
  before: readonly schema.SessionRealtimeVideoInterval[] | null,
  after: readonly schema.SessionRealtimeVideoInterval[] | null,
): boolean {
  return JSON.stringify(before ?? null) !== JSON.stringify(after ?? null);
}

export type EndSessionRealtimeInput = Omit<RenewSessionRealtimeInput, "leaseMs" | "extendLease"> & {
  reason: Extract<SessionRealtimeEndReason, "user_stop" | "browser_unload">;
  /** The ending person's own label (their email), so the flushed tail names its sender. */
  ownerSubjectLabel?: string | null | undefined;
  /** What the ending person's request may do through app actions, for the flushed tail's turn. */
  appActionGrant?: TurnAppActionGrant | null | undefined;
  /** The ending request came from a credential limited to selected workspaces. */
  limitedCredential?: boolean | undefined;
};

export type AssertSessionRealtimeOwnerInput = Omit<
  RenewSessionRealtimeInput,
  "leaseMs" | "extendLease"
>;

export type ReleaseSessionRealtimeConnectionInput = Omit<
  AssertSessionRealtimeOwnerInput,
  "expectedVersion"
> & {
  operationId: string;
  connectionId: string;
};

export type SessionRealtimeMutationResult = {
  mode: SessionRealtimeMode;
  replay: boolean;
  eventIds: string[];
  workflowWakeRevision: number | null;
};

export type RenewSessionRealtimeResult = SessionRealtimeMutationResult & {
  expired: boolean;
};

function hashOwnerKey(ownerKey: string): string {
  return createHash("sha256").update(ownerKey).digest("hex");
}

function sameHash(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function leaseExpiry(now: Date, leaseMs = SESSION_REALTIME_LEASE_MS): Date {
  if (
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < SESSION_REALTIME_MIN_LEASE_MS ||
    leaseMs > SESSION_REALTIME_MAX_LEASE_MS
  ) {
    throw new Error("Realtime lease duration is outside server bounds");
  }
  return new Date(now.getTime() + leaseMs);
}

function mapRealtimeMode(row: RealtimeRow): SessionRealtimeMode {
  return {
    id: row.id,
    sessionId: row.sessionId,
    operationId: row.operationId,
    browserInstanceId: row.browserInstanceId,
    model: row.model as SessionRealtimeModel,
    state: row.state as SessionRealtimeMode["state"],
    version: row.version,
    connectionEpoch: row.connectionEpoch,
    leaseExpiresAt: row.leaseExpiresAt.toISOString(),
    lastHeartbeatAt: row.lastHeartbeatAt.toISOString(),
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    endReason: row.endReason as SessionRealtimeEndReason | null,
  };
}

function assertOwner(
  row: RealtimeRow,
  input: {
    ownerSubjectId: string;
    browserInstanceId: string;
    ownerKey: string;
  },
): void {
  if (
    row.ownerSubjectId !== input.ownerSubjectId ||
    row.browserInstanceId !== input.browserInstanceId ||
    !sameHash(row.ownerKeyHash, hashOwnerKey(input.ownerKey))
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_OWNER_MISMATCH",
      "Realtime mode belongs to another authenticated browser owner",
    );
  }
}

async function appendRealtimeLifecycleEvent(
  db: SessionActivityDatabase,
  session: SessionRow,
  sequence: number,
  type: Extract<SessionEventType, "session.realtime.started" | "session.realtime.ended">,
  payload: Record<string, unknown>,
  now: Date,
) {
  // Keep the sole lifecycle event writer independently on the canonical
  // control/workspace/session prefix. Current callers already own these locks,
  // so this is a nonblocking re-acquisition that also prevents a future caller
  // from inserting a sequence row without the required session fence.
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: session.workspaceId,
    controlLock: "share",
    sessionIds: [session.id],
  });
  const [event] = await db
    .insert(schema.sessionEvents)
    .values({
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      sequence,
      type,
      payload: payload,
      payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      occurredAt: now,
    })
    .returning();
  if (!event) throw new Error(`Failed to append ${type}`);
  return event;
}

async function loadActiveRowForUpdate(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<RealtimeRow | null> {
  const [row] = await db
    .select()
    .from(schema.sessionRealtimeModes)
    .where(
      and(
        eq(schema.sessionRealtimeModes.workspaceId, workspaceId),
        eq(schema.sessionRealtimeModes.sessionId, sessionId),
        eq(schema.sessionRealtimeModes.state, "active"),
      ),
    )
    .orderBy(asc(schema.sessionRealtimeModes.createdAt), asc(schema.sessionRealtimeModes.id))
    .for("update")
    .limit(1);
  return row ?? null;
}

async function endRow(
  db: Database,
  row: RealtimeRow,
  reason: SessionRealtimeEndReason,
  now: Date,
): Promise<RealtimeRow> {
  const [ended] = await db
    .update(schema.sessionRealtimeModes)
    .set({
      state: "ended",
      version: row.version + 1,
      endedAt: now,
      endReason: reason,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionRealtimeModes.id, row.id),
        eq(schema.sessionRealtimeModes.state, row.state),
        eq(schema.sessionRealtimeModes.version, row.version),
      ),
    )
    .returning();
  if (!ended) throw new Error("Realtime owner changed while ending mode");
  return ended;
}

async function registerNormalModeWake(db: Database, session: SessionRow, reason: string) {
  return await registerSessionWorkflowWakeInTransaction(db, {
    accountId: session.accountId,
    workspaceId: session.workspaceId,
    sessionId: session.id,
    temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
    reason,
  });
}

async function endWithEvent(
  db: SessionActivityDatabase,
  session: SessionRow,
  row: RealtimeRow,
  reason: SessionRealtimeEndReason,
  now: Date,
  owner: Pick<
    EndSessionRealtimeInput,
    "ownerSubjectLabel" | "appActionGrant" | "limitedCredential"
  > & {
    /** Without a request, whether the hand-off keeps the call's own access; default true. */
    inheritAppActionGrant?: boolean;
  } = {},
): Promise<{
  mode: SessionRealtimeMode;
  eventId: string;
  workflowWakeRevision: number;
  session: SessionRow;
}> {
  const ended = await endRow(db, row, reason, now);
  await db
    .update(schema.sessionRealtimeConnections)
    .set({ state: "closed", closedAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.sessionRealtimeConnections.realtimeId, row.id),
        inArray(schema.sessionRealtimeConnections.state, ["negotiating", "ready", "active"]),
      ),
    );
  const event = await appendRealtimeLifecycleEvent(
    db,
    session,
    session.lastSequence + 1,
    "session.realtime.ended",
    {
      realtimeId: ended.id,
      operationId: ended.operationId,
      reason,
      version: ended.version,
      connectionEpoch: ended.connectionEpoch,
    },
    now,
  );
  await flushSessionRealtimeTranscriptTailInTransaction(db, {
    accountId: session.accountId,
    workspaceId: session.workspaceId,
    sessionId: session.id,
    realtimeId: ended.id,
    ownerSubjectId: ended.ownerSubjectId,
    ownerSubjectLabel: owner.ownerSubjectLabel,
    appActionGrant: owner.appActionGrant,
    limitedCredential: owner.limitedCredential,
    inheritAppActionGrant: owner.inheritAppActionGrant ?? true,
    now,
  });
  const workflowWakeRevision = await registerNormalModeWake(db, session, `realtime_${reason}`);
  const [refreshedSession] = await selectSequencedSessionRows(db, session.workspaceId, [
    session.id,
  ]);
  if (!refreshedSession) throw new Error("Realtime session disappeared while ending mode");
  return {
    mode: mapRealtimeMode(ended),
    eventId: event.id,
    workflowWakeRevision,
    session: refreshedSession,
  };
}

async function lockRealtimeSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{
  session: SessionRow;
  control: Awaited<ReturnType<typeof evaluateSessionControl>>;
}> {
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId,
    controlLock: "share",
    sessionIds: [sessionId],
  });
  const session = locks.sessions[0];
  if (!session) {
    throw new SessionRealtimeConflictError("REALTIME_NOT_FOUND", "Session not found");
  }
  const control = await evaluateSessionControl(db, workspaceId, sessionId, {
    workspaceControl: locks.control ?? undefined,
  });
  return { session, control };
}

function assertRealtimeAdmission(session: SessionRow): void {
  if (session.status === "cancelled") {
    throw new SessionRealtimeConflictError(
      "SESSION_CANCELLED",
      "Cancelled session cannot enter realtime mode",
    );
  }
}

async function loadIncomingCall(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    ownerSubjectId: string;
    incomingCall: { callId: string; device: string };
  },
) {
  const [call] = await db
    .select()
    .from(schema.agentCalls)
    .where(
      and(
        eq(schema.agentCalls.id, input.incomingCall.callId),
        eq(schema.agentCalls.accountId, input.accountId),
        eq(schema.agentCalls.workspaceId, input.workspaceId),
        eq(schema.agentCalls.sessionId, input.sessionId),
        eq(schema.agentCalls.calleeSubjectId, input.ownerSubjectId),
      ),
    )
    .for("update")
    .limit(1);
  if (!call)
    throw new SessionRealtimeConflictError("REALTIME_NOT_FOUND", "Incoming call not found");
  return call;
}

export async function beginSessionRealtimeInTransaction(
  db: SessionActivityDatabase,
  input: BeginSessionRealtimeInput,
): Promise<SessionRealtimeMutationResult> {
  const now = input.now ?? new Date();
  let { session, control } = await lockRealtimeSession(db, input.workspaceId, input.sessionId);
  if (session.accountId !== input.accountId) {
    throw new SessionRealtimeConflictError("REALTIME_NOT_FOUND", "Session not found");
  }

  await endSessionRealtimePreparationsInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    expiredBefore: now,
    reason: "lease_expired",
    now,
  });

  let active = await loadActiveRowForUpdate(db, input.workspaceId, input.sessionId);
  const eventIds: string[] = [];
  let workflowWakeRevision: number | null = null;
  if (active && active.leaseExpiresAt <= now) {
    const expired = await endWithEvent(db, session, active, "lease_expired", now);
    session = expired.session;
    eventIds.push(expired.eventId);
    workflowWakeRevision = expired.workflowWakeRevision;
    active = null;
  }

  const [operation] = await db
    .select()
    .from(schema.sessionRealtimeModes)
    .where(
      and(
        eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
        eq(schema.sessionRealtimeModes.operationId, input.operationId),
      ),
    )
    .limit(1);
  if (operation) {
    assertOwner(operation, input);
    if (
      operation.model !== input.model ||
      operation.incomingCallId !== (input.incomingCall?.callId ?? null) ||
      operation.incomingCallDevice !== (input.incomingCall?.device ?? null)
    ) {
      throw new SessionRealtimeConflictError(
        "REALTIME_OWNER_MISMATCH",
        "Realtime operation was already used with different input",
      );
    }
    if (operation.state === "preparing" && input.incomingCall?.answered) {
      const call = await loadIncomingCall(db, { ...input, incomingCall: input.incomingCall });
      if (
        call.state !== "answered" ||
        call.answeredBy !== input.incomingCall.device ||
        (call.realtimeId && call.realtimeId !== operation.id) ||
        operation.leaseExpiresAt <= now
      ) {
        throw new SessionRealtimeConflictError(
          "REALTIME_NOT_ACTIVE",
          "Incoming call was not answered on this phone",
        );
      }
      if (active || control.state !== "active") {
        throw new SessionRealtimeConflictError(
          "REALTIME_ACTIVE",
          "Session cannot accept this prepared call",
        );
      }
      assertRealtimeAdmission(session);
      const [promoted] = await db
        .update(schema.sessionRealtimeModes)
        .set({
          state: "active",
          version: operation.version + 1,
          startedAt: now,
          lastHeartbeatAt: now,
          leaseExpiresAt: leaseExpiry(now, input.leaseMs),
          updatedAt: now,
          ...(input.limitedCredential ? { limitedCredential: true } : {}),
        })
        .where(eq(schema.sessionRealtimeModes.id, operation.id))
        .returning();
      if (!promoted) throw new Error("Failed to accept incoming realtime mode");
      await endSessionRealtimePreparationsInTransaction(db, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        callId: call.id,
        exceptModeId: promoted.id,
        reason: "browser_unload",
        now,
      });
      return publishStartedRealtimeMode(db, input, promoted, session, now, eventIds);
    }
    return {
      mode: mapRealtimeMode(operation),
      replay: true,
      eventIds,
      workflowWakeRevision,
    };
  }
  if (active) {
    throw new SessionRealtimeConflictError(
      "REALTIME_ACTIVE",
      "Session already has an active realtime owner",
    );
  }
  if (control.state !== "active") {
    throw new SessionRealtimeConflictError(
      "CONTROL_NOT_ACTIVE",
      "Session control must be active before realtime starts",
    );
  }
  assertRealtimeAdmission(session);

  const incomingCall = input.incomingCall
    ? await loadIncomingCall(db, { ...input, incomingCall: input.incomingCall })
    : null;
  if (
    incomingCall &&
    (incomingCall.realtimeId ||
      (incomingCall.state !== "ringing" &&
        !(
          incomingCall.state === "answered" &&
          incomingCall.answeredBy === input.incomingCall!.device
        )) ||
      incomingCall.ringUntil <= now)
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_NOT_ACTIVE",
      "Incoming call is no longer ringing",
    );
  }

  const [row] = await db
    .insert(schema.sessionRealtimeModes)
    .values({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      operationId: input.operationId,
      ownerSubjectId: input.ownerSubjectId,
      browserInstanceId: input.browserInstanceId,
      ownerKeyHash: hashOwnerKey(input.ownerKey),
      personalConnectionDelegations: McpPersonalConnectionDelegations.parse(
        input.personalConnectionDelegations ?? [],
      ),
      mcpAccountBindings: parseAcceptedMcpAccountBindings(input.mcpAccountBindings),
      connectionAccountIntent: parseConnectionAccountIntent(input.connectionAccountIntent),
      ...(input.limitedCredential ? { limitedCredential: true } : {}),
      model: input.model,
      state: incomingCall ? "preparing" : "active",
      incomingCallId: input.incomingCall?.callId,
      incomingCallDevice: input.incomingCall?.device,
      version: 1,
      connectionEpoch: 1,
      leaseExpiresAt: incomingCall ? incomingCall.ringUntil : leaseExpiry(now, input.leaseMs),
      lastHeartbeatAt: now,
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!row) throw new Error("Failed to start realtime mode");
  if (incomingCall) {
    return { mode: mapRealtimeMode(row), replay: false, eventIds, workflowWakeRevision };
  }
  return publishStartedRealtimeMode(db, input, row, session, now, eventIds);
}

async function publishStartedRealtimeMode(
  db: SessionActivityDatabase,
  input: BeginSessionRealtimeInput,
  row: RealtimeRow,
  session: SessionRow,
  now: Date,
  eventIds: string[],
): Promise<SessionRealtimeMutationResult> {
  const event = await appendRealtimeLifecycleEvent(
    db,
    session,
    session.lastSequence + 1,
    "session.realtime.started",
    {
      realtimeId: row.id,
      operationId: row.operationId,
      model: row.model,
      version: row.version,
      connectionEpoch: row.connectionEpoch,
      leaseExpiresAt: row.leaseExpiresAt.toISOString(),
    },
    now,
  );
  eventIds.push(event.id);
  const mirrorAnsweredCall = async () => {
    const answeredCall = await claimAnsweredAgentCallForRealtimeInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      calleeSubjectId: input.ownerSubjectId,
      realtimeId: row.id,
      callId: input.incomingCall?.callId,
    });
    if (answeredCall) {
      // The agent's name and the chat title are separate. On a teammate
      // call the stored caller label names the person the agent represents.
      const [agent] = session.agentId
        ? await db
            .select({ name: schema.agents.name })
            .from(schema.agents)
            .where(
              and(
                eq(schema.agents.workspaceId, input.workspaceId),
                eq(schema.agents.id, session.agentId),
              ),
            )
            .limit(1)
        : [];
      const teammate = answeredCall.callerSubjectId !== null;
      await mirrorSessionRealtimeContextInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: row.id,
        sourceKind: "agent_call",
        sourceId: answeredCall.id,
        channel: "speakable",
        text: renderRealtimeAgentCallContext({
          reason: answeredCall.reason,
          caller: {
            agentName: agent?.name,
            chatTitle: teammate ? session.title : (answeredCall.callerLabel ?? session.title),
            onBehalfOf: teammate ? answeredCall.callerLabel : null,
          },
        }),
        payload: { callId: answeredCall.id, trigger: "realtime_start" },
        now,
      });
    }
  };
  // A prepared mode reserves sequence one for its opening. Ordinary starts
  // preserve their existing human-input-before-opening delivery order.
  if (row.incomingCallId) await mirrorAnsweredCall();
  const pendingHumanInputs = await db
    .select({
      id: schema.sessionHumanInputRequests.id,
      turnId: schema.sessionHumanInputRequests.turnId,
      questions: schema.sessionHumanInputRequests.questions,
      allowSkip: schema.sessionHumanInputRequests.allowSkip,
      expiresAt: schema.sessionHumanInputRequests.expiresAt,
    })
    .from(schema.sessionHumanInputRequests)
    .where(
      and(
        eq(schema.sessionHumanInputRequests.accountId, input.accountId),
        eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
        eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
        eq(schema.sessionHumanInputRequests.status, "pending"),
        or(
          isNull(schema.sessionHumanInputRequests.expiresAt),
          gt(schema.sessionHumanInputRequests.expiresAt, now),
        ),
      ),
    )
    .orderBy(
      asc(schema.sessionHumanInputRequests.createdAt),
      asc(schema.sessionHumanInputRequests.id),
    );
  if (pendingHumanInputs.length > 0) {
    const sourceTurnIds = new Set(pendingHumanInputs.map((request) => request.turnId));
    await mirrorSessionRealtimeContextInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      realtimeId: row.id,
      sourceKind: "human_input_request",
      sourceId: `startup:${pendingHumanInputs.map((request) => request.id).join(":")}`,
      turnId: sourceTurnIds.size === 1 ? pendingHumanInputs[0]!.turnId : null,
      channel: "speakable",
      text: renderRealtimeHumanInputRequestContext({ requests: pendingHumanInputs }),
      payload: {
        status: "waiting_for_user",
        requestIds: pendingHumanInputs.map((request) => request.id),
        trigger: "realtime_start",
      },
      now,
    });
  }
  // Tool calls already waiting for the person's approval, as their cards show.
  if (session.activeTurnId) {
    const pendingApprovals = await loadPendingRealtimeToolApprovalsInTransaction(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: session.activeTurnId,
    });
    if (pendingApprovals) {
      await mirrorRealtimeToolApprovalRequestsInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: row.id,
        turnId: session.activeTurnId,
        approvals: pendingApprovals.approvals,
        sourceEventId: pendingApprovals.sourceEventId,
        trigger: "realtime_start",
        now,
      });
    }
  }
  if (!row.incomingCallId) await mirrorAnsweredCall();
  return {
    mode: mapRealtimeMode(row),
    replay: false,
    eventIds,
    workflowWakeRevision: null,
  };
}

async function loadOwnedRealtimeRow(
  db: Database,
  input: Omit<RenewSessionRealtimeInput, "expectedVersion">,
): Promise<RealtimeRow> {
  const [row] = await db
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
  if (!row) {
    throw new SessionRealtimeConflictError("REALTIME_NOT_FOUND", "Realtime mode not found");
  }
  assertOwner(row, input);
  return row;
}

/**
 * Fence a provider connection to the exact active authenticated browser owner.
 * The caller must finish this transaction before contacting the provider; owner
 * proof is authorization material and must never cross that boundary.
 */
export async function assertSessionRealtimeOwnerInTransaction(
  db: Database,
  input: AssertSessionRealtimeOwnerInput,
): Promise<SessionRealtimeMode> {
  const now = input.now ?? new Date();
  await lockRealtimeSession(db, input.workspaceId, input.sessionId);
  const row = await loadOwnedRealtimeRow(db, input);
  if ((row.state !== "active" && row.state !== "preparing") || row.leaseExpiresAt <= now) {
    throw new SessionRealtimeConflictError(
      "REALTIME_NOT_ACTIVE",
      "Realtime mode is no longer active",
    );
  }
  if (row.state === "preparing") {
    const call = await loadIncomingCall(db, {
      ...input,
      accountId: row.accountId,
      incomingCall: { callId: row.incomingCallId!, device: row.incomingCallDevice! },
    });
    if (
      call.state !== "ringing" &&
      !(call.state === "answered" && call.answeredBy === row.incomingCallDevice)
    ) {
      throw new SessionRealtimeConflictError(
        "REALTIME_NOT_ACTIVE",
        "Incoming call is no longer available on this phone",
      );
    }
  }
  if (row.version !== input.expectedVersion) {
    throw new SessionRealtimeConflictError(
      "REALTIME_VERSION_CHANGED",
      "Realtime lease version changed",
    );
  }
  return mapRealtimeMode(row);
}

/**
 * Close a replacement connection the owner dropped before using it, so it
 * stops counting as open. The connection carrying the call is never closed
 * here. The lease version is not checked: a heartbeat may be renewing the call
 * at the same moment, and this changes nothing about the call itself.
 */
export async function releaseSessionRealtimeConnectionInTransaction(
  db: Database,
  input: ReleaseSessionRealtimeConnectionInput,
): Promise<{ mode: SessionRealtimeMode; replay: boolean }> {
  const now = input.now ?? new Date();
  await lockRealtimeSession(db, input.workspaceId, input.sessionId);
  const mode = mapRealtimeMode(await loadOwnedRealtimeRow(db, input));
  const connections = schema.sessionRealtimeConnections;
  const [connection] = await db
    .select({ operationId: connections.operationId, state: connections.state })
    .from(connections)
    .where(
      and(
        eq(connections.workspaceId, input.workspaceId),
        eq(connections.realtimeId, input.realtimeId),
        eq(connections.id, input.connectionId),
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
  if (connection.operationId !== input.operationId) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection claim changed",
    );
  }
  if (connection.state === "closed") return { mode, replay: true };
  if (connection.state !== "ready") {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_STATE_CHANGED",
      "Only an unused replacement connection can be released",
    );
  }
  await db
    .update(connections)
    .set({ state: "closed", closedAt: now, updatedAt: now })
    .where(eq(connections.id, input.connectionId));
  return { mode, replay: false };
}

export async function renewSessionRealtimeInTransaction(
  db: SessionActivityDatabase,
  input: RenewSessionRealtimeInput,
): Promise<RenewSessionRealtimeResult> {
  const now = input.now ?? new Date();
  const { session } = await lockRealtimeSession(db, input.workspaceId, input.sessionId);
  const row = await loadOwnedRealtimeRow(db, input);
  if (row.state === "ended") {
    return {
      mode: mapRealtimeMode(row),
      replay: true,
      eventIds: [],
      workflowWakeRevision: null,
      expired: row.endReason === "lease_expired",
    };
  }
  if (row.version !== input.expectedVersion) {
    throw new SessionRealtimeConflictError(
      "REALTIME_VERSION_CHANGED",
      "Realtime lease version changed",
    );
  }
  if (row.state === "preparing") {
    if (row.leaseExpiresAt <= now) {
      const ended = await endSessionRealtimeInTransaction(db, {
        ...input,
        reason: "browser_unload",
      });
      return { ...ended, expired: true };
    }
    // Preparation cannot extend the ringing deadline or pause normal chat work.
    return {
      mode: mapRealtimeMode(row),
      replay: false,
      eventIds: [],
      workflowWakeRevision: null,
      expired: false,
    };
  }
  if (row.leaseExpiresAt <= now) {
    const expired = await endWithEvent(db, session, row, "lease_expired", now);
    return {
      mode: expired.mode,
      replay: false,
      eventIds: [expired.eventId],
      workflowWakeRevision: expired.workflowWakeRevision,
      expired: true,
    };
  }
  if (input.extendLease === false) {
    // Out of credits, the call still runs until it drains: keep the video
    // record current so those minutes are billed at the right rate.
    const videoIntervals = nextSessionRealtimeVideoIntervals(
      row.videoIntervals,
      input.videoActive,
      now,
    );
    if (videoIntervalsChanged(row.videoIntervals, videoIntervals)) {
      await db
        .update(schema.sessionRealtimeModes)
        .set({ videoIntervals })
        .where(eq(schema.sessionRealtimeModes.id, row.id));
    }
    return {
      mode: mapRealtimeMode(row),
      replay: false,
      eventIds: [],
      workflowWakeRevision: null,
      expired: false,
    };
  }
  const [renewed] = await db
    .update(schema.sessionRealtimeModes)
    .set({
      version: row.version + 1,
      leaseExpiresAt: leaseExpiry(now, input.leaseMs),
      lastHeartbeatAt: now,
      updatedAt: now,
      ...(input.videoActive === undefined
        ? {}
        : {
            videoIntervals: nextSessionRealtimeVideoIntervals(
              row.videoIntervals,
              input.videoActive,
              now,
            ),
          }),
    })
    .where(
      and(
        eq(schema.sessionRealtimeModes.id, row.id),
        eq(schema.sessionRealtimeModes.state, "active"),
        eq(schema.sessionRealtimeModes.version, row.version),
      ),
    )
    .returning();
  if (!renewed) {
    throw new SessionRealtimeConflictError(
      "REALTIME_VERSION_CHANGED",
      "Realtime lease version changed",
    );
  }
  return {
    mode: mapRealtimeMode(renewed),
    replay: false,
    eventIds: [],
    workflowWakeRevision: null,
    expired: false,
  };
}

export async function endSessionRealtimeInTransaction(
  db: SessionActivityDatabase,
  input: EndSessionRealtimeInput,
): Promise<SessionRealtimeMutationResult> {
  const now = input.now ?? new Date();
  const { session } = await lockRealtimeSession(db, input.workspaceId, input.sessionId);
  const row = await loadOwnedRealtimeRow(db, input);
  if (row.state === "ended") {
    return {
      mode: mapRealtimeMode(row),
      replay: true,
      eventIds: [],
      workflowWakeRevision: null,
    };
  }
  if (row.version !== input.expectedVersion) {
    throw new SessionRealtimeConflictError(
      "REALTIME_VERSION_CHANGED",
      "Realtime lease version changed",
    );
  }
  const reason: SessionRealtimeEndReason =
    row.leaseExpiresAt <= now ? "lease_expired" : input.reason;
  if (row.state === "preparing") {
    const ended = await endRow(db, row, reason, now);
    await db
      .update(schema.sessionRealtimeConnections)
      .set({ state: "closed", closedAt: now, updatedAt: now })
      .where(
        and(
          eq(schema.sessionRealtimeConnections.realtimeId, row.id),
          inArray(schema.sessionRealtimeConnections.state, ["negotiating", "ready", "active"]),
        ),
      );
    return {
      mode: mapRealtimeMode(ended),
      replay: false,
      eventIds: [],
      workflowWakeRevision: null,
    };
  }
  const ended = await endWithEvent(db, session, row, reason, now, input);
  return {
    mode: ended.mode,
    replay: false,
    eventIds: [ended.eventId],
    workflowWakeRevision: ended.workflowWakeRevision,
  };
}

/** Lazily settle an expired voice lease under the canonical session lock. */
export async function settleExpiredSessionRealtimeInTransaction(
  db: SessionActivityDatabase,
  session: SessionRow,
  now = new Date(),
): Promise<SessionRow> {
  await endSessionRealtimePreparationsInTransaction(db, {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    expiredBefore: now,
    reason: "lease_expired",
    now,
  });
  const row = await loadActiveRowForUpdate(db, session.workspaceId, session.id);
  if (!row || row.leaseExpiresAt > now) return session;
  const expired = await endWithEvent(db, session, row, "lease_expired", now);
  return expired.session;
}

/**
 * End the chat's voice session because the chat became Only me: whoever
 * started it, its delegations and account bindings stop applying. An
 * already-expired lease ends as `lease_expired`, exactly as it would lazily,
 * but its hand-off gets no app-action access either.
 * Callers hold the session-event write locks.
 */
export async function endSessionRealtimeForPrivateTransitionInTransaction(
  db: SessionActivityDatabase,
  session: SessionRow,
  now = new Date(),
): Promise<{ eventId: string; workflowWakeRevision: number } | null> {
  await endSessionRealtimePreparationsInTransaction(db, {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    reason: "authority_revoked",
    now,
  });
  const row = await loadActiveRowForUpdate(db, session.workspaceId, session.id);
  if (!row) return null;
  const ended = await endWithEvent(
    db,
    session,
    row,
    row.leaseExpiresAt <= now ? "lease_expired" : "authority_revoked",
    now,
    { inheritAppActionGrant: false },
  );
  return { eventId: ended.eventId, workflowWakeRevision: ended.workflowWakeRevision };
}
