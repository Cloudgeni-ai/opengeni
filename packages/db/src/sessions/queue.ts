import type {
  SessionMcpQueueSummary,
  SessionQueueSnapshot,
  SessionSystemUpdateKind,
  SessionTurn,
  SystemUpdateClassification,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import { fromPostgresLosslessText } from "../lossless-json";
import { scheduledRunPreclaimDenial } from "../scheduled-tasks/runs";
import { evaluateSessionControl, serializeEffectiveSessionControl } from "../session-control";
import { isSessionRealtimeDelegationTurnMetadata } from "../session-realtime-ledger";
import { mapSessionTurn, publicSessionTurn } from "../session-turn-mapping";
import { steerHeldAfterRefusal } from "../steer-order";
import { withTurnUsage } from "../turn-credit-usage";
import {
  boundedInternalUpdateEventText,
  pendingInboxReadWindow,
  planInboxBatch,
  recognizedInboxPayload,
} from "./system-update-batches";
import { personalConnectionDelegationsForTurnInTransaction } from "./turn-accounts";
import {
  latestSessionAttemptInterruption,
  passiveCommandNoticeSql,
  queuedSteerHasUnquiescedPredecessor,
} from "./work-peek";

export async function listSessionTurns(
  db: Database,
  workspaceId: string,
  sessionId: string,
  limit = 100,
): Promise<SessionTurn[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
        ),
      )
      .orderBy(asc(schema.sessionTurns.position), asc(schema.sessionTurns.createdAt))
      .limit(limit);
    const turns = await withTurnUsage(scopedDb, workspaceId, rows.map(mapSessionTurn));
    return turns.map(publicSessionTurn);
  });
}

export async function listPendingSessionTurns(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionTurn[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          inArray(schema.sessionTurns.status, ["queued", "running", "requires_action"]),
        ),
      )
      .orderBy(asc(schema.sessionTurns.position), asc(schema.sessionTurns.createdAt));
    return rows.map(mapSessionTurn);
  });
}

/** Compact MCP monitoring never needs prompt bodies or inbox attachment planning.
 * Keep the same control lock and stopping proof as the full queue projection. */
export async function getSessionQueueMonitoringSummary(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<(SessionMcpQueueSummary & Pick<SessionQueueSnapshot, "effectiveControl">) | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const effectiveControl = await evaluateSessionControl(scopedDb, workspaceId, sessionId, {
      lock: "share",
    });
    const [session] = await scopedDb
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!session) return null;
    const rows = await scopedDb
      .select({
        promptRouting: schema.sessionTurns.promptRouting,
        metadata: schema.sessionTurns.metadata,
      })
      .from(schema.sessionTurns)
      .where(sessionQueueTurnsPredicate(workspaceId, sessionId));
    const [pending] = await scopedDb
      .select({ count: sql<string>`count(*)` })
      .from(schema.sessionSystemUpdates)
      .where(sessionQueuePendingInputsPredicate(workspaceId, sessionId));
    return {
      effectiveControl: serializeEffectiveSessionControl(effectiveControl),
      queuedTurns: rows.filter(
        (row) =>
          row.promptRouting === null ||
          row.promptRouting === "queued_for_execution" ||
          steerHeldAfterRefusal(row.metadata),
      ).length,
      pendingInputs: Number(pending!.count),
      stoppingPreviousAttempt: await sessionQueueStoppingPreviousAttempt(
        scopedDb,
        workspaceId,
        sessionId,
        rows.map((row) => row.metadata),
      ),
    };
  });
}

function sessionQueueTurnsPredicate(workspaceId: string, sessionId: string) {
  return and(
    eq(schema.sessionTurns.workspaceId, workspaceId),
    eq(schema.sessionTurns.sessionId, sessionId),
    eq(schema.sessionTurns.status, "queued"),
    inArray(schema.sessionTurns.source, ["user", "api"]),
  );
}

function sessionQueuePendingInputsPredicate(workspaceId: string, sessionId: string) {
  return and(
    eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
    eq(schema.sessionSystemUpdates.sessionId, sessionId),
    eq(schema.sessionSystemUpdates.state, "pending"),
  );
}

async function sessionQueueStoppingPreviousAttempt(
  db: Database,
  workspaceId: string,
  sessionId: string,
  queuedMetadata: Record<string, unknown>[],
): Promise<boolean> {
  const latestInterruption = await latestSessionAttemptInterruption(db, workspaceId, sessionId);
  const predecessorIds = queuedMetadata
    .map(queuedSteerReplacementAttemptId)
    .filter((attemptId): attemptId is string => attemptId !== null);
  return (
    (latestInterruption !== null &&
      latestInterruption.interruptionState !== "rejected_stale" &&
      latestInterruption.quiescedAt === null) ||
    (await queuedSteerHasUnquiescedPredecessor(db, workspaceId, sessionId, predecessorIds))
  );
}

