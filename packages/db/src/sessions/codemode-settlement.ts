import type { AttemptToolResult, SessionEvent } from "@opengeni/contracts";
import { adoptCodemodeApproval } from "../codemode-approvals";
import {
  completeCodemodeOperationInTransaction,
  failCodemodeOperationInTransaction,
} from "../codemode-operations";
import { type Database, withSessionActivityRlsContext } from "../database";
import {
  appendSessionEventsForTurnAttempt,
  mutateAndAppendSessionEventsForTurnAttempt,
} from "./event-append";

export type SettleCodemodeOperationWithOutputInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  operationId: string;
  claimId: string;
  producerId: string;
  /**
   * What the stored `agent.toolCall.output` event shows, when it differs from
   * what the program reads back (saved secret values redacted for the
   * timeline; the operation keeps the real result).
   */
  eventOutput?: AttemptToolResult;
  settlement:
    | { state: "completed"; result: AttemptToolResult }
    | {
        state: "failed" | "outcome_unknown";
        errorCode: string;
        errorMessage: string;
      };
};

/**
 * The Codemode terminal journal row and its visible tool-call output are one
 * PostgreSQL commit. A worker crash can lose only live NATS fanout, which the
 * ordinary durable event replay repairs; it cannot leave a completed call
 * permanently spinning in the timeline.
 */
export async function adoptCodemodeApprovalWithOutput(
  db: Database,
  input: Parameters<typeof adoptCodemodeApproval>[1],
) {
  const events: SessionEvent[] = [];
  const operation = await withSessionActivityRlsContext(db, input, (scoped) =>
    adoptCodemodeApproval(scoped, input, async (tx, terminal) => {
      const appended = await appendSessionEventsForTurnAttempt(
        tx,
        input.workspaceId,
        input.sessionId,
        input.turnId,
        input.executionGeneration,
        input.attemptId,
        [
          {
            type: "agent.toolCall.output",
            clientEventId: `opengeni:codemode-terminal:${terminal.operationId}`,
            turnId: input.turnId,
            turnGeneration: input.executionGeneration,
            turnAttemptId: input.attemptId,
            producerId: terminal.caller.subjectId,
            payload: {
              id: terminal.operationId,
              origin: "codemode",
              subjectId: terminal.caller.subjectId,
              error: true,
              output: {
                isError: true,
                content: [
                  { type: "text", text: terminal.errorMessage ?? "Action ended before execution." },
                ],
                _meta: { codemodeState: terminal.state, errorCode: terminal.errorCode },
              },
            },
          },
        ],
      );
      if (!appended.accepted) throw new Error("Continuation lost its execution fence");
      events.push(...appended.events);
    }),
  );
  return { operation, events };
}

/** The tool output a settled Codemode call's `agent.toolCall.output` event shows. */
export function codemodeSettlementOutput(
  settlement: SettleCodemodeOperationWithOutputInput["settlement"],
): AttemptToolResult {
  return settlement.state === "completed"
    ? settlement.result
    : {
        content: [
          {
            type: "text",
            text: settlement.errorMessage.slice(0, 4_096),
          },
        ],
        isError: true,
        _meta: {
          codemodeState: settlement.state,
          errorCode: settlement.errorCode.slice(0, 128),
        },
      };
}

export async function settleCodemodeOperationWithOutput(
  db: Database,
  input: SettleCodemodeOperationWithOutputInput,
): Promise<{ committed: boolean; events: SessionEvent[]; accepted: boolean }> {
  const settlement = input.settlement;
  const failed = settlement.state !== "completed";
  const output = codemodeSettlementOutput(settlement);
  const result = await mutateAndAppendSessionEventsForTurnAttempt(
    db,
    input.workspaceId,
    input.sessionId,
    input.turnId,
    input.executionGeneration,
    input.attemptId,
    [
      {
        type: "agent.toolCall.output",
        turnId: input.turnId,
        turnGeneration: input.executionGeneration,
        turnAttemptId: input.attemptId,
        producerId: input.producerId,
        payload: {
          id: input.operationId,
          output: input.eventOutput ?? output,
          ...(failed ? { error: true } : {}),
          origin: "codemode",
          subjectId: input.producerId,
        },
      },
    ],
    {
      rowProjection: "event",
      mutate: async (tx) =>
        settlement.state === "completed"
          ? await completeCodemodeOperationInTransaction(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              attemptId: input.attemptId,
              operationId: input.operationId,
              claimId: input.claimId,
              result: settlement.result,
            })
          : await failCodemodeOperationInTransaction(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              attemptId: input.attemptId,
              operationId: input.operationId,
              claimId: input.claimId,
              state: settlement.state,
              errorCode: settlement.errorCode,
              errorMessage: settlement.errorMessage,
            }),
    },
  );
  return {
    committed: result.mutationApplied,
    events: result.events,
    accepted: result.accepted,
  };
}
