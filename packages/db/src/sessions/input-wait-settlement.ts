import type { SessionEvent } from "@opengeni/contracts";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  type SessionActivityDatabase,
  withSessionActivitySavepoint,
  withWorkspaceSessionActivityRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { SessionControlInvariantError } from "../session-control/errors";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { transactionNow } from "../transaction-clock";
import { sameSessionCausalAuthorityTx } from "./background-command-settlement";
import { mapEvent } from "./event-rows";
import { sessionInputWaitStateTx } from "./input-wait-state";
import { addSessionSystemUpdateWithSourceMutation } from "./system-updates";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

class SessionInputWaitSettlementStaleError extends Error {
  readonly name = "SessionInputWaitSettlementStaleError";
}

/** The newest person's message answered after a wait was declared. */
type SessionInputWaitAnsweredPerson = {
  turnId: string;
  messageAt: string;
  finishedAt: string;
};

/**
 * The newest human or API turn that finished after the declaring turn. Such a
 * turn leaves the wait held (`sessionInputWaitDecidingTurnSql`), so its
 * deadline still wakes the agent; the wake then says that the person was
 * already answered, instead of claiming nothing newer arrived.
 */
async function sessionInputWaitAnsweredPersonTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
  waitTurnId: string,
): Promise<SessionInputWaitAnsweredPerson | null> {
  const [row] = await db
    .select({
      turnId: schema.sessionTurns.id,
      messageAt: schema.sessionTurns.createdAt,
      finishedAt: schema.sessionTurns.finishedAt,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        inArray(schema.sessionTurns.source, ["user", "api"]),
        sql`${schema.sessionTurns.finishedAt} > (select declaring.finished_at
          from ${schema.sessionTurns} declaring
          where declaring.workspace_id = ${workspaceId} and declaring.id = ${waitTurnId})`,
      ),
    )
    .orderBy(desc(schema.sessionTurns.finishedAt), desc(schema.sessionTurns.position))
    .limit(1);
  if (!row?.finishedAt) return null;
  return {
    turnId: row.turnId,
    messageAt: row.messageAt.toISOString(),
    finishedAt: row.finishedAt.toISOString(),
  };
}

