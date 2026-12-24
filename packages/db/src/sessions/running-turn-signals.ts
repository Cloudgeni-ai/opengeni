import { sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withSessionActivityRlsContext } from "../database";

export type RunningTurnSignals = {
  attemptId: string;
  /** The attempt was interrupted or no longer runs its turn; its writes are refused. */
  ended: boolean;
  /**
   * Something waits in the chat that may be a Steer for this turn. Only
   * `hasPendingSteerForTurn` decides; it is never true when this is false.
   */
  mayHaveSteer: boolean;
};

/**
 * One read for all the attempts a worker runs in a workspace, in place of one
 * poll per turn. An attempt whose claim has not committed yet has no row here.
 */
export async function readRunningTurnSignals(
  db: Database,
  input: { accountId: string; workspaceId: string; attemptIds: string[] },
): Promise<RunningTurnSignals[]> {
  if (input.attemptIds.length === 0) return [];
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await rawRows<RunningTurnSignals>(
        scopedDb,
        sql`select attempt.id as "attemptId",
            attempt.state = 'closed'
              or turn.active_attempt_id is distinct from attempt.id
              or exists (
                select 1 from ${schema.sessionAttemptInterruptions} interruption
                where interruption.workspace_id = attempt.workspace_id
                  and interruption.session_id = attempt.session_id
                  and interruption.attempt_id = attempt.id
                  and interruption.state in ('pending', 'delivered', 'acknowledged')
              ) as ended,
            exists (
                select 1 from ${schema.sessionTurns} waiting
                where waiting.workspace_id = attempt.workspace_id
                  and waiting.session_id = attempt.session_id
                  and waiting.status = 'queued'
                  and waiting.metadata ->> 'delivery' = 'steer'
              )
              or exists (
                select 1 from ${schema.sessionSystemUpdates} waiting
                where waiting.workspace_id = attempt.workspace_id
                  and waiting.session_id = attempt.session_id
                  and waiting.state = 'pending'
                  and waiting.kind in ('agent_steer_instruction', 'scheduled_occurrence')
              ) as "mayHaveSteer"
          from ${schema.sessionTurnAttempts} attempt
          join ${schema.sessionTurns} turn
            on turn.workspace_id = attempt.workspace_id and turn.id = attempt.turn_id
          where attempt.workspace_id = ${input.workspaceId}
            and attempt.id = any(${sql.param(input.attemptIds)}::uuid[])`,
      ),
    // Every row is found by the attempt's or its chat's id.
    { planFamily: "agent-step" },
  );
}
