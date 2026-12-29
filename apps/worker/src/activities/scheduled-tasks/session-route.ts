import type { ScheduledTask } from "@opengeni/contracts";
import { swapActiveSandbox } from "@opengeni/core";
import {
  type Database,
  type appendSessionEvents,
  type createSession,
  failScheduledGeneratedSessionRoute,
  getSandbox,
  getSessionAuthorityEpoch,
  getSessionVisibility,
  issueSelfUserResourceGrant,
  requireSession,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { ControlActivityServices } from "../types";
import { ScheduledRunTerminalAuthorityError } from "./dispatch-outcomes";
import { scheduledPersonalMachineOwner } from "./personal-machine";

export async function seedScheduledGeneratedSessionRoute(input: {
  db: Database;
  bus: ControlActivityServices["bus"];
  settings: ControlActivityServices["settings"];
  task: ScheduledTask;
  target: ScheduledTask["agentConfig"]["machineTarget"] | null;
  runId: string;
  session: Awaited<ReturnType<typeof createSession>>;
  deferPublications: boolean;
  deferredEvents: Array<{
    sessionId: string;
    events: Awaited<ReturnType<typeof appendSessionEvents>>;
  }>;
}): Promise<Awaited<ReturnType<typeof createSession>>> {
  const target = input.target;
  if (!target) return input.session;
  // Admission proves the revision authority equals ownerSubjectId and uses
  // this exact subject for its scoped machine lookup. Recovery's task is the
  // accepted immutable task snapshot, not a fresh head or credential owner.
  const machineSubjectId = input.task.ownerSubjectId ?? input.task.createdBy.subjectId;
  if (input.task.agentConfig.executionTarget === "workspace_default") {
    if (!input.settings.sandboxOwnershipEnabled || !input.settings.sandboxSelfhostedEnabled) {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_machine_unavailable",
        "Connected Machines are not enabled in this deployment",
      );
    }
    // Workspace defaults never confer personal-machine consent, including if
    // an accepted machine was moved to personal scope before recovery.
    const shared = await getSandbox(
      input.db,
      {
        accountId: input.task.accountId,
        workspaceId: input.task.workspaceId,
        subjectId: machineSubjectId,
      },
      target.targetSandboxId,
    );
    if (!shared || shared.scope === "user") {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_machine_unavailable",
        "workspace default machine is no longer shared or available",
      );
    }
  }
  const personalOwner = await scheduledPersonalMachineOwner(input.db, input.task, target);
  const seeded = await swapActiveSandbox(
    {
      db: input.db,
      settings: input.settings,
      bus: input.bus,
    },
    {
      accountId: input.task.accountId,
      workspaceId: input.task.workspaceId,
      sessionId: input.session.id,
      sessionBackend: input.session.sandboxBackend,
      sessionGroupId: input.session.sandboxGroupId,
      // Keep the accepted subject for shared/organization lookup too: an
      // organization machine can be installed in a different workspace. This
      // subject does not itself grant personal-machine consent; that remains
      // the independently proven owner grant below.
      subjectId: machineSubjectId,
    },
    target.targetSandboxId,
    target.workingDir ?? null,
  );
  if (seeded.swapped) {
    if (personalOwner) {
      // Picking your own machine on your schedule is the consent. Each run gets
      // a grant for exactly its own chat, Only me or shared like the schedule.
      // Other people's messages in a shared run chat still wait for the owner.
      const authorityEpoch = await getSessionAuthorityEpoch(input.db, {
        accountId: input.task.accountId,
        workspaceId: input.task.workspaceId,
        sessionId: input.session.id,
      });
      if (authorityEpoch === null) throw new Error("scheduled run chat has no authority epoch");
      const visibility = await getSessionVisibility(
        input.db,
        input.task.workspaceId,
        input.session.id,
      );
      if (visibility === null) throw new Error("scheduled run chat has no visibility");
      await issueSelfUserResourceGrant(input.db, {
        accountId: input.task.accountId,
        workspaceId: input.task.workspaceId,
        subjectId: personalOwner.subjectId,
        authorityId: personalOwner.authorityId,
        resourceKind: "connected_machine",
        mode: "session",
        context: visibility,
        sessionId: input.session.id,
        expectedAuthorityEpoch: authorityEpoch,
        workspaceSharedAcknowledged: visibility === "workspace_shared",
      });
    }
    return await requireSession(input.db, input.task.workspaceId, input.session.id);
  }

  const failed = await failScheduledGeneratedSessionRoute(input.db, {
    accountId: input.task.accountId,
    workspaceId: input.task.workspaceId,
    taskId: input.task.id,
    runId: input.runId,
    sessionId: input.session.id,
    error: "scheduled_machine_unavailable",
  });
  if (failed.action === "advanced") {
    throw new Error(
      `scheduled run advanced to ${failed.status} while its Connected Machine route was being established`,
    );
  }
  if (failed.events.length > 0) {
    if (input.deferPublications) {
      input.deferredEvents.push({ sessionId: input.session.id, events: failed.events });
    } else {
      await publishDurableSessionEvents(
        input.bus,
        input.task.workspaceId,
        input.session.id,
        failed.events,
      );
    }
  }
  const error =
    failed.action === "terminal" ? (failed.error ?? "scheduled_run_terminal") : failed.error;
  throw new ScheduledRunTerminalAuthorityError(
    error,
    seeded.reason ?? "scheduled Connected Machine target is unavailable",
  );
}
