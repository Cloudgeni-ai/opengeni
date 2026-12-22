import type { DelegatedHumanAuthorization } from "./access-context";

/**
 * Proofs dispatched for an outside agent (a coding agent connected to the
 * organization MCP server, or a personal API key used there), with the app
 * data reach its connection allows. Grants resolved from such a proof carry
 * {@link OUTSIDE_AGENT_GRANT_METADATA_KEY}.
 */
export const outsideAgentProofs = new WeakMap<DelegatedHumanAuthorization, OutsideAgentReach>();

/**
 * What an outside agent may do with app data (read like a viewer, or manage),
 * and the connected agent it is, when it signed in as one (a personal API key
 * has none). Its writes are recorded as that connected agent.
 */
export type OutsideAgentReach = Readonly<{
  appData: "viewer" | "manager";
  connectionId?: string;
}>;

const CONNECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function frozenReach(reach: OutsideAgentReach): OutsideAgentReach {
  return Object.freeze({
    appData: reach.appData === "manager" ? "manager" : "viewer",
    ...(typeof reach.connectionId === "string" && CONNECTION_ID.test(reach.connectionId)
      ? { connectionId: reach.connectionId.toLowerCase() }
      : {}),
  });
}

/** Grant metadata key naming an outside agent's reach (see {@link outsideAgentReach}). */
export const OUTSIDE_AGENT_GRANT_METADATA_KEY = "outsideAgent";

/**
 * The outside-agent reach a grant was resolved with, or null for every other
 * caller. Set only by the server from a verified OAuth connection; it narrows
 * access, and its `connectionId` names the connected agent as the writer.
 */
export function outsideAgentReach(
  grant: { metadata?: Record<string, unknown> | undefined } | null | undefined,
): OutsideAgentReach | null {
  const value = grant?.metadata?.[OUTSIDE_AGENT_GRANT_METADATA_KEY];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return frozenReach(value as OutsideAgentReach);
}

export function withOutsideAgentMetadata<
  T extends { metadata?: Record<string, unknown> | undefined },
>(grant: T, proof: DelegatedHumanAuthorization): T {
  const reach = outsideAgentProofs.get(proof);
  if (!reach) return grant;
  return {
    ...grant,
    metadata: { ...grant.metadata, [OUTSIDE_AGENT_GRANT_METADATA_KEY]: { ...reach } },
  };
}