function sessionInputWaitClockText(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

/**
 * The model-facing summary of a wait timeout. Without an answered person's
 * turn it is exactly the original text. With one, it states what happened, so
 * the agent rechecks its dependency instead of announcing its answer again.
 */
function sessionInputWaitTimeoutSummary(
  reason: string,
  answered: SessionInputWaitAnsweredPerson | null,
): string {
  if (!answered) return "The wait_for_input timeout elapsed without newer input.";
  return `The wait_for_input deadline passed. A person wrote at ${sessionInputWaitClockText(
    answered.messageAt,
  )}, and you already answered in a turn that finished at ${sessionInputWaitClockText(
    answered.finishedAt,
  )}; do not repeat that answer. Recheck only what you were waiting for: ${reason}`;
}

export type SettleSessionInputWaitResult =
  | { action: "held"; events: []; workflowWakeRevision: number }
  | { action: "timeout"; events: SessionEvent[]; workflowWakeRevision: number | null }
  | { action: "superseded"; events: SessionEvent[] }
  | { action: "stale"; events: [] };

/**
 * Retire one exact durable wait. Timeout settlement atomically appends the wait
 * audit event, queues typed model input, and registers its workflow wake.
 * Supersession records only the audit boundary because the newer finished turn
 * already consumed the waking input.
 */
async function settleSessionInputWaitInActivity(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waitTurnId: string;
    disposition: "held" | "timeout" | "superseded";
  },
): Promise<SettleSessionInputWaitResult> {
  if (input.disposition === "timeout") {
    const [expected] = await db
      .select({
        inputWaitTurnId: schema.sessions.inputWaitTurnId,
        inputWaitUntil: schema.sessions.inputWaitUntil,
        inputWaitReason: schema.sessions.inputWaitReason,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (
      !expected ||
      expected.inputWaitTurnId !== input.waitTurnId ||
      !expected.inputWaitUntil ||
      !expected.inputWaitReason
    ) {
      return { action: "stale", events: [] };
    }
    const deadlineAt = expected.inputWaitUntil.toISOString();
    const reason = expected.inputWaitReason;
    const answered = await sessionInputWaitAnsweredPersonTx(
      db as unknown as Database,
      input.workspaceId,
      input.sessionId,
      input.waitTurnId,
    );
    const causalAuthority = await sameSessionCausalAuthorityTx(db as unknown as Database, {
      ...input,
      turnId: input.waitTurnId,
    });
    try {
      const result = await addSessionSystemUpdateWithSourceMutation(
        db,
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          kind: "session_wait_timeout",
          personalConnectionDelegations: causalAuthority?.personalConnectionDelegations ?? [],
          mcpAccountBindings: causalAuthority?.mcpAccountBindings ?? null,
          // Missing causal authority resolves the shared pool on insert.
          ...(causalAuthority
            ? {
                xaiProviderAccountAuthoritySnapshot:
                  causalAuthority.xaiProviderAccountAuthoritySnapshot,
                claudeProviderAccountAuthoritySnapshot:
                  causalAuthority.claudeProviderAccountAuthoritySnapshot,
                subscriptionAuthority: causalAuthority.subscriptionAuthority,
              }
            : {}),
          lineage: causalAuthority?.lineage ?? {},
          classification: "info",
          sourceId: input.waitTurnId,
          dedupeKey: `session-input-wait-timeout:${input.waitTurnId}`,
          summary: sessionInputWaitTimeoutSummary(reason, answered),
          payload: {
            type: "session_wait_timeout",
            waitTurnId: input.waitTurnId,
            deadlineAt,
            reason,
            ...(answered ? { answeredPerson: answered } : {}),
          },
        },
        async () => undefined,
        {
          prepareSource: async (tx) => {
            const locks = await lockSessionEventWriteRows(tx, {
              workspaceId: input.workspaceId,
              controlLock: "share",
              sessionIds: [input.sessionId],
            });
            const session = locks.sessions[0];
            if (
              !session ||
              session.inputWaitTurnId !== input.waitTurnId ||
              session.inputWaitUntil?.toISOString() !== deadlineAt ||
              session.inputWaitReason !== reason
            ) {
              throw new SessionInputWaitSettlementStaleError();
            }
            const state = await sessionInputWaitStateTx(
              tx,
              input.workspaceId,
              input.sessionId,
              session,
            );
            if (state.disposition !== "timeout") {
              throw new SessionInputWaitSettlementStaleError();
            }
            // The text above must describe the turns as they are now; a
            // person's turn finishing since then makes the workflow re-peek.
            const answeredNow = await sessionInputWaitAnsweredPersonTx(
              tx,
              input.workspaceId,
              input.sessionId,
              input.waitTurnId,
            );
            if (answeredNow?.turnId !== answered?.turnId) {
              throw new SessionInputWaitSettlementStaleError();
            }
            const now = await transactionNow(tx);
            const [event] = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: input.sessionId,
                    sequence: session.lastSequence + 1,
                    type: "session.wait.finished",
                    payload: {
                      waitTurnId: input.waitTurnId,
                      outcome: "timeout",
                      deadlineAt,
                      reason,
                    },
                    occurredAt: now,
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            if (!event) throw new Error("Failed to append session.wait.finished event");
            await tx
              .update(schema.sessions)
              .set({
                inputWaitTurnId: null,
                inputWaitUntil: null,
                inputWaitReason: null,
                inputWaitSetAt: null,
                updatedAt: now,
              })
              .where(eq(schema.sessions.id, input.sessionId));
            return {
              lineage: { waitTurnId: input.waitTurnId, deadlineAt },
              events: [mapEvent(event)],
            };
          },
        },
      );
      if (!result.added) return { action: "stale", events: [] };
      return {
        action: "timeout",
        events: result.events,
        workflowWakeRevision: result.workflowWakeRevision,
      };
    } catch (error) {
      if (error instanceof SessionInputWaitSettlementStaleError) {
        return { action: "stale", events: [] };
      }
      throw error;
    }
  }

  return await withSessionActivitySavepoint(db, async (tx) => {
    const locks = await lockSessionEventWriteRows(tx, {
      workspaceId: input.workspaceId,
      controlLock: "share",
      sessionIds: [input.sessionId],
    });
    const session = locks.sessions[0];
    if (!session || session.inputWaitTurnId !== input.waitTurnId) {
      return { action: "stale", events: [] } as const;
    }
    const state = await sessionInputWaitStateTx(tx, input.workspaceId, input.sessionId, session);
    if (state.disposition === "held" && input.disposition === "held") {
      if (!session.temporalWorkflowId || !session.inputWaitUntil) {
        throw new SessionControlInvariantError(
          `Session ${input.sessionId} has no durable input-wait workflow identity`,
        );
      }
      const wake = await enqueueSessionWorkflowWakeInTransaction(tx, {
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        temporalWorkflowId: session.temporalWorkflowId,
        reason: "session_input_wait_deadline",
        notBefore: session.inputWaitUntil,
      });
      return {
        action: "held",
        events: [],
        workflowWakeRevision: wake,
      } as const;
    }
    if (state.disposition !== "superseded" || input.disposition !== "superseded") {
      return { action: "stale", events: [] } as const;
    }
    const now = await transactionNow(tx);
    const [event] = await tx
      .insert(schema.sessionEvents)
      .values(
        withLosslessContentWriteVersion(
          {
            accountId: session.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            sequence: session.lastSequence + 1,
            type: "session.wait.finished",
            payload: {
              waitTurnId: input.waitTurnId,
              outcome: "input",
              deadlineAt: session.inputWaitUntil?.toISOString() ?? null,
              reason: session.inputWaitReason,
            },
            occurredAt: now,
          },
          "payload",
          "payloadCodecVersion",
        ),
      )
      .returning();
    if (!event) throw new Error("Failed to append session.wait.finished event");
    await tx
      .update(schema.sessions)
      .set({
        inputWaitTurnId: null,
        inputWaitUntil: null,
        inputWaitReason: null,
        inputWaitSetAt: null,
        updatedAt: now,
      })
      .where(eq(schema.sessions.id, input.sessionId));
    return { action: "superseded", events: [mapEvent(event)] } as const;
  });
}

export async function settleSessionInputWait(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waitTurnId: string;
    disposition: "held" | "timeout" | "superseded";
  },
): Promise<SettleSessionInputWaitResult> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, (scopedDb) =>
    settleSessionInputWaitInActivity(scopedDb, input),
  );
}
