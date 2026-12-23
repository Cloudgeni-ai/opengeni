import { HTTPException } from "hono/http-exception";
import {
  requireLiveAgentAttemptAuthorization,
  SessionAuthorizationDeniedError,
  type ApiRouteDeps,
} from "@opengeni/core";

/** Human and stable service grants already carry their immutable subject.
 * Agent tokens carry only a technical worker subject, so resolve the exact
 * live attempt and use the initiating human frozen on its durable turn. */
export async function fileAuthoritySubjectIdForGrant(
  deps: Pick<ApiRouteDeps, "db">,
  grant: import("@opengeni/contracts").AccessGrant,
): Promise<string | null> {
  if (grant.principalKind !== "agent_attempt") return grant.subjectId;
  const sessionId = grant.metadata?.["sessionId"];
  if (typeof sessionId !== "string") {
    throw new HTTPException(404, { message: "file not found" });
  }
  try {
    const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
    return actor.initiatingHumanSubjectId;
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, { message: "file not found", cause: error });
    }
    throw error;
  }
}
