import { Param, sql } from "drizzle-orm";
import * as schema from "../schema";
import { rawRows, type Database } from "../database";
import { sent } from "../sent-together";
import { SessionControlInvariantError, SessionMissingFromWorkspaceError } from "./errors";
import {
  type AncestryRow,
  type EffectiveControlBlocker,
  SESSION_ANCESTRY_LIMIT,
  asDate,
} from "./types";

type AncestryNode = Omit<AncestryRow, "targetId" | "depth" | "cycle">;

/**
 * The rows of a `targets(id)` CTE: one statement text for any number of ids.
 *
 * The array is read in a subquery so that PostgreSQL estimates the same number
 * of rows whether or not it knows the ids. Unnested directly, one id makes a
 * plan for its values look ten times cheaper than the plan for all values, so
 * PostgreSQL never keeps a plan and plans the whole walk again on every read.
 */
export function targetRows(sessionIds: string[]) {
  if (sessionIds.length === 0) {
    throw new SessionControlInvariantError("At least one target session is required");
  }
  return sql`select unnest((select ${new Param(sessionIds)}::uuid[]))`;
}

/**
 * Each target's session, by key. OFFSET keeps it one probe per target: joined
 * plainly, a workspace much larger than the average one was read whole.
 */
export function targetSessions(workspaceId: string) {
  return sql`targets target
      cross join lateral (
        select * from ${schema.sessions} keyed
        where keyed.workspace_id = ${workspaceId} and keyed.id = target.id
        offset 0
      ) session`;
}

// Who can read a session and who it controls are separate. A paused Only-me
// ancestor still pauses a workspace-visible descendant. The control walk reads
// under the caller's visibility first; only when that chain stops short of a
// root is it re-read in full and the part the caller could not see redacted:
// a hidden ancestor contributes its pause state, never its title, actor or
// reason. The ordinary path costs no extra statement.
// Same label the related-access projection uses for an ancestor the caller cannot read.
export const HIDDEN_ANCESTOR_DISPLAY_NAME = "An ancestor session";

/**
 * Re-run a read outside the active viewer's session visibility, then restore
 * it. Null when no viewer is set: a gap is then a genuine invariant failure.
 *
 * Other reads may be in flight on the same transaction (`readsTogether`), and
 * none of them may run while the visibility is lifted. So the three statements
 * are started in one go: they reach PostgreSQL back to back, with no point at
 * which another read could be sent between them. `read` must therefore start
 * exactly one statement, right when it is called.
 */
export async function readOutsideViewerVisibility<T>(
  db: Database,
  read: () => Promise<T>,
): Promise<T | null> {
  const [row] = await db.execute<{ subjectId: string | null }>(
    sql`select nullif(current_setting('opengeni.subject_id', true), '') as "subjectId"`,
  );
  const viewer = row?.subjectId ?? null;
  if (!viewer) return null;
  // Awaited like the statement inside `read`, so all three take the same steps
  // before they are sent and keep this order.
  const setViewer = async (subjectId: string) =>
    await db.execute(sql`select set_config('opengeni.subject_id', ${subjectId}, true)`);
  const [lifted, value, restored] = await Promise.allSettled([
    setViewer(""),
    // A read that throws before it starts must not leave the visibility lifted.
    (async () => await read())(),
    setViewer(viewer),
  ]);
  if (lifted.status === "rejected") throw lifted.reason;
  if (value.status === "rejected") throw value.reason;
  if (restored.status === "rejected") throw restored.reason;
  return value.value;
}

export async function sessionsHiddenFromViewer(
  db: Database,
  workspaceId: string,
  sessionIds: Iterable<string>,
): Promise<Set<string>> {
  const ids = [...new Set(sessionIds)];
  if (ids.length === 0) return new Set();
  const visible = await db.execute<{ id: string }>(sql`
    select session.id
    from ${schema.sessions} session
    where session.workspace_id = ${workspaceId}
      and session.id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
  `);
  const visibleIds = new Set(visible.map((row: { id: string }) => row.id));
  return new Set(ids.filter((id) => !visibleIds.has(id)));
}

