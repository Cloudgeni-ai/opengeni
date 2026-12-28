import type { AccessGrant } from "@opengeni/contracts";

/** The chat a request to a browser or Desktop on a Connected Machine is made
 * as. The browser or Desktop is reached on its own machine wherever either
 * chat works now, so this decides only whose access is used: an agent's own
 * chat, because its running attempt's permission for a personal machine
 * belongs to that chat and no other; a person or service, the chat that
 * opened it. */
export async function connectedInteractionRouteSession<S extends { id: string }>(
  grant: AccessGrant,
  source: S,
  loadCaller: (sessionId: string) => Promise<S>,
): Promise<S> {
  const callerId = agentCallerSessionId(grant);
  return callerId === null || callerId === source.id ? source : await loadCaller(callerId);
}

/** The agent chat a grant acts for, or null for a person or service. */
export function agentCallerSessionId(grant: AccessGrant): string | null {
  if (grant.principalKind !== "agent_attempt") return null;
  const sessionId = grant.metadata?.["sessionId"];
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}
