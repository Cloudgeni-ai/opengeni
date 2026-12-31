import {
  type LineageNode,
  type Session,
  type SessionUnattendedSetting,
  resolveSessionUnattended,
  sessionMetadataUnattended,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls, readInWorkspace } from "../database";
import { anyOf } from "../sql-arrays";
import { othersPrivateSlackChatSql } from "./private-slack";
import { withRequiresActionSince } from "./list-filters";
import { sessionMcpServerMetadataForSessions } from "./mcp-servers";
import type { SessionSkillsRead, SessionWithoutSkills } from "./row-types";
import {
  canonicalSessionRowsFromEventCursors,
  mapSession,
  mapSessionIfPresent,
  omitSessionSkills,
  sessionControlProjections,
  sessionReadColumns,
  sessionRowWithSkillsColumns,
} from "./session-rows";
import { sessionRequiresActionSinceForSessions } from "./tree-stats";

/** The top of a worker chain, as it runs now. */
export type SessionChainRoot = {
  rootSessionId: string;
  /** Whether no person answers in the root chat right now. */
  rootUnattended: boolean;
  /**
   * Metadata of the exact root turn that started this chain, through each
   * child's immutable parent turn. Null when that lineage is not recorded
   * (legacy children) or the turn is gone.
   */
  rootTurnMetadata: Record<string, unknown> | null;
};

const SESSION_CHAIN_MAX_HOPS = 64;

async function sessionExists(
  scopedDb: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const rows = await scopedDb
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
    .limit(1);
  return rows.length > 0;
}

/**
 * The root chat of a worker session and the root turn that started its chain,
 * following `parentSessionId`/`parentTurnId`. Null for a top-level session.
 * Lets a worker act as attended or not the way the chat it works for does: a
 * worker spawned by a scheduled or unattended run has nobody to answer it.
 */
export async function getSessionChainRoot(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionChainRoot | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    let currentId = sessionId;
    let rootTurnId: string | null = null;
    for (let hop = 0; hop <= SESSION_CHAIN_MAX_HOPS; hop += 1) {
      const [row] = await scopedDb
        .select({
          parentSessionId: schema.sessions.parentSessionId,
          parentTurnId: schema.sessions.parentTurnId,
          unattendedSetting: schema.sessions.unattendedSetting,
          metadata: schema.sessions.metadata,
          forkedFromSessionId: schema.sessions.forkedFromSessionId,
        })
        .from(schema.sessions)
        .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, currentId)))
        .limit(1);
      if (!row) {
        // A tree is deleted as a whole, so a deletion takes the start with it.
        if (currentId === sessionId || !(await sessionExists(scopedDb, workspaceId, sessionId)))
          return null;
        throw new Error("session chain root is unavailable");
      }
      if (row.parentSessionId) {
        rootTurnId = row.parentTurnId;
        currentId = row.parentSessionId;
        continue;
      }
      if (currentId === sessionId) return null;
      const [turn] = rootTurnId
        ? await scopedDb
            .select({ metadata: schema.sessionTurns.metadata })
            .from(schema.sessionTurns)
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, workspaceId),
                eq(schema.sessionTurns.sessionId, currentId),
                eq(schema.sessionTurns.id, rootTurnId),
              ),
            )
            .limit(1)
        : [];
      return {
        rootSessionId: currentId,
        rootUnattended: resolveSessionUnattended({
          setting: (row.unattendedSetting as SessionUnattendedSetting | null) ?? null,
          createdUnattended: sessionMetadataUnattended(row.metadata),
          forked: row.forkedFromSessionId !== null,
        }),
        rootTurnMetadata: turn?.metadata ?? null,
      };
    }
    throw new Error("session chain is deeper than any admitted worker chain");
  });
}

/**
 * Resolve ANY session that belongs to a shared-sandbox group (addendum 05 §D.3,
 * stress (e)). Used by the create-session `sandbox:{groupId}` join path to (1)
 * prove the group exists and (2) inherit its box's (backend, os).
 *
 * `workspaceId` is a MANDATORY access boundary, NOT optional: the group uuid is
 * caller-supplied, so the workspace filter (inside RLS) is what forbids a
 * cross-workspace join — a foreign group returns null → the caller 404s. The
 * group uuid itself is never an authorization boundary. Returns the first member
 * session (any one suffices to read the shared box's backend/os); null when the
 * group has no session in this workspace.
 */
