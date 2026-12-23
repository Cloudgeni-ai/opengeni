import {
  type Settings,
  currentSandboxBackendFor,
  sandboxBackendServed,
  unservedSandboxBackendMessage,
} from "@opengeni/config";
import {
  type AccessGrant,
  type ScheduledTask,
  type ScheduledTaskAgentConfig,
  type Session,
  type SessionAuthorizationPort,
  type SessionAuthorizationSurface,
  resolveWorkspaceDefaultExecutionTarget,
} from "@opengeni/contracts";
import {
  type Database,
  getEnrollment,
  getLiveEnrollmentConnection,
  getRig,
  getSandbox,
  getSession,
  getSessionAuthorityProjection,
  requireWorkspace,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { requirePermission } from "../../access";
import {
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  requireSessionAuthorization,
} from "../../session-authorization";
import { assertWorkspaceRunResourceScope } from "../scheduled-task-run-as";

/** Whether the chat a schedule posts into is someone's Only me chat. */
export async function scheduledTargetIsOnlyMe(
  db: Database,
  workspaceId: string,
  target: Pick<Session, "id" | "tenancy"> | null | undefined,
): Promise<boolean> {
  if (!target) return false;
  if (target.tenancy?.visibility === "private") return true;
  // Internal readers omit the public tenancy projection.
  return (
    (await getSessionAuthorityProjection(db, workspaceId, target.id))?.visibility === "user_private"
  );
}

export async function validateScheduledTaskTarget(input: {
  db: Database;
  sessionAuthorization?: SessionAuthorizationPort | null | undefined;
  authorizationSurface?: SessionAuthorizationSurface | undefined;
  grant: AccessGrant;
  targetSessionId: string | null | undefined;
  runMode: ScheduledTask["runMode"];
  rigId: string | null | undefined;
  agentConfig: ScheduledTaskAgentConfig;
  missingTargetStatus?: 404 | 422;
  /** Leaving a cancelled chat still requires control, but not revivability. */
  departingTarget?: boolean;
}): Promise<Session | null> {
  if (input.runMode !== "existing_session") {
    if (input.targetSessionId) {
      throw new HTTPException(422, {
        message: "targetSessionId requires runMode=existing_session",
      });
    }
    return null;
  }
  if (!input.targetSessionId) {
    throw new HTTPException(input.missingTargetStatus ?? 422, {
      message:
        input.missingTargetStatus === 404
          ? "target session not found"
          : "targetSessionId is required when runMode=existing_session",
    });
  }
  requirePermission(input.grant, "sessions:control");
  if (input.agentConfig.goal) {
    throw new HTTPException(422, {
      message: "agentConfig.goal cannot be used with an existing-session target",
    });
  }
  try {
    await requireSessionAuthorization(
      {
        db: input.db,
        ...(input.sessionAuthorization !== undefined
          ? { sessionAuthorization: input.sessionAuthorization }
          : {}),
      },
      input.grant,
      {
        sessionId: input.targetSessionId,
        operation: "session.control",
        surface: input.authorizationSurface ?? "http",
      },
    );
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, { message: "target session not found" });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, { message: "session authorization is unavailable" });
    }
    throw error;
  }
  const session = await getSession(input.db, input.grant.workspaceId, input.targetSessionId);
  if (!session || session.accountId !== input.grant.accountId) {
    throw new HTTPException(404, { message: "target session not found" });
  }
  if (session.status === "cancelled" && !input.departingTarget) {
    throw new HTTPException(409, {
      message: "target session is cancelled; choose a revivable session",
    });
  }
  // The target owns execution settings. Admission freezes and revalidates its
  // current policy under the scheduled owner; duplicated task fields confer no access.
  return session;
}

/** Following a default never counts as consent to run unattended on a personal machine. */
export const WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE =
  "The workspace default is a personal machine, which runs only automations it is chosen on. Choose the machine for this automation instead of the workspace default.";

/**
 * A schedule runs as its owner, so it may use the owner's own (personal)
 * machine whoever can see it, but only when the machine is picked on it. The
 * owner check is the scoped lookup itself, which returns a personal machine to
 * nobody else, and only the owner changes or runs a schedule.
 */
