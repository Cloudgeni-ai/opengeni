import type { AccessGrant, SessionTurnSurface } from "@opengeni/contracts";
import type { AccessGrantAuthorization } from "./access";
import { currentSiteSessionOrigin } from "./site-session-origin";

/**
 * Resolve the content-free product surface a request entered through.
 *
 * The result is a label frozen on the accepted turn, mainly for analytics. It
 * says where a request came in, not who wrote it: an agent's request from a
 * Site page is `site`, not `agent`. Never decide access or authorship by it; a
 * submitted message's `lineage.actor` says who submitted it. The one place it
 * affects authority is Site Data, where a `site` surface only narrows an agent
 * to viewer reach (apps/api/src/site-data/service.ts).
 *
 * It reads trusted provenance only where it already exists: an explicit
 * entry-point choice (Slack, automations, maintenance), the API-validated Site
 * scope, and the access path the grant was resolved from. A grant whose path
 * this function cannot place yields null rather than a guess.
 */
export function resolveTurnSurface(input: {
  grant: AccessGrant;
  authorization?: AccessGrantAuthorization | null | undefined;
  /** An entry point that knows its surface (for example Slack) passes it here. */
  requested?: SessionTurnSurface | null | undefined;
}): SessionTurnSurface | null {
  if (input.requested) return input.requested;
  if (currentSiteSessionOrigin()) return "site";
  const { grant } = input;
  const metadata = grant.metadata ?? {};
  if (
    grant.principalKind === "agent_attempt" ||
    metadata.turnId !== undefined ||
    metadata.attemptId !== undefined
  ) {
    return "agent";
  }
  if (metadata.externalActor !== undefined) return "embedded";
  if (metadata.mcpOAuth === true) return "mcp";
  if (grant.principalKind === "api_key" || grant.principalKind === "configured_key") {
    return "api_key";
  }
  if (metadata.delegated === true || grant.serviceInitiator) return "embedded";
  if (
    input.authorization?.canonicalManagedHumanSession ||
    input.authorization?.canonicalLocalHumanSession
  ) {
    return "web";
  }
  return grant.principalKind === "human_session" ? "web" : null;
}
