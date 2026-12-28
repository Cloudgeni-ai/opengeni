import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { evaluateSessionControl } from "../session-control/effective-control";
import { sessionRealtimeIsActiveInTransaction } from "../session-realtime";

export type SessionWorkflowWake = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  temporalWorkflowId: string;
  wakeRevision: number;
  interruptionRequested: boolean;
};

/**
 * Record a new workflow nudge in the same transaction as the state mutation
 * that made it necessary. Concurrent producers serialize on the one
 * per-session row and each receive the exact committed revision they own.
 */
export async function enqueueSessionWorkflowWakeInTransaction(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    temporalWorkflowId: string;
    reason: string;
    notBefore?: Date;
    controlRequested?: boolean;
  },
): Promise<number> {
  const now = new Date();
  const nextAttemptAt = input.notBefore ?? now;
  const [row] = await tx
    .insert(schema.sessionWorkflowWakeOutbox)
    .values({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      temporalWorkflowId: input.temporalWorkflowId,
      controlRevision: input.controlRequested ? 1 : 0,
      reason: input.reason,
      nextAttemptAt,
    })
    .onConflictDoUpdate({
      target: schema.sessionWorkflowWakeOutbox.sessionId,
      set: {
        temporalWorkflowId: input.temporalWorkflowId,
        wakeRevision: sql`${schema.sessionWorkflowWakeOutbox.wakeRevision} + 1`,
        controlRevision: input.controlRequested
          ? sql`${schema.sessionWorkflowWakeOutbox.wakeRevision} + 1`
          : sql`${schema.sessionWorkflowWakeOutbox.controlRevision}`,
        reason: input.reason,
        attempts: 0,
        // Coalescing a delayed retry must never postpone an undelivered wake
        // owned by another producer. Once every prior revision is delivered,
        // however, this is a new obligation and must honor its own deadline;
        // retaining the old (usually past) deadline would defeat backoff.
        nextAttemptAt: sql`case
          when ${schema.sessionWorkflowWakeOutbox.wakeRevision}
            > ${schema.sessionWorkflowWakeOutbox.deliveredRevision}
          then least(
            ${schema.sessionWorkflowWakeOutbox.nextAttemptAt},
            ${nextAttemptAt.toISOString()}::timestamptz
          )
          else ${nextAttemptAt.toISOString()}::timestamptz
        end`,
        lastError: null,
        updatedAt: now,
      },
    })
    .returning({ wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision });
  if (!row) throw new Error(`Failed to enqueue workflow wake for session ${input.sessionId}`);
  return row.wakeRevision;
}

/** Standalone transactional producer for operations not already in a DB txn. */
export async function enqueueSessionWorkflowWake(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    temporalWorkflowId: string;
    reason: string;
    notBefore?: Date;
    controlRequested?: boolean;
  },
): Promise<number> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await enqueueSessionWorkflowWakeInTransaction(scopedDb, input),
  );
}

/**
 * Re-deliver already-committed session work only when admission currently
 * allows this session to run. The workspace-then-session lock order matches
 * every Pause/Resume producer, so a retry cannot race around either gate.
 */
export async function enqueueSessionWorkflowWakeIfRunnable(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    temporalWorkflowId: string;
    reason: string;
    notBefore?: Date;
    controlRequested?: boolean;
  },
): Promise<number | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const effectiveControl = await evaluateSessionControl(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
          { lock: "share" },
        );
        const [workspace] = await tx
          .select()
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, input.workspaceId))
          .for("update")
          .limit(1);
        const [session] = await tx
          .select()
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .for("no key update")
          .limit(1);
        if (!workspace || !session) throw new Error(`Session not found: ${input.sessionId}`);
        const realtimeActive = await sessionRealtimeIsActiveInTransaction(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
        );
        const runnable =
          session.status !== "cancelled" &&
          !realtimeActive &&
          session.activeTurnId === null &&
          effectiveControl.state === "active";
        return runnable
          ? await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, input)
          : null;
      }),
  );
}