export async function getAnySessionInGroup(
  db: Database,
  workspaceId: string,
  sandboxGroupId: string,
  /** Who asks: somebody else's private Slack chat is no member they can join. */
  viewer?: { subjectId: string | null; rootSessionId?: string | null },
): Promise<Session | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const member = scopedDb
      .select(sessionRowWithSkillsColumns)
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.sandboxGroupId, sandboxGroupId),
          viewer
            ? sql`not ${othersPrivateSlackChatSql(
                {
                  workspaceId: sql`${schema.sessions.workspaceId}`,
                  rootSessionId: sql`${schema.sessions.rootSessionId}`,
                },
                viewer,
              )}`
            : undefined,
        ),
      )
      .limit(1);
    // Another member stands for the group when the one just read was deleted.
    const gone = new Set<string>();
    for (;;) {
      const [row] = await member.execute();
      if (!row) return null;
      if (gone.has(row.id)) throw new Error(`Session ${row.id} is listed but cannot be read`);
      const [canonical] = await canonicalSessionRowsFromEventCursors(scopedDb, workspaceId, [row]);
      const session = canonical && (await mapSessionIfPresent(scopedDb, canonical));
      if (session) return session;
      gone.add(row.id);
    }
  });
}

// M3 rig sharing gate: the distinct frozen rig_version_ids across a group's
// sessions. The box's rig-baked
// setup is fixed at cold-create, so a session joining a group must carry the
// SAME rig_version_id (or the join is a genuine shared-state conflict). A null
// entry means a rig-less member (compatible only with another rig-less join).
export async function listDistinctRigVersionIdsInGroup(
  db: Database,
  workspaceId: string,
  sandboxGroupId: string,
): Promise<Array<string | null>> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .selectDistinct({ rigVersionId: schema.sessions.rigVersionId })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.sandboxGroupId, sandboxGroupId),
        ),
      );
    return rows.map((r) => r.rigVersionId ?? null);
  });
}

export type SessionLineage = {
  ancestors: Session[];
  children: LineageNode[];
  truncated: boolean;
};

/** A lineage whose sessions were read without their Skill folders. */
export type SessionLineageWithoutSkills = {
  ancestors: SessionWithoutSkills[];
  children: LineageNodeWithoutSkills[];
  truncated: boolean;
};

export type LineageNodeWithoutSkills = {
  session: SessionWithoutSkills;
  children: LineageNodeWithoutSkills[];
};

/**
 * Resolve a session tree to its root without materializing the full lineage.
 * Every recursive hop stays workspace-scoped and invalid/cyclic/deep chains
 * fail closed instead of returning an ambiguous credential authority.
 */
export async function getSessionRootId(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<{
      id: string;
      parentSessionId: string | null;
      depth: number;
      cycle: boolean;
    }>(sql`
      with recursive lineage(id, parent_session_id, depth, path, cycle) as (
        select
          ${schema.sessions.id},
          ${schema.sessions.parentSessionId},
          0,
          array[${schema.sessions.id}],
          false
        from ${schema.sessions}
        where ${schema.sessions.workspaceId} = ${workspaceId}
          and ${schema.sessions.id} = ${sessionId}
        union all
        select
          parent.id,
          parent.parent_session_id,
          lineage.depth + 1,
          lineage.path || parent.id,
          parent.id = any(lineage.path)
        from ${schema.sessions} parent
        join lineage on lineage.parent_session_id = parent.id
        where parent.workspace_id = ${workspaceId}
          and not lineage.cycle
          and lineage.depth < 64
      )
      select
        id,
        parent_session_id as "parentSessionId",
        depth,
        cycle
      from lineage
      order by depth desc
      limit 1
    `);
    const root = rows[0];
    if (!root) return null;
    if (root.cycle || root.parentSessionId !== null || Number(root.depth) >= 64) {
      throw new Error(`session lineage for ${sessionId} has no valid workspace root`);
    }
    return root.id;
  });
}

type LineageIdRow = {
  id: string;
  parentSessionId: string | null;
  depth: number;
  path: string[];
  cycle: boolean;
};

/** Descendants a lineage read lists: depth 5 and this many rows at most. */
export const SESSION_TREE_DESCENDANT_LIMIT = 200;

/**
 * Descendants of a session, shallower before deeper and newest first within a
 * level, so a long fleet loses its oldest grandchildren first. Returns one row
 * more than the limit when there are more.
 */
