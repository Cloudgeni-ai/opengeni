import type { ScheduledTask, ScheduledTaskRunAcceptedExecution } from "@opengeni/contracts";
import { type Database, getSandbox, listSelfUserResourceAuthorities } from "@opengeni/db";
import { ScheduledRunTerminalAuthorityError } from "./dispatch-outcomes";

export function personalMachineScheduleOwner(
  task: ScheduledTask,
  subjectId: string | null,
): boolean {
  return task.ownerSubjectId !== null && task.ownerSubjectId === subjectId;
}

/**
 * The owner and machine authority when a schedule runs on its owner's personal
 * machine; null for a shared machine. Throws when a personal machine is no
 * longer usable by the owner, so the run fails closed.
 */
export async function scheduledPersonalMachineOwner(
  db: Database,
  task: ScheduledTask,
  target: NonNullable<ScheduledTask["agentConfig"]["machineTarget"]>,
): Promise<{ subjectId: string; authorityId: string } | null> {
  const subjectId = task.ownerSubjectId;
  if (!subjectId) return null;
  const access = { accountId: task.accountId, workspaceId: task.workspaceId, subjectId };
  const machine = await getSandbox(db, access, target.targetSandboxId);
  if (machine?.scope !== "user") return null;
  if (!machine.enrollmentId) {
    throw new Error("scheduled personal Connected Machine has no enrollment");
  }
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const listed = await listSelfUserResourceAuthorities(db, {
      ...access,
      resourceKind: "connected_machine",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const authority = listed.authorities.find(
      (candidate) => candidate.resourceId === machine.enrollmentId && candidate.status === "active",
    );
    if (authority) return { subjectId, authorityId: authority.authorityId };
    if (!listed.nextCursor) break;
    cursor = listed.nextCursor;
  }
  throw new Error("scheduled personal Connected Machine authority is not active");
}

/** Historical receipts retain their explicit task target; new receipts freeze null too. */
export function acceptedScheduledMachineTarget(
  execution: ScheduledTaskRunAcceptedExecution,
): ScheduledTask["agentConfig"]["machineTarget"] | null {
  if (execution.resolvedMachineTarget !== undefined) return execution.resolvedMachineTarget;
  if (execution.task.agentConfig.executionTarget === "workspace_default") {
    throw new ScheduledRunTerminalAuthorityError(
      "scheduled_machine_unavailable",
      "accepted workspace default machine snapshot is missing",
    );
  }
  return execution.task.agentConfig.machineTarget ?? null;
}
