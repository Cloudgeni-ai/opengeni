import {
  type SessionTurn,
  TurnExecutionPolicyV1,
  metadataWithTurnExecutionPolicyV1,
  readTurnExecutionPolicyV1,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import {
  type TurnAttemptFenceRejectReason,
  lockTurnAttemptWriteFenceTx,
} from "../session-attempt-fence";
import { mapSessionTurn } from "../session-turn-mapping";

export type InstallOrReadTurnExecutionPolicyForAttemptResult =
  | {
      accepted: true;
      installed: boolean;
      policy: TurnExecutionPolicyV1;
      turn: SessionTurn;
    }
  | {
      accepted: false;
      reason: TurnAttemptFenceRejectReason;
    };

/**
 * Freeze a legacy turn's execution identity at its first admitted attempt, or
 * return the policy already accepted for this logical turn. The exact active
 * attempt owns this mutation; malformed present metadata fails closed and a
 * replay never replaces an existing valid policy.
 */
export async function installOrReadTurnExecutionPolicyForAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
    policyForAbsent: TurnExecutionPolicyV1;
  },
): Promise<InstallOrReadTurnExecutionPolicyForAttemptResult> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.executionGeneration,
          attemptId: input.attemptId,
        });
        if (!fence.allowed) {
          return { accepted: false as const, reason: fence.reason };
        }

        const existing = readTurnExecutionPolicyV1(fence.turn.metadata);
        if (existing.kind === "valid") {
          return {
            accepted: true as const,
            installed: false,
            policy: existing.policy,
            turn: mapSessionTurn(fence.turn),
          };
        }

        const policy = TurnExecutionPolicyV1.parse(input.policyForAbsent);
        const [updated] = await tx
          .update(schema.sessionTurns)
          .set({
            metadata: metadataWithTurnExecutionPolicyV1(fence.turn.metadata, policy),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.sessionId, input.sessionId),
              eq(schema.sessionTurns.id, input.turnId),
              eq(schema.sessionTurns.status, "running"),
              eq(schema.sessionTurns.executionGeneration, input.executionGeneration),
              eq(schema.sessionTurns.activeAttemptId, input.attemptId),
            ),
          )
          .returning();
        if (!updated) {
          throw new Error("Turn execution policy owner changed while its row was locked");
        }
        return {
          accepted: true as const,
          installed: true,
          policy,
          turn: mapSessionTurn(updated),
        };
      }),
  );
}
