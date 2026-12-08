import { ATTACHED_BROWSER_UNAVAILABLE_CODE, type AccessGrant } from "@opengeni/contracts";
import { requireLiveAgentAttemptAuthorization, type ApiRouteDeps } from "@opengeni/core";
import type { AttachedBrowserViewer } from "@opengeni/db";
import { ApiHttpError } from "./http/api-error";

/**
 * The refusal for a person's own Chrome that can't be reached now: the
 * profile is disconnected, or the computer it is on is offline. The person
 * fixes it themselves (opening Chrome, turning the computer and its agent
 * back on, or reconnecting the browser extension), so it carries the code
 * that puts the Chrome setup card in an agent's chat.
 */
export function attachedBrowserUnavailableError(
  reason: "disconnected" | "machine_unavailable",
): ApiHttpError {
  return new ApiHttpError(409, {
    code: ATTACHED_BROWSER_UNAVAILABLE_CODE,
    message:
      reason === "disconnected"
        ? "This Chrome profile isn't connected now: Chrome or its browser extension isn't running on its computer, or the computer is offline. The person reconnects it on that computer."
        : "The computer this Chrome profile is on isn't connected now. The person reconnects it on that computer.",
    retryable: false,
  });
}

/**
 * The person whose machine access decides which attached browsers a caller
 * may see and control. Personal (Only me) machines belong to one person, so a
 * human sees and controls their own; an agent acts for the person who started
 * its turn (never merely for the workspace). Other callers (keys, services)
 * reach only machines that are not personal.
 */
export async function attachedBrowserViewer(
  deps: Pick<ApiRouteDeps, "db">,
  grant: AccessGrant,
  workspaceId: string,
): Promise<AttachedBrowserViewer> {
  let subjectId = grant.subjectId;
  if (grant.principalKind === "agent_attempt") {
    const callerSessionId = grant.metadata?.["sessionId"];
    if (typeof callerSessionId === "string") {
      const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, callerSessionId);
      subjectId = actor.initiatingHumanSubjectId ?? grant.subjectId;
    }
  }
  return { accountId: grant.accountId, workspaceId, subjectId };
}
