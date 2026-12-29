import * as schema from "../../schema";
import type { SessionMcpApprovalPolicy } from "@opengeni/contracts";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { resolveMcpApprovalRecommendation } from "../../capabilities/mcp-config";
import { listEnabledMcpCapabilityServers } from "../../capabilities/mcp-servers";
import { connectorActionPolicySnapshotForTurn } from "../../connections/connector-actions";
import { markScheduledTaskRunAuthorityRejectedInTransaction } from "../../scheduled-tasks/runs";
import { SessionControlInvariantError } from "../../session-control/errors";
import { registerSessionTurnAttemptClaim } from "../../session-control/attempts";
import { failSessionWorkBeforeAttemptClaim } from "../preclaim-failures";
import type { ClaimScope } from "./scope";
import type { ClaimSessionWorkForAttemptResult } from "./contract";
import { withSandboxRecoveryWarningClaimProtocol } from "./recovery-warning-protocol";

/** The one place an attempt row is inserted: freezes its policies and instructions with the claim. */
export async function registerAttempt(
  scope: ClaimScope,
  turn: typeof schema.sessionTurns.$inferSelect,
) {
  const { tx, workspaceId, input, session, workspaceControl } = scope;
  const { sessionId, workflowId } = input;
  const policyRows = await tx
    .select({
      serverId: schema.sessionMcpServers.serverId,
      requireApproval: schema.sessionMcpServers.requireApproval,
    })
    .from(schema.sessionMcpServers)
    .where(
      and(
        eq(schema.sessionMcpServers.workspaceId, workspaceId),
        eq(schema.sessionMcpServers.sessionId, sessionId),
      ),
    )
    .orderBy(asc(schema.sessionMcpServers.serverId));
  const mcpApprovalPolicies: Record<string, SessionMcpApprovalPolicy> = Object.fromEntries(
    policyRows.map((row) => [row.serverId, row.requireApproval ?? false]),
  );
  const inheritedPolicies = session.mcpApprovalPolicies ?? {};
  if (Object.keys(inheritedPolicies).length > 0) {
    const enabled = await listEnabledMcpCapabilityServers(tx, workspaceId);
    for (const server of enabled) {
      if (
        Object.hasOwn(inheritedPolicies, server.id) &&
        !Object.hasOwn(mcpApprovalPolicies, server.id)
      ) {
        mcpApprovalPolicies[server.id] =
          resolveMcpApprovalRecommendation(inheritedPolicies[server.id], server.approvalFloor) ??
          false;
      }
    }
  }
  // Re-entering an attempt that is already claimed (attaching pending
  // updates to a running attempt, or replaying its claim) keeps the
  // connector policies it froze when first claimed. A tool the attempt
  // ran since can change those policies, for example an approved
  // GitHub action policy update; the change applies from the next
  // attempt, as every later policy change does.
  const [claimedAttempt] = await tx
    .select({ connectorActionPolicies: schema.sessionTurnAttempts.connectorActionPolicies })
    .from(schema.sessionTurnAttempts)
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
        eq(schema.sessionTurnAttempts.id, input.attemptId),
      ),
    )
    .limit(1);
  const connectorPolicyRows =
    claimedAttempt?.connectorActionPolicies ??
    (await connectorActionPolicySnapshotForTurn(tx, {
      accountId: session.accountId,
      workspaceId,
      bindings: turn.mcpAccountBindings,
    }));
  // New queued, compaction, and internal-update executions are born
  // while the locked session still has no active-turn pointer. Publish
  // that ownership edge before freezing governance so the database
  // functions can require the complete exact-current-attempt chain.
  // The enclosing transaction keeps this invisible unless every later
  // claim/event/session settlement step succeeds.
  if (session.activeTurnId !== turn.id) {
    if (session.activeTurnId !== null) {
      throw new SessionControlInvariantError(
        `Attempt ${input.attemptId} cannot replace active turn ${session.activeTurnId}`,
      );
    }
    const [claimedSession] = await tx
      .update(schema.sessions)
      .set({ activeTurnId: turn.id })
      .where(
        and(
          eq(schema.sessions.accountId, session.accountId),
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.id, sessionId),
          isNull(schema.sessions.activeTurnId),
        ),
      )
      .returning({ id: schema.sessions.id });
    if (!claimedSession) {
      throw new SessionControlInvariantError(
        `Attempt ${input.attemptId} could not establish active turn ${turn.id}`,
      );
    }
  }
  const attempt = await withSandboxRecoveryWarningClaimProtocol(
    tx,
    input.filesystemDiscontinuityProtocol,
    input.agentInstructionsProtocol,
    () =>
      registerSessionTurnAttemptClaim(tx, {
        id: input.attemptId,
        accountId: session.accountId,
        workspaceId,
        sessionId,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: input.workflowRunId,
        temporalActivityId: input.dispatchId,
        verifiedControlRevision: Number(workspaceControl.revision),
        authorityEpoch: session.authorityEpoch,
        authorityVisibility: session.visibility as "user_private" | "workspace_shared",
        authorityOwnerOrganizationMembershipId: session.ownerOrganizationMembershipId ?? null,
        personalResourceProtocolVersion: turn.personalResourceProtocolVersion,
        mcpApprovalPolicies,
        connectorActionPolicies: connectorPolicyRows,
      }),
    input.orgAgentProtocol,
  );
  // Freeze governance only after this exact attempt is durably claimed,
  // while the claim transaction still owns the session/turn/attempt
  // locks. Policies resolve as the turn starts running (a queued turn
  // sees what was activated while it waited); once a turn has run,
  // its later attempts keep that snapshot and later activation
  // applies to the next turn.
  await tx.execute(sql`
            SELECT snapshot.id
            FROM workspace_instruction_policy_get_or_create_snapshot(
              ${session.accountId}::uuid,
              ${workspaceId}::uuid,
              ${sessionId}::uuid,
              ${turn.id}::uuid,
              ${input.attemptId}::uuid,
              ${turn.executionGeneration}
            ) snapshot
          `);
  const initiatingHumanSubjectId =
    turn.initiatingHumanSubjectId ??
    (turn.initiatorKind === "subject" ? turn.initiatorSubjectId : null);
  if (initiatingHumanSubjectId) {
    await tx.execute(sql`
              SELECT snapshot.id
              FROM preference_registry_get_or_create_snapshot(
                ${session.accountId}::uuid,
                ${workspaceId}::uuid,
                ${sessionId}::uuid,
                ${turn.id}::uuid,
                ${input.attemptId}::uuid,
                ${turn.executionGeneration}
              ) snapshot
            `);
    // The preference function applies the immutable initiating human
    // only transaction-locally. Clear it before the rest of claim
    // settlement so no unrelated subject-scoped read inherits it.
    await tx.execute(sql`SELECT set_config('opengeni.subject_id', '', true)`);
  }
  return attempt;
}

