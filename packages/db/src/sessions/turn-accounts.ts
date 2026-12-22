import type {
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import {
  getAcceptedSubscriptionParentAuthority,
  getAcceptedSubscriptionTurnAuthority,
} from "../accepted-subscription-authority";
import { type Database, withWorkspaceRls } from "../database";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import { SessionControlInvariantError } from "../session-control/errors";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import type { FrozenXaiExecutionAuthority } from "./system-update-batches";

export const getSessionTurnClaudeProviderAccountAuthoritySnapshot = (
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
) => getAcceptedSubscriptionTurnAuthority(db, "claude", workspaceId, sessionId, turnId);

export const getSessionParentClaudeProviderAccountAuthority = (
  db: Database,
  workspaceId: string,
  childSessionId: string,
) => getAcceptedSubscriptionParentAuthority(db, "claude", workspaceId, childSessionId);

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

export async function getSessionParentMcpAccountBindings(
  db: Database,
  workspaceId: string,
  childSessionId: string,
): Promise<McpConnectionAccountBinding[] | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [child] = await scopedDb
      .select({
        parentSessionId: schema.sessions.parentSessionId,
        parentTurnId: schema.sessions.parentTurnId,
      })
      .from(schema.sessions)
      .where(
        and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, childSessionId)),
      )
      .limit(1);
    if (!child?.parentSessionId || !child.parentTurnId) return null;
    return await mcpAccountBindingsForTurnInTransaction(
      scopedDb,
      workspaceId,
      child.parentSessionId,
      child.parentTurnId,
    );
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

export async function getSessionParentPersonalConnectionDelegations(
  db: Database,
  workspaceId: string,
  childSessionId: string,
): Promise<McpPersonalConnectionDelegation[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [child] = await scopedDb
      .select({
        parentSessionId: schema.sessions.parentSessionId,
        parentTurnId: schema.sessions.parentTurnId,
      })
      .from(schema.sessions)
      .where(
        and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, childSessionId)),
      )
      .limit(1);
    if (!child?.parentSessionId || !child.parentTurnId) return [];
    return await personalConnectionDelegationsForTurnInTransaction(
      scopedDb,
      workspaceId,
      child.parentSessionId,
      child.parentTurnId,
    );
  });
}

export async function getSessionParentXaiProviderAccountAuthority(
  db: Database,
  workspaceId: string,
  childSessionId: string,
): Promise<FrozenXaiExecutionAuthority> {
  return getAcceptedSubscriptionParentAuthority(db, "xai", workspaceId, childSessionId);
}