function redactHiddenAncestor<T extends AncestryNode>(row: T): T {
  return {
    ...row,
    title: HIDDEN_ANCESTOR_DISPLAY_NAME,
    directControlChangedBy: null,
    directControlReason: null,
  };
}

/** True when some target's visible chain ends below its root. */
function ancestryStopsShort(rows: AncestryRow[]): boolean {
  const deepest = new Map<string, AncestryRow>();
  for (const row of rows) {
    const current = deepest.get(row.targetId);
    if (!current || Number(row.depth) > Number(current.depth)) deepest.set(row.targetId, row);
  }
  for (const row of deepest.values()) {
    if (row.parentSessionId !== null && !row.cycle && Number(row.depth) < SESSION_ANCESTRY_LIMIT) {
      return true;
    }
  }
  return false;
}

export async function loadTargetAncestryRows(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  /** Its first statement when already sent (see `sendTargetAncestryRows`). */
  sentRows?: Promise<AncestryRow[]>,
): Promise<AncestryRow[]> {
  const visible = await (sentRows ?? queryTargetAncestryRows(db, workspaceId, sessionIds));
  if (!ancestryStopsShort(visible)) return visible;
  const complete = await readOutsideViewerVisibility(db, () =>
    queryTargetAncestryRows(db, workspaceId, sessionIds),
  );
  if (!complete) return visible;
  const visibleIds = new Set(visible.map((row) => row.sessionId));
  return complete.map((row) => (visibleIds.has(row.sessionId) ? row : redactHiddenAncestor(row)));
}

