import { sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import {
  authorizeSelectedExternalLinkTurn,
  externalLinkTurnSnapshotColumn,
} from "../external-link-work";
import { SessionControlInvariantError } from "./errors";
import type { SessionCommandActor } from "./types";
import { lockSessionEventWriteRows } from "./write-lock";

export class AgentCommandAuthorityError extends Error {
  constructor(
    readonly code:
      | "CALLER_STALE"
      | "CALLER_INTERRUPTED"
      | "TARGET_NOT_VERTICAL"
      | "SELF_STEER"
      | "PERSONAL_MACHINE_OWNER_REQUIRED",
    message: string,
  ) {
    super(message);
    this.name = "AgentCommandAuthorityError";
  }
}

export async function assertAgentCommandAuthorityInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
    targetSessionId: string;
    action:
      | "pause"
      | "resume"
      | "steer"
      | "message"
      | "goal"
      | "wait"
      | "model_settings"
      | "context";
  },
): Promise<void> {
  if (
    ["goal", "wait", "context"].includes(input.action) &&
    input.targetSessionId !== input.actor.sessionId
  ) {
    throw new SessionControlInvariantError("An agent self command must target its own session");
  }
  // Every command caller establishes the control/workspace prefix first.
  // Reusing the event-write helper here keeps cross-session actor authority on
  // the same UUID-ordered session -> exact turn -> exact attempt suffix.
  const authorityLocks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: [input.actor.sessionId, input.targetSessionId],
    turnIds: [input.actor.turnId],
    attemptIds: [input.actor.attemptId],
  });
  const lockedSessions = authorityLocks.sessions;
  const callerSession = lockedSessions.find((row) => row.id === input.actor.sessionId);
  if (!callerSession) {
    throw new AgentCommandAuthorityError("CALLER_STALE", "The calling session no longer exists");
  }
  const targetSession = lockedSessions.find((row) => row.id === input.targetSessionId);
  if (!targetSession) {
    throw new SessionControlInvariantError(`Target session not found: ${input.targetSessionId}`);
  }
  const rows = await db.execute<{
    attemptId: string;
    attemptState: string;
    attemptSessionId: string;
    attemptTurnId: string;
    executionGeneration: number;
    activeAttemptId: string | null;
    turnStatus: string;
    activeTurnId: string | null;
    interrupted: boolean;
    externalLink: unknown;
  }>(sql`
    select
      attempt.id as "attemptId",
      attempt.state as "attemptState",
      attempt.session_id as "attemptSessionId",
      attempt.turn_id as "attemptTurnId",
      attempt.execution_generation as "executionGeneration",
      turn.active_attempt_id as "activeAttemptId",
      turn.status as "turnStatus",
      session.active_turn_id as "activeTurnId",
      exists (
        select 1
        from ${schema.sessionAttemptInterruptions} interruption
        where interruption.workspace_id = ${input.workspaceId}
          and interruption.attempt_id = attempt.id
          and interruption.state in ('pending', 'delivered', 'acknowledged')
      ) as interrupted,
      ${externalLinkTurnSnapshotColumn({
        accountId: sql`turn.account_id`,
        workspaceId: sql`turn.workspace_id`,
        id: sql`turn.id`,
      })} as "externalLink"
    from ${schema.sessionTurnAttempts} attempt
    join ${schema.sessionTurns} turn
      on turn.workspace_id = attempt.workspace_id and turn.id = attempt.turn_id
    join ${schema.sessions} session
      on session.workspace_id = attempt.workspace_id and session.id = attempt.session_id
    where attempt.workspace_id = ${input.workspaceId}
      and attempt.id = ${input.actor.attemptId}
  `);
  const caller = rows[0];
  if (
    !caller ||
    !["claimed", "running"].includes(caller.attemptState) ||
    caller.attemptSessionId !== input.actor.sessionId ||
    caller.attemptTurnId !== input.actor.turnId ||
    Number(caller.executionGeneration) !== input.actor.executionGeneration ||
    caller.activeAttemptId !== input.actor.attemptId ||
    caller.activeTurnId !== input.actor.turnId ||
    !["running", "requires_action", "recovering", "waiting_capacity"].includes(caller.turnStatus)
  ) {
    throw new AgentCommandAuthorityError(
      "CALLER_STALE",
      "The calling agent attempt no longer owns its turn",
    );
  }
  if (caller.interrupted) {
    throw new AgentCommandAuthorityError(
      "CALLER_INTERRUPTED",
      "The calling agent attempt is being interrupted",
    );
  }
  const linked = await authorizeSelectedExternalLinkTurn(db, caller.externalLink);
  if (linked && !linked.authorized)
    throw new AgentCommandAuthorityError(
      "CALLER_STALE",
      "The calling agent's native identity link is no longer active",
    );
  if (input.action === "steer" && input.targetSessionId === input.actor.sessionId) {
    throw new AgentCommandAuthorityError("SELF_STEER", "An agent cannot steer its own session");
  }
  // Peer, parent, child, and unrelated-root targets are allowed here. Slack-private
  // and user_private denies remain in requireSessionAuthorization.
}
