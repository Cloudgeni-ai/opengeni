import type { AccessGrant } from "@opengeni/contracts";

/** The chat whose route reaches a browser or Desktop on Connected Machine
 * `machineId`: the agent chat now using it while that chat works there (a
 * child given its parent's browser or Desktop, say), or else the chat that
 * opened it while that chat works there. Null when neither works there.
 *
 * The caller comes first because an agent reaches a personal machine only
 * with its own running attempt's per-chat permission, which belongs to its
 * own chat: routing its request through the opener's chat pairs its attempt
 * with another chat, and the machine refuses it even while both chats work
 * there. */
export function connectedInteractionRouteSession<S extends { activeSandboxId?: string | null }>(
  machineId: string,
  source: S | null,
  caller: S | null,
): S | null {
  if (caller?.activeSandboxId === machineId) return caller;
  if (source?.activeSandboxId === machineId) return source;
  return null;
}

/** The agent chat a grant acts for, or null for a person or service. */
export function agentCallerSessionId(grant: AccessGrant): string | null {
  if (grant.principalKind !== "agent_attempt") return null;
  const sessionId = grant.metadata?.["sessionId"];
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}
