import {
  type AccessGrant,
  type BillingOrigin,
  readTurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  type Database,
  type SessionCommandActor,
  getSession,
  getSessionTurnForAttempt,
  manualScheduledTaskRunBillingOrigin,
  markScheduledTaskApiBilled,
  sentWithLimitedCredentialContext,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { grantFromLimitedCredential, isDeveloperSetupGrant } from "../../access";
import { fundedBillingOrigin, resolveTurnBillingOrigin } from "../../billing-origin";
import type { SessionWorkflowClient } from "../../dependencies";
import { assertOwnerlessRunsWithinMemberAllowance } from "../scheduled-task-run-as";
import { creationInitiatorForGrant } from "../sessions/initiator";
import { assertScheduledTaskMutationOwner } from "./task-authority";

export const SCHEDULED_TASK_PAUSED_TRIGGER_MESSAGE =
  "This schedule is paused, so it cannot run now. Resume it first, then trigger it.";

/**
 * Who pays for a run `grant` starts by hand: API when the caller or the task
 * is API, else the task's app origin. The edge checks credits with it.
 */
export async function manualScheduledTaskTriggerBillingOrigin(
  db: Database,
  grant: AccessGrant,
  taskId: string,
): Promise<BillingOrigin> {
  return fundedBillingOrigin(
    grant.accountId,
    await manualScheduledTaskRunBillingOrigin(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      taskId,
      callerOrigin: await resolveTurnBillingOrigin(db, { grant }),
    }),
  );
}

export async function triggerScheduledTaskForGrant(
  db: Database,
  grant: AccessGrant,
  workflowClient: SessionWorkflowClient,
  input: Parameters<SessionWorkflowClient["triggerScheduledTask"]>[0],
): Promise<void> {
  if (input.task.ownerSubjectId === null && input.task.action.kind === "agent_turn")
    await assertOwnerlessRunsWithinMemberAllowance(db, grant, "run");
  const refuseUnrunnable = () => {
    // The worker never runs a paused schedule. Refuse here so the caller is
    // told, instead of accepting a trigger that would silently do nothing.
    if (input.task.status === "paused")
      throw new HTTPException(409, { message: SCHEDULED_TASK_PAUSED_TRIGGER_MESSAGE });
  };
  // An API caller's run, and every later run, is API use (credits only).
  // Committed before the run starts, so the run's turn reads it.
  if ((await resolveTurnBillingOrigin(db, { grant })) === "api") {
    await db.transaction(async (tx) => {
      await assertScheduledTaskMutationOwner(tx, grant, input.task.id);
      refuseUnrunnable();
      await markScheduledTaskApiBilled(tx, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        taskId: input.task.id,
      });
    });
  }
  await db.transaction(async (tx) => {
    await assertScheduledTaskMutationOwner(tx, grant, input.task.id);
    refuseUnrunnable();
    const actor = creationInitiatorForGrant(grant).actor ?? null;
    const caller = await scheduledTaskCallerLimits(tx, grant, actor);
    // A caller cannot supply or clear the trusted ceiling. Ownerless and
    // same-human schedules can be triggered by a different credential than
    // their creator; restrict that accepted run, not the durable task.
    const {
      credentialRestriction: _untrustedRestriction,
      limitedCredential: _untrustedLimit,
      ...trigger
    } = input;
    await workflowClient.triggerScheduledTask({ ...trigger, ...caller });
  });
}

async function scheduledTaskCallerLimits(
  db: Database,
  grant: AccessGrant,
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }> | null,
): Promise<{ credentialRestriction?: "developer_setup"; limitedCredential?: true }> {
  const limited = grantFromLimitedCredential(grant) ? { limitedCredential: true as const } : {};
  if (isDeveloperSetupGrant(grant)) {
    return { credentialRestriction: "developer_setup", ...limited };
  }
  if (!actor) return limited;
  const session = await getSession(db, grant.workspaceId, actor.sessionId);
  const turn = await getSessionTurnForAttempt(
    db,
    grant.workspaceId,
    actor.sessionId,
    actor.attemptId,
  );
  if (!session || !turn || turn.id !== actor.turnId) {
    throw new HTTPException(403, { message: "the calling agent attempt is not available" });
  }
  const policies = [
    readTurnExecutionPolicyV1(turn.metadata),
    readTurnExecutionPolicyV1(session.metadata),
  ];
  const restricted = policies.some(
    (policy) =>
      policy.kind === "valid" && policy.policy.credentialRestriction === "developer_setup",
  );
  return {
    ...(restricted ? { credentialRestriction: "developer_setup" as const } : {}),
    ...limited,
    ...(sentWithLimitedCredentialContext(turn.initiatorContext)
      ? { limitedCredential: true as const }
      : {}),
  };
}

/**
 * Stable token that identifies a single logical manual trigger. A client that
 * retries a `/trigger` POST (network blip, lambda re-invocation) passes the
 * SAME token so the retry is idempotent — one usage charge, one workflow run.
 * When the client supplies nothing we mint one UUID PER REQUEST and reuse it
 * for both the idempotency key and the workflowId, so a single request stays
 * internally consistent while two genuinely-distinct manual triggers (no token,
 * fired a second apart) still each get their own run. The token is sanitized to
 * the Temporal workflow-id-safe charset so a client value cannot smuggle a
 * collision into a different task's id space.
 */
export function scheduledTaskTriggerToken(clientTriggerId?: string | null): string {
  const trimmed = (clientTriggerId ?? "").trim();
  if (!trimmed) {
    return crypto.randomUUID();
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
  // A value that sanitizes to empty (only disallowed chars) is unusable as a
  // stable id; fall back to a fresh token rather than collapse to a constant.
  return safe.length > 0 ? safe : crypto.randomUUID();
}

/**
 * Deterministic Temporal workflow id for a manual trigger. Derived purely from
 * the task id and the stable trigger token, so a retry with the same token maps
 * to the same id and `workflowIdReusePolicy: "REJECT_DUPLICATE"` collapses the
 * second start into a no-op instead of spawning a second run.
 */
export function manualScheduledTaskTriggerWorkflowId(taskId: string, triggerToken: string): string {
  return `scheduled-task-${taskId}-manual-${triggerToken}`;
}

/**
 * Deterministic usage idempotency key for a manual trigger's agent_run.created
 * charge. Shares the stable trigger token with the workflow id so the charge
 * and the run dedupe together under retry.
 */
export function manualScheduledTaskTriggerUsageKey(
  workspaceId: string,
  taskId: string,
  triggerToken: string,
): string {
  return `agent_run.created:scheduled-trigger:${workspaceId}:${taskId}:${triggerToken}`;
}
