import type {
  AccessGrant,
  ScheduledTask,
  SessionAuthorizationPort,
  SessionAuthorizationSurface,
} from "@opengeni/contracts";
import {
  type Database,
  type ScheduledTaskSteerIdentity,
  getSessionAuthorityProjection,
  scheduledTaskMaySteerSession,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { requirePermission } from "../../access";
import {
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  requireSessionAuthorization,
} from "../../session-authorization";

/** Whether an automation's runs can interrupt a chat at all, as it is set up. */
export function scheduledTaskCanSteerAnyTurn(task: {
  overlapPolicy: ScheduledTask["overlapPolicy"];
  runMode: ScheduledTask["runMode"];
}): boolean {
  return task.overlapPolicy === "steer" && task.runMode !== "new_session_per_run";
}

/**
 * Checked when `steersAnyTurn` is saved: the person saving may steer the chat,
 * and so may the identity the runs act as. The second check runs again for
 * every run (`decideScheduledTaskRunSteerOutcomeInTransaction`).
 */
export async function requireScheduledTaskMaySteerAnyTurn(input: {
  db: Database;
  sessionAuthorization?: SessionAuthorizationPort | null | undefined;
  authorizationSurface?: SessionAuthorizationSurface | undefined;
  grant: AccessGrant;
  overlapPolicy: ScheduledTask["overlapPolicy"];
  runMode: ScheduledTask["runMode"];
  /** The chat it continues; null while a reusable chat doesn't exist yet. */
  sessionId: string | null;
  identity: ScheduledTaskSteerIdentity;
}): Promise<void> {
  if (!scheduledTaskCanSteerAnyTurn(input))
    throw new HTTPException(422, {
      message:
        input.overlapPolicy === "steer"
          ? "Only runs that continue a chat can interrupt it: set runMode to existing_session or reusable_session."
          : "steersAnyTurn requires overlapPolicy=steer",
    });
  requirePermission(input.grant, "sessions:control");
  if (input.sessionId !== null) {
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
          sessionId: input.sessionId,
          operation: "session.control",
          surface: input.authorizationSurface ?? "http",
        },
      );
    } catch (error) {
      if (error instanceof SessionAuthorizationDeniedError)
        throw new HTTPException(404, { message: "target session not found" });
      if (error instanceof SessionAuthorizationUnavailableError)
        throw new HTTPException(503, { message: "session authorization is unavailable" });
      throw error;
    }
  }
  const session =
    input.sessionId === null
      ? null
      : await getSessionAuthorityProjection(input.db, input.grant.workspaceId, input.sessionId);
  const allowed = await scheduledTaskMaySteerSession(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    identity: input.identity,
    session,
  });
  if (!allowed)
    throw new HTTPException(403, {
      message:
        "This automation can't interrupt the chat: the identity its runs act as doesn't have permission to control it. Choose what else a run does while the chat is busy, or have someone with that permission create the automation.",
    });
}