export async function loadAncestryNodes(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<Map<string, AncestryNode>> {
  const visible = await queryAncestryNodes(db, workspaceId, sessionIds);
  const stopsShort = [...visible.values()].some(
    (node) => node.parentSessionId !== null && !visible.has(node.parentSessionId),
  );
  if (!stopsShort) return visible;
  const complete = await readOutsideViewerVisibility(db, () =>
    queryAncestryNodes(db, workspaceId, sessionIds),
  );
  if (!complete) return visible;
  for (const [sessionId, node] of complete) {
    if (!visible.has(sessionId)) complete.set(sessionId, redactHiddenAncestor(node));
  }
  return complete;
}

export const TARGET_PATH_PROJECTION_LIMIT = 128;

/** Send the first statement of `loadTargetAncestryRows` with the ones before it. */
export function sendTargetAncestryRows(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<AncestryRow[]> {
  return sent(queryTargetAncestryRows(db, workspaceId, sessionIds));
}

async function queryTargetAncestryRows(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<AncestryRow[]> {
  return await rawRows<AncestryRow>(
    db,
    sql`
    with recursive targets(id) as (${targetRows(sessionIds)}),
    ancestry as (
      select
        target.id as target_id,
        session.id as session_id,
        session.parent_session_id,
        session.title,
        session.direct_control_state,
        session.direct_pause_revision,
        session.subtree_run_override_revision,
        session.control_version,
        session.direct_control_changed_by,
        session.direct_control_reason,
        session.direct_control_changed_at,
        0::integer as depth,
        array[session.id]::uuid[] as path,
        false as cycle
      from ${targetSessions(workspaceId)}
      union all
      select
        child.target_id,
        parent.id,
        parent.parent_session_id,
        parent.title,
        parent.direct_control_state,
        parent.direct_pause_revision,
        parent.subtree_run_override_revision,
        parent.control_version,
        parent.direct_control_changed_by,
        parent.direct_control_reason,
        parent.direct_control_changed_at,
        child.depth + 1,
        child.path || parent.id,
        parent.id = any(child.path)
      from ancestry child
      join ${schema.sessions} parent
        on parent.workspace_id = ${workspaceId} and parent.id = child.parent_session_id
      where child.parent_session_id is not null
        and not child.cycle
        and child.depth < ${SESSION_ANCESTRY_LIMIT}
    )
    select
      target_id as "targetId",
      session_id as "sessionId",
      parent_session_id as "parentSessionId",
      title,
      direct_control_state as "directState",
      direct_pause_revision as "directPauseRevision",
      subtree_run_override_revision as "subtreeRunOverrideRevision",
      control_version as "controlVersion",
      direct_control_changed_by as "directControlChangedBy",
      direct_control_reason as "directControlReason",
      direct_control_changed_at as "directControlChangedAt",
      depth,
      cycle
    from ancestry
    order by target_id, depth
  `,
  );
}

async function queryAncestryNodes(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<Map<string, AncestryNode>> {
  const rows = await db.execute<AncestryNode>(sql`
    with recursive targets(id) as (${targetRows(sessionIds)}),
    ancestry_ids(id) as (
      select session.id
      from ${targetSessions(workspaceId)}
      union
      select parent.id
      from ancestry_ids child
      cross join lateral (
        select current.parent_session_id from ${schema.sessions} current
        where current.workspace_id = ${workspaceId} and current.id = child.id offset 0
      ) current
      cross join lateral (
        select parent.id from ${schema.sessions} parent
        where parent.workspace_id = ${workspaceId}
          and parent.id = current.parent_session_id offset 0
      ) parent
    )
    select
      session.id as "sessionId",
      session.parent_session_id as "parentSessionId",
      session.title,
      session.direct_control_state as "directState",
      session.direct_pause_revision as "directPauseRevision",
      session.subtree_run_override_revision as "subtreeRunOverrideRevision",
      session.control_version as "controlVersion",
      session.direct_control_changed_by as "directControlChangedBy",
      session.direct_control_reason as "directControlReason",
      session.direct_control_changed_at as "directControlChangedAt"
    from ancestry_ids ancestry
    cross join lateral (
      select * from ${schema.sessions} session
      where session.workspace_id = ${workspaceId} and session.id = ancestry.id offset 0
    ) session
  `);
  return new Map(rows.map((row: AncestryNode) => [row.sessionId, row]));
}

export function ancestryRowsForTarget(
  targetId: string,
  nodes: Map<string, AncestryNode>,
): AncestryRow[] {
  const rows: AncestryRow[] = [];
  const path = new Set<string>();
  let sessionId: string | null = targetId;
  for (let depth = 0; sessionId !== null; depth += 1) {
    const node = nodes.get(sessionId);
    if (!node) break;
    const cycle = path.has(sessionId);
    rows.push({ ...node, targetId, depth, cycle });
    if (cycle || depth >= SESSION_ANCESTRY_LIMIT) break;
    path.add(sessionId);
    sessionId = node.parentSessionId;
  }
  return rows;
}

export function assertCompleteAncestry(sessionId: string, rows: AncestryRow[]): void {
  if (rows.length === 0) {
    throw new SessionMissingFromWorkspaceError(sessionId);
  }
  if (rows.some((row) => row.cycle)) {
    throw new SessionControlInvariantError(`Session ${sessionId} has cyclic ancestry`);
  }
  const last = rows.at(-1)!;
  const depth = Number(last.depth);
  if (last.parentSessionId !== null) {
    throw new SessionControlInvariantError(
      depth >= SESSION_ANCESTRY_LIMIT
        ? `Session ${sessionId} ancestry exceeds ${SESSION_ANCESTRY_LIMIT}`
        : `Session ${sessionId} has a missing ancestor ${last.parentSessionId}`,
    );
  }
}

export function blockerForSession(row: AncestryRow, revision: number): EffectiveControlBlocker {
  return {
    kind: "session",
    sessionId: row.sessionId,
    displayName: row.title?.trim() || "Untitled session",
    actor: row.directControlChangedBy,
    reason: row.directControlReason,
    changedAt: asDate(row.directControlChangedAt),
    revision,
  };
}
