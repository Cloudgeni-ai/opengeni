import {
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  McpPersonalConnectionDelegations,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import { type SessionCommandActor } from "../session-control/types";
import { SessionControlInvariantError } from "../session-control/errors";

export async function personalConnectionDelegationsForAgentActor(
  db: Database,
  workspaceId: string,
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }>,
): Promise<{
  delegations: McpPersonalConnectionDelegation[];
  mcpAccountBindings: McpConnectionAccountBinding[] | null;
  connectionAuthoritySubjectId: string | null;
}> {
  const [row] = await db
    .select({
      delegations: schema.sessionTurns.personalConnectionDelegations,
      mcpAccountBindings: schema.sessionTurns.mcpAccountBindings,
      initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, actor.sessionId),
        eq(schema.sessionTurns.id, actor.turnId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new SessionControlInvariantError(
      `Agent authority turn not found: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  const parsed = McpPersonalConnectionDelegations.safeParse(row.delegations);
  if (!parsed.success) {
    throw new SessionControlInvariantError(
      `Agent authority turn has malformed personal MCP delegation state: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  // New agent work inherits the exact originating turn's sender and accounts.
  const delegations = parsed.data.map((delegation) => ({ ...delegation }));
  const mcpAccountBindings = parseAcceptedMcpAccountBindings(row.mcpAccountBindings);
  if (delegations.length === 0) {
    return { delegations, mcpAccountBindings, connectionAuthoritySubjectId: null };
  }
  const connectionAuthoritySubjectId = row.initiatingHumanSubjectId;
  if (!connectionAuthoritySubjectId) {
    throw new SessionControlInvariantError(
      `Agent authority turn lost its causal human: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  for (const delegation of delegations) {
    if (delegation.ownerSubjectId !== connectionAuthoritySubjectId) {
      throw new SessionControlInvariantError(
        `Agent authority turn causal human does not own retained connection authority: ${actor.sessionId}/${actor.turnId}`,
      );
    }
  }
  return { delegations, mcpAccountBindings, connectionAuthoritySubjectId };
}

/**
 * The sender's exact causal human. Agent-originated work keeps this human for
 * permissions and provenance, but never the sender's subscription pool: the
 * receiving session's own accepted work owns that (see
 * `receiverSubscriptionAuthorityInTransaction`).
 */
export async function subscriptionCausalHumanForAgentActor(
  db: Database,
  workspaceId: string,
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }>,
): Promise<string | null> {
  const [row] = await db
    .select({
      initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
      initiatorKind: schema.sessionTurns.initiatorKind,
      initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, actor.sessionId),
        eq(schema.sessionTurns.id, actor.turnId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new SessionControlInvariantError(
      `Agent subscription authority turn not found: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  return (
    row.initiatingHumanSubjectId ??
    (row.initiatorKind === "subject" ? row.initiatorSubjectId : null)
  );
}
