import type { Session, SessionToolPolicy, ToolRef } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls, withWorkspaceSessionActivityRls } from "../database";
import { sessionMcpServerMetadataForSessions } from "./mcp-servers";
import {
  canonicalSessionRowsFromEventCursors,
  mapSessionWithControl,
  sessionRowWithSkillsColumns,
} from "./session-rows";

/** Read the canonical sequence without materializing the session presentation. */
export async function getSessionEventSequence(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<number | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ lastSequence: schema.sessionEventCursors.lastSequence })
      .from(schema.sessions)
      .leftJoin(
        schema.sessionEventCursors,
        and(
          eq(schema.sessionEventCursors.sessionId, schema.sessions.id),
          eq(schema.sessionEventCursors.accountId, schema.sessions.accountId),
          eq(schema.sessionEventCursors.workspaceId, schema.sessions.workspaceId),
        ),
      )
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!row) return null;
    if (row.lastSequence === null) {
      throw new Error(`Session event cursor invariant failed for session ${sessionId}`);
    }
    return row.lastSequence;
  });
}

/** Who can open a chat: the workspace, or only its owner. Null when it does not exist. */
export async function getSessionVisibility(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<"workspace_shared" | "user_private" | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ visibility: schema.sessions.visibility })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    const visibility = row?.visibility ?? null;
    return visibility === "workspace_shared" || visibility === "user_private" ? visibility : null;
  });
}

export async function getSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<Session | null> {
  return readSession(db, workspaceId, sessionId, "full");
}

/** The tool configuration of sessions a schedule runs in, read in one
 * workspace-scoped pass: the same row visibility as {@link getSession}, without
 * its control, event-cursor and effective-model reads. Missing ids are absent. */
export async function getSessionToolConfigs(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<Map<string, Pick<Session, "id" | "tools" | "toolPolicy" | "mcpServers">>> {
  const configs = new Map<string, Pick<Session, "id" | "tools" | "toolPolicy" | "mcpServers">>();
  const ids = [...new Set(sessionIds)];
  if (ids.length === 0) return configs;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        id: schema.sessions.id,
        tools: schema.sessions.tools,
        toolPolicy: schema.sessions.toolPolicy,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), inArray(schema.sessions.id, ids)));
    const servers = await sessionMcpServerMetadataForSessions(
      scopedDb,
      workspaceId,
      rows.map((row) => row.id),
    );
    for (const row of rows) {
      configs.set(row.id, {
        id: row.id,
        tools: row.tools as ToolRef[],
        toolPolicy: row.toolPolicy as SessionToolPolicy,
        mcpServers: servers.get(row.id) ?? [],
      });
    }
    return configs;
  });
}

/** Fresh admission read; retain canonical control/policy/row validation without UI decorations. */
export async function getSessionModelGate(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<Pick<Session, "model" | "codexCompactionMode"> | null> {
  const session = await readSession(db, workspaceId, sessionId, "model_gate");
  return session
    ? { model: session.model, codexCompactionMode: session.codexCompactionMode }
    : null;
}

async function readSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
  presentation: "full" | "model_gate",
): Promise<Session | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    // The model gate returns only the model fields, so it leaves the Skill
    // folders unread; a full read takes them from the same statement.
    const sessionWhere = and(
      eq(schema.sessions.workspaceId, workspaceId),
      eq(schema.sessions.id, sessionId),
    );
    const [row] =
      presentation === "full"
        ? await scopedDb
            .select(sessionRowWithSkillsColumns)
            .from(schema.sessions)
            .where(sessionWhere)
            .limit(1)
        : await scopedDb
            .select()
            .from(schema.sessions)
            .where(sessionWhere)
            .limit(1)
            .then((rows) => rows.map((sessionRow) => ({ ...sessionRow, skills: [] })));
    if (!row) return null;
    // mapSessionWithControl applies the effective policy after loading control.
    // Do not perform the same policy projection twice in this scoped read.
    const [session] = await canonicalSessionRowsFromEventCursors(
      scopedDb,
      workspaceId,
      [row],
      false,
    );
    if (!session) throw new Error(`Session event cursor missing for session ${row.id}`);
    const grouped =
      presentation === "full"
        ? await sessionMcpServerMetadataForSessions(scopedDb, workspaceId, [row.id])
        : null;
    return await mapSessionWithControl(
      scopedDb,
      session,
      grouped?.get(row.id) ?? [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      presentation,
    );
  });
}

/**
 * Count sessions still attached to a live Temporal workflow: queued, running,
 * or awaiting an approval (requires_action). idle has no running execution and
 * failed/cancelled are terminal, so neither blocks a workspace delete. The
 * delete path uses this to refuse (409) while a session could still be running
 * in Temporal, since there is no clean session-terminate to call first.
 */
export async function countActiveSessionsForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [{ count } = { count: 0 }] = await scopedDb
      .select({
        count: sql<number>`count(*)::int`,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          inArray(schema.sessions.status, ["queued", "running", "requires_action"]),
        ),
      );
    return Number(count);
  });
}

/** Immutable creation evidence for scheduled-session binding checks, never continuation defaults. */
export async function getSessionCreationExecutionPolicy(
  db: Database,
  workspaceId: string,
  sessionId: string,
) {
  return withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        model: schema.sessions.model,
        reasoningEffort: schema.sessions.reasoningEffort,
        latencyMode: schema.sessions.latencyMode,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    return row ?? null;
  });
}

export async function requireSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<Session> {
  const session = await getSession(db, workspaceId, sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }
  return session;
}

export async function setTemporalWorkflowId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  workflowId: string,
): Promise<void> {
  await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    await scopedDb
      .update(schema.sessions)
      .set({
        temporalWorkflowId: workflowId,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)));
  });
}
