import type { Session, SessionToolPolicy, ToolRef } from "@opengeni/contracts";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withSessionReadRls, withWorkspaceRls } from "../database";
import { readsTogether } from "../database/reads-together";
import { serializeEffectiveSessionControl } from "../session-control/discovery-control";
import { readSessionControl } from "../session-control/effective-control";
import { SessionMissingFromWorkspaceError } from "../session-control/errors";
import { withEffectiveSessionPolicy } from "../session-execution-policy";
import { readSubscriptionCoreCodexCurrentSelections } from "../subscriptions/session-selections";
import { withCurrentSessionInputWait } from "./input-wait-state";
import { sessionMcpServerMetadataForSessions } from "./mcp-servers";
import {
  mapSession,
  readSessionDispatchWait,
  readSessionEventCursors,
  sessionCodexSelection,
  sessionOrgAgentProjection,
  sessionRowAtCursor,
  sessionRowWithSkillsColumns,
  withSessionFacts,
} from "./session-rows";
import { sessionIdsWithHandledFailure, sessionIdsWithQuestionsWithAgent } from "./tree-stats";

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
  return await withSessionReadRls(db, { workspaceId, sharedRead: true }, async (scopedDb) => {
    const read = await readSessionParts(workspaceId, sessionId, presentation)(scopedDb);
    if (!read) return null;
    const { row, session, facts } = read;
    if (!facts) return session;
    // Alone, after every other read: it changes a setting while it reads.
    return withSessionFacts(session, {
      ...facts,
      orgAgent: await sessionOrgAgentProjection(scopedDb, row),
    });
  });
}

/**
 * Everything a chat's `Session` is made of, waiting for the database twice: for
 * what its id finds, and then for what the row says to look for. The model gate
 * needs the canonical control, policy and row, but none of the decorations.
 */
function readSessionParts(
  workspaceId: string,
  sessionId: string,
  presentation: "full" | "model_gate",
) {
  const full = presentation === "full";
  return readsTogether(async (tx, start) => {
    const found = [
      start(readSessionRow(tx, workspaceId, sessionId, full)),
      start(readSessionEventCursors(tx, workspaceId, [sessionId])),
      full ? start(sessionMcpServerMetadataForSessions(tx, workspaceId, [sessionId])) : undefined,
    ] as const;
    // After the cursor: whoever follows the chat from there gets every pause
    // that isn't in this control yet.
    const controlled = start(readSessionControl(tx, workspaceId, sessionId));
    const [stored, cursors, servers] = await Promise.all(found);
    if (!stored) return null;
    const row = sessionRowAtCursor(stored, cursors);
    // The control of a chat with a parent or children takes a second question,
    // so only what depends on it waits for it.
    const dispatchWaitOnceControlled = async () => {
      const control = await controlled;
      return full && control?.state === "active"
        ? await start(readSessionDispatchWait(tx, row))
        : null;
    };
    const [policy, waiting, failures, questions, codexCurrentSelection, control, dispatchWait] =
      await Promise.all([
        start(withEffectiveSessionPolicy(tx, workspaceId, [row])),
        full ? start(withCurrentSessionInputWait(tx, workspaceId, [row])) : [row],
        full ? start(sessionIdsWithHandledFailure(tx, workspaceId, [row])) : undefined,
        full ? start(sessionIdsWithQuestionsWithAgent(tx, workspaceId, [row])) : undefined,
        full
          ? start(sessionCodexSelection(tx, row, readSubscriptionCoreCodexCurrentSelections))
          : null,
        controlled,
        dispatchWaitOnceControlled(),
      ]);
    // Deleted since its row was read.
    if (!control) throw new SessionMissingFromWorkspaceError(row.id);
    const session = mapSession(
      {
        ...waiting[0]!,
        model: policy[0]!.model,
        reasoningEffort: policy[0]!.reasoningEffort,
        latencyMode: policy[0]!.latencyMode,
        ...(failures?.has(row.id) ? { failureHandled: true } : {}),
        ...(questions?.has(row.id) ? { questionWithAgent: true } : {}),
      },
      serializeEffectiveSessionControl(control),
      servers?.get(row.id) ?? [],
    );
    return { row, session, facts: full ? { dispatchWait, codexCurrentSelection } : null };
  });
}

/** The model gate returns only the model fields, so it leaves the Skill folders
 * unread; a full read takes them from the same statement. */
async function readSessionRow(
  db: Database,
  workspaceId: string,
  sessionId: string,
  withSkills: boolean,
) {
  const where = and(
    eq(schema.sessions.workspaceId, workspaceId),
    eq(schema.sessions.id, sessionId),
  );
  if (withSkills) {
    const [row] = await db
      .select(sessionRowWithSkillsColumns)
      .from(schema.sessions)
      .where(where)
      .limit(1);
    return row;
  }
  const [row] = await db.select().from(schema.sessions).where(where).limit(1);
  return row ? { ...row, skills: [] } : undefined;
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
