import type { SessionEvent } from "@opengeni/contracts";
import { eq } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  withSessionActivitySavepoint,
  withWorkspaceSessionActivityRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { type SessionCommandActor } from "../session-control/types";
import { SessionControlInvariantError } from "../session-control/errors";
import { assertAgentCommandAuthorityInTransaction } from "../session-control/agent-authority";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { transactionNow } from "../transaction-clock";
import { mapEvent } from "./event-rows";
import { assertSessionGoalFieldBytes } from "./goal-snapshots";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

/** Maximum relative duration accepted by the session-level out-of-turn wait. */
export const SESSION_INPUT_WAIT_MIN_SECONDS = 30;

export const SESSION_INPUT_WAIT_MAX_SECONDS = 7 * 24 * 60 * 60;

export const SESSION_INPUT_WAIT_REASON_MAX_BYTES = 2 * 1024;

/**
 * Agent `wait_for_input`: persist one session-owned, self-only out-of-turn
 * wait. The exact declaring turn and absolute deadline are causal authority;
 * Temporal/NATS are replaceable wake hints. A replacement attempt replaying
 * the same target-scoped operation key receives the committed result while that
 * wait still holds for its turn. Every success therefore means a wait holds for
 * the calling turn.
 */
export async function waitForSessionInputWithEvent(
  db: Database,
  workspaceId: string,
  sessionId: string,
  input: {
    reason: string;
    timeoutSeconds: number;
    command: {
      accountId: string;
      actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
      operationKey: string;
    };
  },
): Promise<{
  events: SessionEvent[];
  operationId: string;
  replay: boolean;
  waitTurnId: string;
  deadlineAt: string;
}> {
  assertSessionGoalFieldBytes(
    input.reason,
    SESSION_INPUT_WAIT_REASON_MAX_BYTES,
    "session input wait reason",
  );
  if (!input.reason.trim()) throw new Error("session input wait reason must not be empty");
  if (
    !Number.isInteger(input.timeoutSeconds) ||
    input.timeoutSeconds < SESSION_INPUT_WAIT_MIN_SECONDS ||
    input.timeoutSeconds > SESSION_INPUT_WAIT_MAX_SECONDS
  ) {
    throw new Error(
      `session input wait timeoutSeconds must be an integer between ${SESSION_INPUT_WAIT_MIN_SECONDS} and ${SESSION_INPUT_WAIT_MAX_SECONDS}`,
    );
  }
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
    withSessionActivitySavepoint(scopedDb, async (tx) => {
      const locks = await lockSessionEventWriteRows(tx, {
        workspaceId,
        controlLock: "share",
        sessionIds: [sessionId],
      });
      const session = locks.sessions[0];
      if (!locks.control || !locks.workspace || !session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const reserved = await reserveSessionCommandReceipt(tx, {
        accountId: input.command.accountId,
        workspaceId,
        actor: input.command.actor,
        action: "session.wait_for_input",
        targetSessionId: sessionId,
        targetTurnId: null,
        operationKey: input.command.operationKey,
        canonicalRequestHash: canonicalSessionCommandHash({
          reason: input.reason,
          timeoutSeconds: input.timeoutSeconds,
        }),
        identityScope: "target_operation",
      });
      // A receipt answers a retry only while the wait it registered still holds
      // for this turn. An earlier turn's receipt, or one whose wait has ended,
      // would report a wait nothing holds, so that call registers one below.
      if (reserved.replay && session.inputWaitTurnId === input.command.actor.turnId) {
        const stored = reserved.receipt.result as Record<string, unknown> | null;
        const waitTurnId = typeof stored?.["waitTurnId"] === "string" ? stored["waitTurnId"] : null;
        const deadlineAt = typeof stored?.["deadlineAt"] === "string" ? stored["deadlineAt"] : null;
        if (!waitTurnId || !deadlineAt) {
          throw new SessionControlInvariantError(
            `Session input wait receipt ${reserved.receipt.id} has no valid committed result`,
          );
        }
        if (waitTurnId === session.inputWaitTurnId) {
          return {
            events: [],
            operationId: reserved.receipt.id,
            replay: true,
            waitTurnId,
            deadlineAt,
          };
        }
      }
      await assertAgentCommandAuthorityInTransaction(tx, {
        workspaceId,
        actor: input.command.actor,
        targetSessionId: sessionId,
        action: "wait",
      });
      if (session.status === "cancelled") {
        throw new Error("cancelled sessions cannot wait for input");
      }
      if (!session.temporalWorkflowId) {
        throw new SessionControlInvariantError(
          `Session ${sessionId} has no Temporal workflow identity`,
        );
      }
      // The first wait owns the logical turn's deadline, not a renewable lease.
      // Fresh operation keys and recovered attempts retain its receipt facts.
      if (session.inputWaitTurnId === input.command.actor.turnId && session.inputWaitUntil) {
        const deadlineAt = session.inputWaitUntil.toISOString();
        await updateSessionCommandReceiptResult(tx, reserved.receipt.id, {
          result: {
            waitTurnId: session.inputWaitTurnId,
            deadlineAt,
            reason: session.inputWaitReason,
          },
        });
        return {
          events: [],
          operationId: reserved.receipt.id,
          replay: false,
          waitTurnId: session.inputWaitTurnId,
          deadlineAt,
        };
      }

      const now = await transactionNow(tx);
      const deadline = new Date(now.getTime() + input.timeoutSeconds * 1000);
      const deadlineAt = deadline.toISOString();
      const [event] = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              turnId: input.command.actor.turnId,
              turnGeneration: input.command.actor.executionGeneration,
              turnAttemptId: input.command.actor.attemptId,
              turnAssociation: "current",
              sequence: session.lastSequence + 1,
              type: "session.wait.started",
              payload: {
                waitTurnId: input.command.actor.turnId,
                deadlineAt,
                reason: input.reason,
                actor: "agent",
              },
              occurredAt: now,
            },
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      if (!event) throw new Error("Failed to append session.wait.started event");
      await tx
        .update(schema.sessions)
        .set({
          inputWaitTurnId: input.command.actor.turnId,
          inputWaitUntil: deadline,
          inputWaitReason: input.reason,
          inputWaitSetAt: now,
          updatedAt: now,
        })
        .where(eq(schema.sessions.id, sessionId));
      await enqueueSessionWorkflowWakeInTransaction(tx, {
        accountId: session.accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: session.temporalWorkflowId,
        reason: "session_input_wait_deadline",
        notBefore: deadline,
      });
      await updateSessionCommandReceiptResult(tx, reserved.receipt.id, {
        result: {
          eventId: event.id,
          waitTurnId: input.command.actor.turnId,
          deadlineAt,
          reason: input.reason,
        },
      });
      return {
        events: [mapEvent(event)],
        operationId: reserved.receipt.id,
        replay: false,
        waitTurnId: input.command.actor.turnId,
        deadlineAt,
      };
    }),
  );
}
