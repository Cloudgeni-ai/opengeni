import type { Workspace } from "@opengeni/contracts";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "../database";
import { joinedWorkspaceIsNotPersonal } from "../personal-workspace-membership";
import {
  mapWorkspace,
  mapWorkspaceProjections,
  readWorkspaceControlProjection,
  readWorkspaceKindProjection,
  workspaceControlProjection,
} from "./rows";

/** The most workspaces one list page holds. */
export const WORKSPACE_PAGE_MAX_LIMIT = 200;

/** A list page's size when the caller names none. */
export const WORKSPACE_PAGE_DEFAULT_LIMIT = 100;

/**
 * Which workspaces a list page draws from: a subject's shared workspace
 * memberships, an organization's shared workspaces (optionally narrowed to
 * an API key's scope), or exact ids already granted to the caller.
 */
export type WorkspacePageSource =
  | { kind: "subject"; subjectId: string }
  | { kind: "organization"; accountId: string; workspaceIds?: readonly string[] | null }
  | { kind: "ids"; workspaceIds: readonly string[] };

export type WorkspacePage = { workspaces: Workspace[]; nextCursor: string | null };

export class WorkspacePageCursorError extends Error {
  constructor() {
    super("cursor is not a workspace list cursor");
    this.name = "WorkspacePageCursorError";
  }
}

const WORKSPACE_PAGE_CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u;

const WORKSPACE_PAGE_CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function encodeWorkspacePageCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");
}

/** A real calendar time (no 30 February or 25 o'clock) PostgreSQL can read; microseconds kept. */
function isWorkspacePageCursorTime(text: string): boolean {
  if (!WORKSPACE_PAGE_CURSOR_TIME.test(text) || text.startsWith("0000")) return false;
  const millis = `${text.slice(0, 23)}Z`;
  const parsed = new Date(millis);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === millis;
}

function decodeWorkspacePageCursor(cursor: string): { createdAt: string; id: string } {
  let value: unknown;
  try {
    value =
      cursor.length <= 256 ? JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) : null;
  } catch {
    value = null;
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== "string" ||
    typeof value[1] !== "string" ||
    !isWorkspacePageCursorTime(value[0]) ||
    !WORKSPACE_PAGE_CURSOR_ID.test(value[1])
  )
    throw new WorkspacePageCursorError();
  return { createdAt: value[0], id: value[1] };
}

const ORGANIZATION_WORKSPACE_PAGE_ROUTINE =
  "opengeni_private.list_organization_workspace_page_v1(uuid,timestamptz,uuid,uuid[],integer)";

/**
 * One page of workspaces, newest first (creation time, then id), with an
 * opaque cursor for the next page. Only the page's rows are projected, so a
 * caller with many workspaces does bounded work per request.
 */