async function selectSessionDescendantRows(
  scopedDb: Database,
  workspaceId: string,
  sessionId: string,
): Promise<LineageIdRow[]> {
  return (await scopedDb.execute(sql<LineageIdRow>`
    with recursive descendants(id, parent_session_id, created_at, depth, path) as (
      select child.id, child.parent_session_id, child.created_at, 1, array[${sessionId}, child.id]
      from ${schema.sessions} child
      where child.workspace_id = ${workspaceId}
        and child.parent_session_id = ${sessionId}
      union all
      select child.id, child.parent_session_id, child.created_at, descendants.depth + 1, descendants.path || child.id
      from ${schema.sessions} child
      join descendants on child.parent_session_id = descendants.id
      where child.workspace_id = ${workspaceId}
        and descendants.depth < 5
        and not child.id = any(descendants.path)
    )
    select id, parent_session_id as "parentSessionId", depth, path, false as cycle
    from descendants
    order by depth, created_at desc, id desc
    limit ${SESSION_TREE_DESCENDANT_LIMIT + 1}
  `)) as LineageIdRow[];
}

/**
 * A session and the descendants its lineage lists, in that order, or null when
 * the session is not visible in the workspace. Ids only: callers authorize
 * each session before using it.
 */
export async function listSessionTreeIds(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string[] | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rootRows = await scopedDb.execute<{ id: string }>(sql`
      select id from ${schema.sessions}
      where ${schema.sessions.workspaceId} = ${workspaceId} and ${schema.sessions.id} = ${sessionId}
      limit 1
    `);
    if (rootRows.length === 0) return null;
    const rows = await selectSessionDescendantRows(scopedDb, workspaceId, sessionId);
    return [sessionId, ...rows.slice(0, SESSION_TREE_DESCENDANT_LIMIT).map((row) => row.id)];
  });
}

/**
 * Read the full lineage slice around a session. Every recursive step carries
 * workspace_id as a hard predicate; a foreign parent/child id is invisible even
 * before RLS is considered. Up to 63 ancestors are returned root-first; an
 * invalid, cyclic, foreign, or deeper chain fails closed instead of presenting
 * a partial path as if it were rooted. Descendants are capped at depth 5 and
 * 200 total rows, returned as a nested tree with each level newest first (as
 * the sidebar lists chats). The cap keeps shallower agents before deeper ones
 * and newer before older, so a long fleet loses its oldest grandchildren
 * first, never a direct child picked at random. A response that never carries
 * the Skill folders passes `skills: "omit"`.
 */
export async function getSessionLineage(
  db: Database,
  workspaceId: string,
  sessionId: string,
  skills: SessionSkillsRead,
): Promise<SessionLineageWithoutSkills | null>;

export async function getSessionLineage(
  db: Database,
  workspaceId: string,
  sessionId: string,
  skills?: "read",
): Promise<SessionLineage | null>;

