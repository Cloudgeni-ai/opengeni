import {
  McpElicitationApprovalRequest,
  approvalIdentifier,
  secretUseApprovalIdFromQuestionId,
} from "@opengeni/contracts";
import { and, asc, desc, eq } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { fromPostgresLosslessJson } from "../lossless-json";
import { scheduledRunHumanWaitsInRlsContext } from "../scheduled-human-wait";

/**
 * What the scheduler's approval timeout would answer for this exact
 * requires_action turn: the first pending tool approval, else the first pending
 * structured human-input request that a system response may settle (a Skill
 * review needs a person, so it is never timed out). Null means the timeout has
 * nothing it may settle, so no timer is offered for it.
 */
export async function scheduledHumanWaitTargetInRlsContext(
  scopedDb: Database,
  workspaceId: string,
  turn: { id: string; sessionId: string; executionGeneration: number },
): Promise<
  | { kind: "approval"; approvalId: string; elicitationRound?: number }
  | { kind: "input"; requestId: string; denyQuestionIds: string[] | null }
  | null
> {
  const [runState] = await scopedDb
    .select({
      pendingApprovals: schema.agentRunStates.pendingApprovals,
      pendingApprovalsCodecVersion: schema.agentRunStates.pendingApprovalsCodecVersion,
    })
    .from(schema.agentRunStates)
    .where(
      and(
        eq(schema.agentRunStates.workspaceId, workspaceId),
        eq(schema.agentRunStates.sessionId, turn.sessionId),
        eq(schema.agentRunStates.turnId, turn.id),
      ),
    )
    .orderBy(desc(schema.agentRunStates.stateVersion))
    .limit(1);
  const pendingApprovals = runState
    ? fromPostgresLosslessJson(runState.pendingApprovals, runState.pendingApprovalsCodecVersion)
    : [];
  const pendingApproval = (Array.isArray(pendingApprovals) ? pendingApprovals : []).find(
    (pending) => {
      const id = approvalIdentifier(pending);
      return typeof id === "string" && id.length > 0;
    },
  );
  const approvalId = pendingApproval ? approvalIdentifier(pendingApproval) : undefined;
  if (typeof approvalId === "string") {
    // An MCP server can ask again under the same approval id after a
    // timeout's decline; each of its questions times out on its own.
    const question = McpElicitationApprovalRequest.safeParse(
      (pendingApproval as { elicitation?: unknown }).elicitation,
    );
    return {
      kind: "approval",
      approvalId,
      ...(question.success ? { elicitationRound: question.data.round } : {}),
    };
  }
  const requests = await scopedDb
    .select({
      id: schema.sessionHumanInputRequests.id,
      questions: schema.sessionHumanInputRequests.questions,
    })
    .from(schema.sessionHumanInputRequests)
    .where(
      and(
        eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
        eq(schema.sessionHumanInputRequests.sessionId, turn.sessionId),
        eq(schema.sessionHumanInputRequests.turnId, turn.id),
        eq(schema.sessionHumanInputRequests.turnGeneration, turn.executionGeneration),
        eq(schema.sessionHumanInputRequests.status, "pending"),
        eq(schema.sessionHumanInputRequests.origin, "tool_call"),
      ),
    )
    .orderBy(
      asc(schema.sessionHumanInputRequests.createdAt),
      asc(schema.sessionHumanInputRequests.id),
    )
    .limit(16);
  const request = requests.find(
    (candidate) => !candidate.questions.some((question) => question.skillReview != null),
  );
  if (!request) return null;
  // Secret approval cards can't be skipped; the timeout denies them, as it
  // rejects a tool approval.
  const approvalCards = request.questions.every(
    (question) => secretUseApprovalIdFromQuestionId(question.id) !== null,
  );
  return {
    kind: "input",
    requestId: request.id,
    denyQuestionIds: approvalCards ? request.questions.map((question) => question.id) : null,
  };
}

/**
 * The scheduled-run approval timeout deadline of this requires_action turn, when
 * the task set one and there is something it may settle.
 */
export async function scheduledHumanWaitDeadlineInRlsContext(
  scopedDb: Database,
  workspaceId: string,
  turn: {
    id: string;
    sessionId: string;
    executionGeneration: number;
    scheduledTaskRunId: string | null;
  },
): Promise<{ runId: string; expiresAt: string } | null> {
  if (!turn.scheduledTaskRunId) return null;
  const [wait] = await scheduledRunHumanWaitsInRlsContext(scopedDb, workspaceId, {
    turnId: turn.id,
  });
  if (!wait?.expiresAt || wait.runId !== turn.scheduledTaskRunId) return null;
  const target = await scheduledHumanWaitTargetInRlsContext(scopedDb, workspaceId, turn);
  return target ? { runId: wait.runId, expiresAt: wait.expiresAt } : null;
}