export async function listWorkspacePage(
  db: Database,
  input: { source: WorkspacePageSource; limit?: number | undefined; cursor?: string | null },
): Promise<WorkspacePage> {
  const limit = Math.max(
    1,
    Math.min(WORKSPACE_PAGE_MAX_LIMIT, Math.trunc(input.limit ?? WORKSPACE_PAGE_DEFAULT_LIMIT)),
  );
  const after = input.cursor ? decodeWorkspacePageCursor(input.cursor) : null;
  const workspaces = schema.workspaces;
  const keyset = after
    ? sql`(${workspaces.createdAt}, ${workspaces.id}) < (${after.createdAt}::timestamptz, ${after.id}::uuid)`
    : undefined;
  // Microsecond-exact and zone-free, so the cursor resumes exactly after its row.
  const cursorCreatedAt = sql<string>`to_char(${workspaces.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const order = [desc(workspaces.createdAt), desc(workspaces.id)] as const;
  const source = input.source;
  let rows: Array<{ workspace: typeof workspaces.$inferSelect; cursorCreatedAt: string }>;
  if (source.kind === "subject") {
    rows = await db
      .select({ workspace: workspaces, cursorCreatedAt })
      .from(schema.workspaceMemberships)
      .innerJoin(workspaces, eq(schema.workspaceMemberships.workspaceId, workspaces.id))
      .where(
        and(
          eq(schema.workspaceMemberships.subjectId, source.subjectId),
          joinedWorkspaceIsNotPersonal(),
          keyset,
        ),
      )
      .orderBy(...order)
      .limit(limit + 1);
  } else if (source.kind === "organization") {
    if (source.workspaceIds && source.workspaceIds.length === 0)
      return { workspaces: [], nextCursor: null };
    const scope = source.workspaceIds ? [...new Set(source.workspaceIds)] : null;
    rows = await withRlsContext(
      db,
      { accountId: source.accountId, workspaceId: null },
      async (scopedDb) => {
        // A separate statement: EXECUTE is checked when a statement starts.
        const [page] = await rawRows<{ granted: boolean | null }>(
          scopedDb,
          sql`select has_function_privilege(to_regprocedure(${ORGANIZATION_WORKSPACE_PAGE_ROUTINE})::oid, 'EXECUTE')
            as granted`,
        );
        // Migration 1917 creates the page capability withheld; a later
        // migration grants it. Until then each page reads the inventory.
        const inventory =
          page?.granted === true
            ? sql`${workspaces.id} in (
                select workspace_id from opengeni_private.list_organization_workspace_page_v1(
                  ${source.accountId}::uuid,
                  ${after?.createdAt ?? null}::timestamptz,
                  ${after?.id ?? null}::uuid,
                  ${
                    scope
                      ? sql`array[${sql.join(
                          scope.map((id) => sql`${id}::uuid`),
                          sql`, `,
                        )}]::uuid[]`
                      : sql`null::uuid[]`
                  },
                  ${limit + 1}::integer
                )
              )`
            : and(
                sql`${workspaces.id} in (
                  select workspace_id from list_organization_workspace_ids(${source.accountId}::uuid)
                )`,
                scope ? inArray(workspaces.id, scope) : undefined,
                keyset,
              );
        return await scopedDb
          .select({ workspace: workspaces, cursorCreatedAt })
          .from(workspaces)
          .where(and(eq(workspaces.accountId, source.accountId), inventory))
          .orderBy(...order)
          .limit(limit + 1);
      },
    );
  } else {
    if (source.workspaceIds.length === 0) return { workspaces: [], nextCursor: null };
    rows = await db
      .select({ workspace: workspaces, cursorCreatedAt })
      .from(workspaces)
      .where(and(inArray(workspaces.id, [...new Set(source.workspaceIds)]), keyset))
      .orderBy(...order)
      .limit(limit + 1);
  }
  const pageRows = rows.slice(0, limit);
  const projected = await mapWorkspaceProjections(db, pageRows, async ({ workspace }) => {
    if (source.kind === "organization")
      return mapWorkspace(workspace, await workspaceControlProjection(db, workspace.id), "shared");
    // One workspace-scoped transaction reads both projections.
    const mapped = await withWorkspaceRls(db, workspace.id, async (scopedDb) => {
      const control = await readWorkspaceControlProjection(scopedDb, workspace.id);
      if (!control) return null;
      return mapWorkspace(
        workspace,
        control,
        await readWorkspaceKindProjection(scopedDb, workspace),
      );
    });
    if (!mapped) throw new Error(`Workspace ${workspace.id} has no inference control`);
    return mapped;
  });
  const last = pageRows.at(-1);
  return {
    workspaces: projected,
    nextCursor:
      rows.length > limit && last
        ? encodeWorkspacePageCursor(last.cursorCreatedAt, last.workspace.id)
        : null,
  };
}

/**
 * Page a list the caller already holds (a small, already bounded inventory)
 * in the same order and with the same cursor shape as `listWorkspacePage`.
 */
export function pageWorkspaceList(
  list: readonly Workspace[],
  input: { limit?: number | undefined; cursor?: string | null },
): WorkspacePage {
  const limit = Math.max(
    1,
    Math.min(WORKSPACE_PAGE_MAX_LIMIT, Math.trunc(input.limit ?? WORKSPACE_PAGE_DEFAULT_LIMIT)),
  );
  const after = input.cursor ? decodeWorkspacePageCursor(input.cursor) : null;
  // Workspace timestamps carry milliseconds; pad them to the cursor's microseconds.
  const key = (workspace: Workspace) => ({
    createdAt: `${new Date(workspace.createdAt).toISOString().slice(0, 23)}000Z`,
    id: workspace.id.toLowerCase(),
  });
  const descending = (a: string, b: string) => (a === b ? 0 : a > b ? -1 : 1);
  const newerFirst = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
    descending(a.createdAt, b.createdAt) || descending(a.id, b.id);
  const sorted = [...new Map(list.map((workspace) => [workspace.id, workspace])).values()]
    .map((workspace) => ({ workspace, key: key(workspace) }))
    .sort((a, b) => newerFirst(a.key, b.key));
  const remaining = after
    ? sorted.filter((entry) => newerFirst({ ...after, id: after.id.toLowerCase() }, entry.key) < 0)
    : sorted;
  const page = remaining.slice(0, limit);
  const last = page.at(-1);
  return {
    workspaces: page.map((entry) => entry.workspace),
    nextCursor:
      remaining.length > limit && last
        ? encodeWorkspacePageCursor(last.key.createdAt, last.key.id)
        : null,
  };
}

/** Ids of the organization's shared workspaces, newest first; no projections. */
export async function listOrganizationWorkspaceIds(
  db: Database,
  accountId: string,
  limit = 200,
): Promise<string[]> {
  const rows = await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) =>
    scopedDb
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.accountId, accountId),
          sql`${schema.workspaces.id} in (
            select workspace_id from list_organization_workspace_ids(${accountId}::uuid)
          )`,
        ),
      )
      .orderBy(desc(schema.workspaces.createdAt))
      .limit(limit),
  );
  return rows.map((row) => row.id);
}