export async function getSessionQueueSnapshot(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionQueueSnapshot | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const effectiveControl = await evaluateSessionControl(scopedDb, workspaceId, sessionId, {
      lock: "share",
    });
    const [session] = await scopedDb
      .select()
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!session) return null;
    const activePersonalConnections = session.activeTurnId
      ? (
          await personalConnectionDelegationsForTurnInTransaction(
            scopedDb,
            workspaceId,
            sessionId,
            session.activeTurnId,
          )
        ).map(({ serverId, providerDomain }) => ({ serverId, providerDomain }))
      : [];
    const rows = await scopedDb
      .select()
      .from(schema.sessionTurns)
      .where(sessionQueueTurnsPredicate(workspaceId, sessionId))
      .orderBy(asc(schema.sessionTurns.position), asc(schema.sessionTurns.createdAt));
    const pendingInputs = await scopedDb
      .select()
      .from(schema.sessionSystemUpdates)
      .where(sessionQueuePendingInputsPredicate(workspaceId, sessionId))
      .orderBy(
        sql`case when ${schema.sessionSystemUpdates.kind} = 'agent_steer_instruction' then 0 else 1 end`,
        sql`case when ${schema.sessionSystemUpdates.kind} = 'agent_steer_instruction' then ${schema.sessionSystemUpdates.createdAt} end desc`,
        sql`case when ${schema.sessionSystemUpdates.kind} = 'agent_steer_instruction' then ${schema.sessionSystemUpdates.id} end desc`,
        sql`case when ${passiveCommandNoticeSql()} then 2 when ${schema.sessionSystemUpdates.kind} = 'background_command_result' then 1 else 0 end`,
        asc(schema.sessionSystemUpdates.createdAt),
        asc(schema.sessionSystemUpdates.id),
      );
    // `status=queued` is the physical worker-claim queue. Only an explicit
    // queued_for_execution admission belongs in the operator-visible queue.
    // Null remains visible during rolling deploys and for legacy rows so a
    // prompt written by an older process can never disappear from the UI. A
    // Steer held after a refused claim waits for the person, so it shows too.
    const physicalItems = rows.map(mapSessionTurn);
    const items = rows
      .filter(
        (row) =>
          row.promptRouting === null ||
          row.promptRouting === "queued_for_execution" ||
          steerHeldAfterRefusal(row.metadata),
      )
      .map(mapSessionTurn);
    const stoppingPreviousAttempt = await sessionQueueStoppingPreviousAttempt(
      scopedDb,
      workspaceId,
      sessionId,
      physicalItems.map((turn) => turn.metadata),
    );

    const hasPendingAgentSteer = pendingInputs.some(
      (update) => update.kind === "agent_steer_instruction",
    );
    const claimable = physicalItems.filter((turn) => !steerHeldAfterRefusal(turn.metadata));
    const attachmentTurn = hasPendingAgentSteer
      ? claimable.find((turn) => turn.metadata.delivery === "steer")
      : claimable[0];
    const attachmentRow = attachmentTurn
      ? rows.find((row) => row.id === attachmentTurn.id)
      : undefined;
    let nextInputBatch: typeof pendingInputs = [];
    if (attachmentRow && !isSessionRealtimeDelegationTurnMetadata(attachmentRow.metadata)) {
      const window = pendingInboxReadWindow(pendingInputs, true);
      const runIds = [...new Set(window.flatMap((update) => update.scheduledTaskRunId ?? []))];
      const runs =
        runIds.length === 0
          ? []
          : await scopedDb
              .select({
                id: schema.scheduledTaskRuns.id,
                status: schema.scheduledTaskRuns.status,
                error: schema.scheduledTaskRuns.error,
                acceptedExecutionSnapshot: schema.scheduledTaskRuns.acceptedExecutionSnapshot,
              })
              .from(schema.scheduledTaskRuns)
              .where(
                and(
                  eq(schema.scheduledTaskRuns.accountId, session.accountId),
                  eq(schema.scheduledTaskRuns.workspaceId, workspaceId),
                  eq(schema.scheduledTaskRuns.sessionId, sessionId),
                  inArray(schema.scheduledTaskRuns.id, runIds),
                ),
              );
      const runsById = new Map(runs.map((run) => [run.id, run]));
      // Preview only reads durable rejection facts. Live authority and worker
      // admission are revalidated under claim's locks and can still change.
      const candidates = window.filter(
        (update) =>
          recognizedInboxPayload(update) &&
          (!update.scheduledTaskRunId ||
            scheduledRunPreclaimDenial(runsById.get(update.scheduledTaskRunId)) === null),
      );
      nextInputBatch = (await planInboxBatch(scopedDb, session, candidates, attachmentRow)).updates;
    }
    return {
      version: session.queueVersion,
      effectiveControl: serializeEffectiveSessionControl(effectiveControl),
      activePersonalConnections,
      stoppingPreviousAttempt,
      items,
      pendingInputs: pendingInputs.map((update) => {
        // Queue labels do not expose the payload. A malformed payload remains
        // visible here until claim records its failure, without breaking reads.
        return {
          id: update.id,
          sessionId: update.sessionId,
          kind: update.kind as SessionSystemUpdateKind,
          classification: update.classification as SystemUpdateClassification,
          sourceId: boundedInternalUpdateEventText(update.sourceId, 256).text,
          summary: boundedInternalUpdateEventText(
            fromPostgresLosslessText(update.summary, update.summaryCodecVersion),
            512,
          ).text,
          createdAt: update.createdAt.toISOString(),
        };
      }),
      pendingInputAttachment:
        attachmentTurn && nextInputBatch.length > 0
          ? {
              turnId: attachmentTurn.id,
              inputIds: nextInputBatch.map((update) => update.id),
            }
          : null,
    };
  });
}

function queuedSteerReplacementAttemptId(metadata: Record<string, unknown>): string | null {
  if (metadata.delivery !== "steer") return null;
  const attemptId = metadata.replacedAttemptId;
  const interruptionCount = metadata.interruptionCount;
  if (attemptId === null && interruptionCount === 0) return null;
  if (
    typeof attemptId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attemptId) &&
    typeof interruptionCount === "number" &&
    Number.isSafeInteger(interruptionCount) &&
    interruptionCount > 0
  ) {
    return attemptId;
  }
  // The interruption ledger is authoritative. Historical or malformed display
  // metadata must not make the read-only queue projection fail.
  return null;
}
