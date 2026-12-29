import type { AccessGrant, SessionEvent } from "@opengeni/contracts";
import {
  callerHasLimitedCredential,
  workflowIdForSession,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  ApprovalEditsRefusedError,
  SessionApprovalAccessError,
  SessionApprovalAnswerError,
  acceptSessionApprovalDecision,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";

import { approvalForbiddenHttpError } from "../../http/api-error";
import { decidesAsSignedInPerson, speaksAsSignedInPerson } from "./signed-in-person";

/**
 * Bounded responder kind recorded on a child's requires-action resolution
 * notice for its parent: a key principal is `api`, a signed agent attempt is
 * `agent_attempt`, and every other HTTP caller is a human. Never a subject id.
 */
export function childRequiresActionRespondedByKindForGrant(
  grant: Pick<AccessGrant, "principalKind">,
): "human" | "api" | "agent_attempt" | "system" {
  if (grant.principalKind === "api_key" || grant.principalKind === "configured_key") return "api";
  if (grant.principalKind === "agent_attempt") return "agent_attempt";
  if (grant.principalKind === "service") return "system";
  return "human";
}

type Decision = Parameters<typeof acceptSessionApprovalDecision>[1];

/**
 * Record one decision on a waiting approval as the person or key asking, tell the
 * session's readers and let its agent go on. A decision that can't count is an
 * HTTP refusal that says why.
 */
export async function acceptApprovalDecision(
  deps: Pick<ApiRouteDeps, "settings" | "db" | "bus" | "workflowClient">,
  authorization: AccessGrantAuthorization,
  input: Pick<
    Decision,
    | "workspaceId"
    | "sessionId"
    | "payload"
    | "edits"
    | "mcpCredentialUpdates"
    | "clientEventId"
    | "givesWorkspaceAccess"
  >,
): Promise<SessionEvent> {
  const { settings, db, bus, workflowClient } = deps;
  const { grant } = authorization;
  const { workspaceId, sessionId } = input;
  let accepted;
  try {
    accepted = await acceptSessionApprovalDecision(db, {
      ...input,
      accountId: grant.accountId,
      subjectId: grant.subjectId,
      respondedByKind: childRequiresActionRespondedByKindForGrant(grant),
      limitedCredential: await callerHasLimitedCredential(db, grant),
      decidedBySignedInPerson: decidesAsSignedInPerson(settings, grant, authorization),
      saidBySignedInPerson: speaksAsSignedInPerson(settings, grant, authorization),
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unknown session MCP server")) {
      throw new HTTPException(422, { message: error.message });
    }
    if (
      error instanceof SessionApprovalAnswerError ||
      error instanceof SessionApprovalAccessError
    ) {
      throw new HTTPException(422, { message: error.message });
    }
    if (error instanceof ApprovalEditsRefusedError) {
      throw new HTTPException(
        error.code === "not_a_person" ? 403 : error.code === "stale" ? 409 : 422,
        { message: error.message },
      );
    }
    const forbidden = approvalForbiddenHttpError(error);
    if (forbidden) throw forbidden;
    throw error;
  }
  if (accepted.action === "conflict") {
    // A still-undecided approval is never refused while the session
    // resumes; what is left is a decision that cannot change anything.
    throw new HTTPException(409, { message: accepted.message });
  }
  await publishDurableSessionEvents(bus, workspaceId, sessionId, accepted.events);
  await workflowClient.signalApprovalDecision({
    accountId: grant.accountId,
    workspaceId,
    sessionId,
    eventId: accepted.event.id,
    workflowId: workflowIdForSession(sessionId),
    workflowWakeRevision: accepted.workflowWakeRevision,
  });
  return accepted.event;
}