/** Settles a scheduled turn whose authority is gone before an attempt exists. */
export async function rejectScheduledTurnBeforeNewAttempt(
  scope: ClaimScope,

  turn: typeof schema.sessionTurns.$inferSelect,
  denial: string,
): Promise<ClaimSessionWorkForAttemptResult> {
  const { tx, workspaceId, input, session } = scope;
  const { sessionId, workflowId } = input;
  if (!turn.scheduledTaskRunId) {
    throw new SessionControlInvariantError(
      `Turn ${turn.id} has no scheduled run for authority rejection`,
    );
  }
  await markScheduledTaskRunAuthorityRejectedInTransaction(tx, {
    workspaceId,
    sessionId,
    runId: turn.scheduledTaskRunId,
    error: denial,
  });
  await tx
    .update(schema.sessionSystemUpdates)
    .set({ state: "failed" })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, sessionId),
        eq(schema.sessionSystemUpdates.scheduledTaskRunId, turn.scheduledTaskRunId),
        eq(schema.sessionSystemUpdates.state, "pending"),
      ),
    );
  const settled = await failSessionWorkBeforeAttemptClaim(tx, workspaceId, {
    accountId: session.accountId,
    sessionId,
    workflowId,
    trigger: input.trigger,
    error: denial,
  });
  if (settled.action === "stale") {
    throw new SessionControlInvariantError(
      `Scheduled authority rejection for turn ${turn.id} lost its pre-attempt settlement`,
    );
  }
  return { action: "unclaimed", reason: "no-work" };
}
