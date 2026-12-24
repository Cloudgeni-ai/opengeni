import type { AccessGrant } from "@opengeni/contracts";
import type { InteractionUse } from "@opengeni/db";

/**
 * Who a request counts as when it uses a browser or desktop. An agent's own
 * attempt is never a person, also when it works for one; its chat is linked to
 * the browser. An app or API key counts as a person, because its purpose is
 * unknown and this only keeps the browser.
 */
export function interactionUse(grant: AccessGrant): InteractionUse {
  if (grant.principalKind !== "agent_attempt") return { usedByPerson: true };
  const sessionId = grant.metadata?.["sessionId"];
  return typeof sessionId === "string"
    ? { usingChat: { sessionId, actorSubjectId: grant.subjectId } }
    : {};
}