export async function getSessionLineage(
  db: Database,
  workspaceId: string,
  sessionId: string,
  skills: SessionSkillsRead = "read",
): Promise<SessionLineage | SessionLineageWithoutSkills | null> {
  const descendantLimit = SESSION_TREE_DESCENDANT_LIMIT;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    // Existence check on the ALREADY-SCOPED connection — never a nested
    // withWorkspaceRls (getSession opens its own scoped transaction, which
    // acquires a SECOND pooled connection while this one is held; under load
    // that is a classic pool-starvation deadlock).
    const rootRows = await scopedDb.execute<{ id: string }>(sql`
      select id from ${schema.sessions}
      where ${schema.sessions.workspaceId} = ${workspaceId} and ${schema.sessions.id} = ${sessionId}
      limit 1
    `);
    if (rootRows.length === 0) {
      return null;
    }

    const ancestorLineageRows = (await scopedDb.execute(sql<LineageIdRow>`
      with recursive ancestors(id, parent_session_id, depth, path, cycle) as (
        select ${schema.sessions.id}, ${schema.sessions.parentSessionId}, 0, array[${schema.sessions.id}], false
        from ${schema.sessions}
        where ${schema.sessions.workspaceId} = ${workspaceId}
          and ${schema.sessions.id} = ${sessionId}
        union all
        select
          parent.id,
          parent.parent_session_id,
          ancestors.depth + 1,
          ancestors.path || parent.id,
          parent.id = any(ancestors.path)
        from ${schema.sessions} parent
        join ancestors on ancestors.parent_session_id = parent.id
        where parent.workspace_id = ${workspaceId}
          and not ancestors.cycle
          and ancestors.depth < 64
      )
      select id, parent_session_id as "parentSessionId", depth, path, cycle
      from ancestors
      order by depth desc
    `)) as LineageIdRow[];
    const frontier = ancestorLineageRows[0];
    // Deleted since the check above.
    if (!frontier) return null;
    if (frontier.cycle || frontier.parentSessionId !== null || Number(frontier.depth) >= 64) {
      throw new Error(`session lineage for ${sessionId} has no valid workspace root`);
    }
    const ancestorRows = ancestorLineageRows.filter((row) => row.depth > 0);

    const childRows = await selectSessionDescendantRows(scopedDb, workspaceId, sessionId);
    const truncated = childRows.length > descendantLimit;
    const descendantRows = truncated ? childRows.slice(0, descendantLimit) : childRows;

    const lineageRows = [...ancestorRows, ...descendantRows];
    const ids = [...new Set(lineageRows.map((row) => row.id))];
    if (ids.length === 0) {
      return { ancestors: [], children: [], truncated: false };
    }
    const rows = await scopedDb
      .select(sessionReadColumns(skills))
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), anyOf(schema.sessions.id, ids)));
    const canonicalRows = await canonicalSessionRowsFromEventCursors(scopedDb, workspaceId, rows);
    const grouped = await sessionMcpServerMetadataForSessions(
      scopedDb,
      workspaceId,
      canonicalRows.map((row) => row.id),
    );
    const controls = await sessionControlProjections(scopedDb, workspaceId, ids);
    const requiresActionSince = await sessionRequiresActionSinceForSessions(
      scopedDb,
      workspaceId,
      canonicalRows.filter((row) => row.status === "requires_action").map((row) => row.id),
    );
    const omitUnreadSkills = (session: Session): Session | SessionWithoutSkills =>
      skills === "read" ? session : omitSessionSkills(session);
    const sessionsById = new Map(
      canonicalRows.flatMap((row) => {
        const control = controls.get(row.id);
        if (!control) return [];
        const session = omitUnreadSkills(
          withRequiresActionSince(
            mapSession(row, control, grouped.get(row.id) ?? []),
            requiresActionSince,
          ),
        );
        return [[row.id, session] as const];
      }),
    );
    // Relatives missing by now usually went with the whole tree.
    if (sessionsById.size < ids.length && !(await sessionExists(scopedDb, workspaceId, sessionId)))
      return null;

    const ancestors = ancestorRows
      .map((row) => sessionsById.get(row.id))
      .filter((session): session is Session | SessionWithoutSkills => Boolean(session));

    const nodesById = new Map<string, LineageNodeWithoutSkills>();
    for (const row of descendantRows) {
      const session = sessionsById.get(row.id);
      if (session) {
        nodesById.set(row.id, { session, children: [] });
      }
    }
    const children: LineageNodeWithoutSkills[] = [];
    for (const row of descendantRows) {
      const node = nodesById.get(row.id);
      if (!node) continue;
      if (row.parentSessionId === sessionId) {
        children.push(node);
      } else {
        nodesById.get(row.parentSessionId ?? "")?.children.push(node);
      }
    }
    // Read with the Skill folders, every node carries them.
    return { ancestors, children, truncated } as SessionLineage | SessionLineageWithoutSkills;
  });
}

// Enumerate the session ids in a group (workspace-scoped). The shared-exposure
// disclosure surfaces the OTHER sessions' ids ONLY — never their goal/metadata/
// conversation. The query selects ONLY the id column (id is the disclosure
// boundary; stress g). RLS-scoped: a foreign-workspace group returns no rows.
export async function listSessionIdsInGroup(
  db: Database,
  workspaceId: string,
  sandboxGroupId: string,
): Promise<string[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await rawRows<{ id: string }>(
      scopedDb,
      sql`
      select id from sessions
      where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId}
      order by created_at asc
    `,
    );
    return rows.map((r) => r.id);
  });
}

/**
 * Count every session on a sandbox group, including Only-me sessions the
 * caller cannot read. Whether a box is shared is a property of the box, so the
 * shared-exposure disclosure must not depend on the caller's visibility. Only
 * a number leaves this function; member ids stay actor-scoped
 * (listSessionIdsInGroup).
 */
export async function countAllSessionsInGroup(
  db: Database,
  workspaceId: string,
  sandboxGroupId: string,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    await scopedDb.execute(sql`select set_config('opengeni.subject_id', '', true)`);
    const [row] = await rawRows<{ count: number }>(
      scopedDb,
      sql`select count(*)::int as count from sessions
      where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId}`,
    );
    return Number(row?.count ?? 0);
  });
}
