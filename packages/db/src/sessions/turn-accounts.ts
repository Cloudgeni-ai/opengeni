import type {
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { getAcceptedSubscriptionTurnAuthority } from "../accepted-subscription-authority";
import { type Database, withWorkspaceRls } from "../database";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import { SessionControlInvariantError } from "../session-control/errors";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";

export const getSessionTurnClaudeProviderAccountAuthoritySnapshot = (
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
) => getAcceptedSubscriptionTurnAuthority(db, "claude", workspaceId, sessionId, turnId);

export async function personalConnectionDelegationsForTurnInTransaction(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<McpPersonalConnectionDelegation[]> {
  const [row] = await db
    .select({ delegations: schema.sessionTurns.personalConnectionDelegations })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.id, turnId),
      ),
    )
    .limit(1);
  return row
    ? parsedPersonalConnectionDelegations(
        row.delegations,
        `session_turns:${workspaceId}:${sessionId}:${turnId}`,
      )
    : [];
}

async function mcpAccountBindingsForTurnInTransaction(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<McpConnectionAccountBinding[] | null> {
  const [row] = await db
    .select({ bindings: schema.sessionTurns.mcpAccountBindings })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.id, turnId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new SessionControlInvariantError(
      `Accepted MCP account authority turn not found: ${sessionId}/${turnId}`,
    );
  }
  return parseAcceptedMcpAccountBindings(row.bindings);
}

export async function getSessionTurnMcpAccountBindings(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<McpConnectionAccountBinding[] | null> {
  return await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await mcpAccountBindingsForTurnInTransaction(scopedDb, workspaceId, sessionId, turnId),
  );
}

/** The exact turn's account intent; null for a turn accepted before intent existed. */
export async function getSessionTurnConnectionAccountIntent(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<ConnectionAccountIntent | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ intent: schema.sessionTurns.connectionAccountIntent })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          eq(schema.sessionTurns.id, turnId),
        ),
      )
      .limit(1);
    if (!row) {
      throw new SessionControlInvariantError(
        `Accepted connection account intent turn not found: ${sessionId}/${turnId}`,
      );
    }
    return parseConnectionAccountIntent(row.intent);
  });
}

export async function getSessionTurnXaiProviderAccountAuthoritySnapshot(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<XaiProviderAccountAuthoritySnapshotV1> {
  return getAcceptedSubscriptionTurnAuthority(db, "xai", workspaceId, sessionId, turnId);
}

export async function getSessionTurnPersonalConnectionDelegations(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<McpPersonalConnectionDelegation[]> {
  return await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await personalConnectionDelegationsForTurnInTransaction(
        scopedDb,
        workspaceId,
        sessionId,
        turnId,
      ),
  );
}