export async function validateScheduledTaskMachineTarget(input: {
  settings: Settings;
  db: Database;
  grant: AccessGrant;
  runMode: ScheduledTask["runMode"];
  agentConfig: ScheduledTaskAgentConfig;
  requireOnline?: boolean;
  /** A reusable chat already owns its placement. */
  reusableSessionId?: string | null;
  /** The schedule runs as the workspace, so a person's own machine is out. */
  workspaceRun?: boolean;
  /**
   * The backend already saved on the schedule. When it is a removed backend
   * (OpenSandbox) and unchanged, it is judged by the backend it runs on now,
   * as its generated runs are; a new selection of it is still refused.
   */
  savedSandboxBackend?: ScheduledTaskAgentConfig["sandboxBackend"];
}): Promise<{
  sandboxId: string;
  enrollmentId: string;
  sandboxOs: Session["sandboxOs"];
} | null> {
  if (input.runMode === "reusable_session" && input.reusableSessionId) return null;
  // Generated runs create their session with this backend, so refuse at save
  // time what the deployment does not serve (see sandboxBackendServed). A
  // reusable chat that already exists keeps its placement, as at admission.
  const requestedBackend =
    input.agentConfig.sandboxBackend !== undefined &&
    input.agentConfig.sandboxBackend === input.savedSandboxBackend
      ? currentSandboxBackendFor(input.settings, input.agentConfig.sandboxBackend)
      : input.agentConfig.sandboxBackend;
  if (requestedBackend !== undefined && !sandboxBackendServed(input.settings, requestedBackend)) {
    throw new HTTPException(422, {
      message: unservedSandboxBackendMessage(input.settings, requestedBackend),
    });
  }
  let machineTarget = input.agentConfig.machineTarget;
  const followsWorkspace = input.agentConfig.executionTarget === "workspace_default";
  if (followsWorkspace) {
    if (
      input.runMode === "existing_session" ||
      machineTarget ||
      input.agentConfig.sandboxBackend !== undefined
    ) {
      throw new HTTPException(422, {
        message:
          "Workspace default requires a generated-session schedule without an explicit machine or backend",
      });
    }
    const workspace = await requireWorkspace(input.db, input.grant.workspaceId);
    let target;
    try {
      target = resolveWorkspaceDefaultExecutionTarget(workspace.settings);
    } catch {
      throw new HTTPException(422, { message: "The workspace default machine setting is invalid" });
    }
    if (
      target?.kind === "managed" &&
      (input.settings.sandboxBackend === "none" || input.settings.sandboxBackend === "selfhosted")
    ) {
      throw new HTTPException(422, {
        message: "Managed sandbox is not available in this deployment",
      });
    }
    machineTarget =
      target?.kind === "machine" ? { targetSandboxId: target.targetSandboxId } : undefined;
  }
  if (!machineTarget) {
    if (
      input.runMode !== "existing_session" &&
      (requestedBackend ?? input.settings.sandboxBackend) === "selfhosted"
    ) {
      throw new HTTPException(422, {
        message:
          "self-hosted scheduled tasks require a Connected Machine; select a machine before saving",
      });
    }
    return null;
  }
  if (input.runMode === "existing_session") {
    throw new HTTPException(422, {
      message: "machineTarget cannot be used with an existing-session target",
    });
  }
  if (!input.settings.sandboxOwnershipEnabled || !input.settings.sandboxSelfhostedEnabled) {
    throw new HTTPException(422, {
      message: "Connected Machines are not enabled for scheduled tasks in this deployment",
    });
  }
  const access = {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    subjectId: input.grant.subjectId,
  };
  const sandbox = await getSandbox(input.db, access, machineTarget.targetSandboxId);
  if (!sandbox || sandbox.kind !== "selfhosted" || !sandbox.enrollmentId) {
    throw new HTTPException(422, {
      message: "the selected Connected Machine is unavailable",
    });
  }
  if (sandbox.scope === "user" && followsWorkspace) {
    throw new HTTPException(422, {
      message: WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE,
    });
  }
  if (input.workspaceRun) assertWorkspaceRunResourceScope("machine", sandbox.scope);
  const enrollment = input.requireOnline
    ? await getLiveEnrollmentConnection(input.db, access, sandbox.enrollmentId)
    : await getEnrollment(input.db, access, sandbox.enrollmentId);
  if (!enrollment || enrollment.status !== "active") {
    throw new HTTPException(422, {
      message: input.requireOnline
        ? "the selected Connected Machine is offline"
        : "the selected Connected Machine is unavailable",
    });
  }
  if (input.requireOnline && !enrollment.workspaceRoot) {
    throw new HTTPException(422, {
      message:
        "the selected Connected Machine has not reported a workspace root; reconnect it with a current agent",
    });
  }
  return {
    sandboxId: sandbox.id,
    enrollmentId: sandbox.enrollmentId,
    sandboxOs: enrollment.os,
  };
}

type ScheduledTaskRig = NonNullable<Awaited<ReturnType<typeof getRig>>>;

// Validate a scheduled task's rig reference: it must name a rig in the
// workspace. A missing/cross-workspace id is a 422 (RLS-invisible == missing).
export async function requireScheduledTaskRig(
  db: Database,
  access: { accountId: string; workspaceId: string; subjectId: string },
  rigId: string,
): Promise<ScheduledTaskRig> {
  const rig = await getRig(db, access, rigId);
  if (!rig) {
    throw new HTTPException(422, { message: `unknown rigId: ${rigId}` });
  }
  return rig;
}
